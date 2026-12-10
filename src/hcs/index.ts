import { canonicalize, canonicalHash, sha256Hex } from '../utils/canonical'
import type { HcsAuditEvent, HedronEventType } from '../types'

/** Read side of an audit topic. Needs no credentials on a real network. */
export interface HcsReader {
  readByCorrelation(correlationId: string): Promise<HcsAuditEvent[]>
  /**
   * Every event whose topic messages fall in `[start, end]`, in topic order.
   * Implementations reject rather than return a partial range.
   */
  readSequenceRange(start: number, end: number): Promise<HcsAuditEvent[]>
}

export interface HcsEmitResult {
  /** Topic sequence number of the event (its last chunk, if it was chunked). */
  sequenceNumber: number
  /** Sequence number of the first chunk. Omitted when the event is one message. */
  firstSequenceNumber?: number
}

export interface HcsEmitter extends HcsReader {
  emit(event: HcsAuditEvent): Promise<HcsEmitResult>
}

/** Hash an event is chained by: canonical JSON of the event without `signature`. */
export function eventChainHash(event: HcsAuditEvent): string {
  const { signature: _sig, ...unsigned } = event
  return sha256Hex(canonicalize(unsigned))
}

/**
 * Per-flow `prevEventHash` chain. `link` stamps the previous hash; `commit`
 * advances the chain. They are separate so a failed submit does not advance it.
 */
class FlowChain {
  private readonly prevHashByFlow = new Map<string, string>()

  link(event: HcsAuditEvent): HcsAuditEvent {
    const prev = this.prevHashByFlow.get(event.flowId)
    return { ...event, ...(prev !== undefined ? { prevEventHash: prev } : {}) }
  }

  commit(event: HcsAuditEvent): void {
    if (event.eventType === 'RECEIPT_ISSUED') {
      this.prevHashByFlow.delete(event.flowId)
    } else {
      this.prevHashByFlow.set(event.flowId, eventChainHash(event))
    }
  }
}

/**
 * In-memory emitter for the local demo and unit tests. It is not a network:
 * nothing it holds is anchored anywhere.
 */
export class MockHcsEmitter implements HcsEmitter {
  private readonly chain: HcsAuditEvent[] = []
  private readonly flows = new FlowChain()

  async emit(eventInit: HcsAuditEvent): Promise<HcsEmitResult> {
    const event = this.flows.link(eventInit)
    this.flows.commit(event)
    this.chain.push(event)
    return { sequenceNumber: this.chain.length }
  }

  async readByCorrelation(correlationId: string): Promise<HcsAuditEvent[]> {
    return this.chain.filter((e) => e.correlationId === correlationId)
  }

  async readSequenceRange(start: number, end: number): Promise<HcsAuditEvent[]> {
    return this.chain.slice(start - 1, end)
  }
}

/** Submits one serialized event to a topic and reports the sequence numbers it took. */
export type HcsSubmitFn = (
  message: string,
) => Promise<{ firstSequenceNumber: number; lastSequenceNumber: number }>

/**
 * Emitter for a real HCS topic. Writes go through `submit` (see `./hiero` for
 * the `@hiero-ledger/sdk` implementation); reads come back from a mirror node,
 * so what the Broker verifies is what a third party would see.
 */
export class TopicHcsEmitter implements HcsEmitter {
  private readonly flows = new FlowChain()

  constructor(private readonly opts: { submit: HcsSubmitFn; reader: HcsReader }) {}

  async emit(eventInit: HcsAuditEvent): Promise<HcsEmitResult> {
    const event = this.flows.link(eventInit)
    const { firstSequenceNumber, lastSequenceNumber } = await this.opts.submit(
      canonicalize(event),
    )
    this.flows.commit(event)
    return {
      sequenceNumber: lastSequenceNumber,
      ...(firstSequenceNumber !== lastSequenceNumber ? { firstSequenceNumber } : {}),
    }
  }

  readByCorrelation(correlationId: string): Promise<HcsAuditEvent[]> {
    return this.opts.reader.readByCorrelation(correlationId)
  }

  readSequenceRange(start: number, end: number): Promise<HcsAuditEvent[]> {
    return this.opts.reader.readSequenceRange(start, end)
  }
}

/**
 * Build an audit event; the emitter fills in `prevEventHash`.
 *
 * `signature` is a digest of the operator id and the event, not a key
 * signature. On a real topic, authorship is established by the topic's submit
 * key, which Hedera enforces on every message.
 */
export function buildEvent<T>(opts: {
  type: HedronEventType
  correlationId: string
  flowId: string
  payload: T
  agentId?: string
  capabilityId?: string
  quoteId?: string
  paymentId?: string
  operatorId: string
}): HcsAuditEvent<T> {
  const timestamp = new Date().toISOString()
  const unsigned = {
    schemaVersion: '1' as const,
    eventType: opts.type,
    correlationId: opts.correlationId,
    flowId: opts.flowId,
    ...(opts.agentId !== undefined ? { agentId: opts.agentId } : {}),
    ...(opts.capabilityId !== undefined ? { capabilityId: opts.capabilityId } : {}),
    ...(opts.quoteId !== undefined ? { quoteId: opts.quoteId } : {}),
    ...(opts.paymentId !== undefined ? { paymentId: opts.paymentId } : {}),
    timestamp,
    payload: opts.payload,
  }
  const signature = canonicalHash({ operatorId: opts.operatorId, event: unsigned })
  return { ...unsigned, signature } as HcsAuditEvent<T>
}

export * from './mirror'
