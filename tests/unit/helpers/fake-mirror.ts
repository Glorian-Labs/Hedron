/**
 * In-memory stand-in for an HCS topic plus the mirror-node REST endpoints
 * Hedron reads. It mimics the parts that matter for correctness: 1024-byte
 * chunking, paging via `links.next`, sequence-number filters, and index lag.
 */

import type { HcsSubmitFn, MirrorFetch } from '../../../src/hcs'

export const MIRROR_URL = 'https://mirror.test'
const CHUNK_BYTES = 1024

interface RawMessage {
  sequence_number: number
  consensus_timestamp: string
  payer_account_id: string
  message: string
  chunk_info: {
    initial_transaction_id: { account_id: string; transaction_valid_start: string }
    number: number
    total: number
  }
}

export class FakeTopic {
  readonly messages: RawMessage[] = []
  readonly transactions = new Map<string, unknown>()
  submitKey: { _type: string; key: string } | null = { _type: 'ECDSA_SECP256K1', key: '02ab' }
  /** Messages beyond this count exist on the topic but are not yet "indexed". */
  indexed = Number.POSITIVE_INFINITY
  pageSize = 100
  requests = 0
  private submits = 0

  constructor(
    readonly topicId = '0.0.5005',
    readonly payer = '0.0.1001',
  ) {}

  readonly submit: HcsSubmitFn = async (message) => {
    const bytes = Buffer.from(message, 'utf8')
    const total = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES))
    const validStart = `1700000000.${String(++this.submits).padStart(9, '0')}`
    const first = this.messages.length + 1
    for (let i = 0; i < total; i += 1) {
      this.pushRaw(
        bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES).toString('base64'),
        { initial_transaction_id: { account_id: this.payer, transaction_valid_start: validStart }, number: i + 1, total },
      )
    }
    return { firstSequenceNumber: first, lastSequenceNumber: this.messages.length }
  }

  /** Append a message that did not come from Hedron. */
  pushForeign(text: string): void {
    this.pushRaw(Buffer.from(text, 'utf8').toString('base64'), {
      initial_transaction_id: { account_id: '0.0.666', transaction_valid_start: '1700000000.999' },
      number: 1,
      total: 1,
    })
  }

  private pushRaw(message: string, chunk_info: RawMessage['chunk_info']): void {
    const seq = this.messages.length + 1
    this.messages.push({
      sequence_number: seq,
      consensus_timestamp: `1700000100.${String(seq).padStart(9, '0')}`,
      payer_account_id: chunk_info.initial_transaction_id.account_id,
      message,
      chunk_info,
    })
  }

  readonly fetch: MirrorFetch = async (url) => {
    this.requests += 1
    const u = new URL(url)
    const json = (status: number, body: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    })

    const tx = /^\/api\/v1\/transactions\/(.+)$/.exec(u.pathname)
    if (tx) {
      const found = this.transactions.get(tx[1] as string)
      return found ? json(200, { transactions: [found] }) : json(404, { _status: {} })
    }
    if (u.pathname === `/api/v1/topics/${this.topicId}`) {
      return json(200, {
        topic_id: this.topicId,
        deleted: false,
        memo: 'test',
        submit_key: this.submitKey,
        admin_key: null,
      })
    }
    if (u.pathname === `/api/v1/topics/${this.topicId}/messages`) {
      let lo = 1
      let hi = Number.POSITIVE_INFINITY
      for (const filter of u.searchParams.getAll('sequencenumber')) {
        const [op, value] = filter.split(':') as [string, string]
        if (op === 'gte') lo = Math.max(lo, Number(value))
        if (op === 'gt') lo = Math.max(lo, Number(value) + 1)
        if (op === 'lte') hi = Math.min(hi, Number(value))
      }
      const visible = this.messages
        .slice(0, this.indexed)
        .filter((m) => m.sequence_number >= lo && m.sequence_number <= hi)
      const page = visible.slice(0, this.pageSize)
      const last = page[page.length - 1]
      const next =
        visible.length > page.length && last
          ? `${u.pathname}?sequencenumber=gt:${last.sequence_number}&sequencenumber=lte:${hi}&order=asc`
          : null
      return json(200, { messages: page, links: { next } })
    }
    return json(404, { _status: {} })
  }
}
