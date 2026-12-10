/**
 * Mirror-node read side of an HCS audit topic.
 *
 * Uses only the public mirror REST API, so anyone can run it: no operator
 * account, no keys. This is what makes a receipt checkable by a third party.
 */

import type { HcsAuditEvent } from '../types'
import type { HcsReader } from './index'

export type MirrorFetch = (url: string) => Promise<{
  ok: boolean
  status: number
  text: () => Promise<string>
}>

export const MIRROR_NODE_URLS = {
  mainnet: 'https://mainnet.mirrornode.hedera.com',
  testnet: 'https://testnet.mirrornode.hedera.com',
  previewnet: 'https://previewnet.mirrornode.hedera.com',
} as const

export type HcsReadFailure =
  | 'http'
  | 'range_incomplete'
  | 'incomplete_chunks'
  | 'malformed_message'

export class HcsReadError extends Error {
  constructor(
    readonly reason: HcsReadFailure,
    message: string,
  ) {
    super(message)
    this.name = 'HcsReadError'
  }
}

/** One audit event as the mirror node recorded it. */
export interface MirrorTopicMessage {
  /** Sequence number of the event's first topic message. */
  sequenceNumber: number
  /** Consensus timestamp of the event's last topic message, `seconds.nanos`. */
  consensusTimestamp: string
  /** Account that paid for the submit transaction. */
  payerAccountId: string
  /** Number of topic messages the event was split across. */
  chunks: number
  event: HcsAuditEvent
}

export interface MirrorTopicInfo {
  topicId: string
  deleted: boolean
  memo: string
  /** Public key allowed to submit, or null when anyone can write to the topic. */
  submitKey: { type: string; key: string } | null
  adminKey: { type: string; key: string } | null
}

export interface MirrorHcsReaderOptions {
  /** Mirror node base URL, e.g. `https://testnet.mirrornode.hedera.com`. */
  mirrorNodeUrl: string
  topicId: string
  fetchImpl?: MirrorFetch
  /**
   * How long `readSequenceRange` waits for the mirror node to index the end of
   * the range. Mirror nodes trail consensus by a few seconds. Default 30s.
   */
  indexWaitMs?: number
  pollIntervalMs?: number
}

interface RawMessage {
  sequence_number: number
  consensus_timestamp: string
  payer_account_id: string
  message: string
  chunk_info?: {
    initial_transaction_id?: { account_id?: string; transaction_valid_start?: string }
    number?: number
    total?: number
  } | null
}

const PAGE_LIMIT = 100

/** GET a mirror node path and parse the JSON body. A 404 yields `null`. */
export async function mirrorGetJson(
  fetchImpl: MirrorFetch,
  url: string,
): Promise<unknown | null> {
  let res: Awaited<ReturnType<MirrorFetch>>
  try {
    res = await fetchImpl(url)
  } catch (err) {
    throw new HcsReadError(
      'http',
      `mirror node request failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (res.status === 404) return null
  if (!res.ok) throw new HcsReadError('http', `mirror node returned HTTP ${res.status} for ${url}`)
  try {
    return JSON.parse(await res.text())
  } catch {
    throw new HcsReadError('http', `mirror node returned a non-JSON body for ${url}`)
  }
}

/** `0.0.123@1700000000.123456789` → `0.0.123-1700000000-123456789` (mirror REST form). */
export function toMirrorTransactionId(transactionId: string): string | undefined {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(transactionId)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined
}

function trimTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* '/' */) end--
  return url.slice(0, end)
}

function isAuditEvent(value: unknown): value is HcsAuditEvent {
  if (value === null || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (
    v['schemaVersion'] === '1' &&
    typeof v['eventType'] === 'string' &&
    typeof v['correlationId'] === 'string' &&
    typeof v['flowId'] === 'string' &&
    typeof v['timestamp'] === 'string' &&
    typeof v['signature'] === 'string' &&
    'payload' in v
  )
}

export class MirrorHcsReader implements HcsReader {
  readonly topicId: string
  private readonly baseUrl: string
  private readonly fetchImpl: MirrorFetch
  private readonly indexWaitMs: number
  private readonly pollIntervalMs: number

  constructor(opts: MirrorHcsReaderOptions) {
    this.topicId = opts.topicId
    this.baseUrl = trimTrailingSlashes(opts.mirrorNodeUrl)
    const impl = opts.fetchImpl ?? (globalThis as { fetch?: MirrorFetch }).fetch
    if (!impl) throw new HcsReadError('http', 'no fetch implementation available; pass fetchImpl')
    this.fetchImpl = impl
    this.indexWaitMs = opts.indexWaitMs ?? 30_000
    this.pollIntervalMs = opts.pollIntervalMs ?? 2_000
  }

  /** URL of this topic's messages on the mirror node, for receipts and humans. */
  get messagesUrl(): string {
    return `${this.baseUrl}/api/v1/topics/${this.topicId}/messages`
  }

  async topicInfo(): Promise<MirrorTopicInfo | null> {
    const body = (await mirrorGetJson(
      this.fetchImpl,
      `${this.baseUrl}/api/v1/topics/${this.topicId}`,
    )) as {
      topic_id?: string
      deleted?: boolean
      memo?: string
      submit_key?: { _type: string; key: string } | null
      admin_key?: { _type: string; key: string } | null
    } | null
    if (body === null || typeof body.topic_id !== 'string') return null
    const key = (k: { _type: string; key: string } | null | undefined) =>
      k ? { type: k._type, key: k.key } : null
    return {
      topicId: body.topic_id,
      deleted: body.deleted === true,
      memo: body.memo ?? '',
      submitKey: key(body.submit_key),
      adminKey: key(body.admin_key),
    }
  }

  /**
   * Events in `[start, end]` with their mirror metadata.
   *
   * Strict: rejects if the mirror never indexes the whole range, if the range
   * cuts through a chunked event, or if any message is not a Hedron event.
   */
  async readMessages(start: number, end: number): Promise<MirrorTopicMessage[]> {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
      throw new HcsReadError('range_incomplete', `invalid sequence range [${start}, ${end}]`)
    }
    const deadline = Date.now() + this.indexWaitMs
    for (;;) {
      const raw = await this.fetchRange(start, end)
      if (raw.length === end - start + 1) return this.assemble(raw, true)
      if (Date.now() >= deadline) {
        throw new HcsReadError(
          'range_incomplete',
          `mirror node has ${raw.length} of ${end - start + 1} messages for topic ${this.topicId} [${start}, ${end}]`,
        )
      }
      const wait = Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now()))
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }

  async readSequenceRange(start: number, end: number): Promise<HcsAuditEvent[]> {
    return (await this.readMessages(start, end)).map((m) => m.event)
  }

  /**
   * Scans the whole topic, so cost grows with topic length. Messages that are
   * not Hedron events are skipped. Prefer `readSequenceRange` when a receipt
   * gives the range.
   */
  async readByCorrelation(correlationId: string): Promise<HcsAuditEvent[]> {
    const raw = await this.fetchPages(`${this.messagesUrl}?order=asc&limit=${PAGE_LIMIT}`)
    return this.assemble(raw, false)
      .map((m) => m.event)
      .filter((e) => e.correlationId === correlationId)
  }

  /** Every Hedron event on the topic, in sequence order. Skips non-Hedron messages. */
  async readAll(): Promise<HcsAuditEvent[]> {
    const raw = await this.fetchPages(`${this.messagesUrl}?order=asc&limit=${PAGE_LIMIT}`)
    return this.assemble(raw, false).map((m) => m.event)
  }

  private async fetchRange(start: number, end: number): Promise<RawMessage[]> {
    const raw = await this.fetchPages(
      `${this.messagesUrl}?sequencenumber=gte:${start}&sequencenumber=lte:${end}&order=asc&limit=${PAGE_LIMIT}`,
    )
    const bySeq = new Map<number, RawMessage>()
    for (const m of raw) {
      if (m.sequence_number >= start && m.sequence_number <= end) bySeq.set(m.sequence_number, m)
    }
    return [...bySeq.values()].sort((a, b) => a.sequence_number - b.sequence_number)
  }

  private async fetchPages(firstUrl: string): Promise<RawMessage[]> {
    const out: RawMessage[] = []
    let url: string | undefined = firstUrl
    while (url !== undefined) {
      const body = (await mirrorGetJson(this.fetchImpl, url)) as {
        messages?: RawMessage[]
        links?: { next?: string | null }
      } | null
      // A topic the mirror has not indexed yet reads as empty, not as an error.
      if (body === null) break
      out.push(...(body.messages ?? []))
      const next = body.links?.next
      url = typeof next === 'string' && next.length > 0 ? `${this.baseUrl}${next}` : undefined
    }
    return out
  }

  private assemble(raw: RawMessage[], strict: boolean): MirrorTopicMessage[] {
    const out: MirrorTopicMessage[] = []
    const pending = new Map<string, RawMessage[]>()

    const push = (parts: RawMessage[]): void => {
      const first = parts[0] as RawMessage
      const last = parts[parts.length - 1] as RawMessage
      const bytes = Buffer.concat(parts.map((p) => Buffer.from(p.message, 'base64')))
      let parsed: unknown
      try {
        parsed = JSON.parse(bytes.toString('utf8'))
      } catch {
        parsed = undefined
      }
      if (!isAuditEvent(parsed)) {
        if (!strict) return
        throw new HcsReadError(
          'malformed_message',
          `topic ${this.topicId} message ${first.sequence_number} is not a Hedron audit event`,
        )
      }
      out.push({
        sequenceNumber: first.sequence_number,
        consensusTimestamp: last.consensus_timestamp,
        payerAccountId: last.payer_account_id,
        chunks: parts.length,
        event: parsed,
      })
    }

    for (const m of raw) {
      const total = m.chunk_info?.total ?? 1
      if (total <= 1) {
        push([m])
        continue
      }
      const init = m.chunk_info?.initial_transaction_id
      const key = `${init?.account_id ?? ''}@${init?.transaction_valid_start ?? ''}`
      const parts = pending.get(key) ?? []
      parts.push(m)
      if (parts.length < total) {
        pending.set(key, parts)
        continue
      }
      pending.delete(key)
      parts.sort((a, b) => (a.chunk_info?.number ?? 0) - (b.chunk_info?.number ?? 0))
      push(parts)
    }

    if (strict && pending.size > 0) {
      throw new HcsReadError(
        'incomplete_chunks',
        `sequence range cuts through a chunked message on topic ${this.topicId}`,
      )
    }
    return out.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
  }
}
