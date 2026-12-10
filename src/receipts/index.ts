import { ReceiptVerificationError } from '../errors'
import { canonicalHash, canonicalize, sha256Hex } from '../utils/canonical'
import type { VerifiableReceipt } from '../types'
import { eventChainHash, type HcsReader } from '../hcs'

/** `settlementHash` of a receipt for a flow that ended before any payment. */
export const NO_SETTLEMENT = 'no-settlement'

/**
 * Hash that binds a receipt to its `RECEIPT_ISSUED` event. Covers every field
 * except `signature` and `hcsSequenceEnd` (unknown until that event is
 * submitted), so a receipt edited after issuance no longer matches the topic.
 */
export function receiptAnchorHash(
  receipt: Omit<VerifiableReceipt, 'signature' | 'hcsSequenceEnd'>,
): string {
  const {
    signature: _sig,
    hcsSequenceEnd: _end,
    ...body
  } = receipt as VerifiableReceipt
  return canonicalHash({ scheme: 'hedron-receipt-anchor-hash-v1', receipt: body })
}

export interface VerificationCheck {
  ok: boolean
  detail?: string
}

export interface VerificationResult {
  ok: boolean
  receiptId: string
  checks: {
    schema: VerificationCheck
    signature: VerificationCheck
    chainIntegrity: VerificationCheck
    anchoring: VerificationCheck
    quoteVerified: VerificationCheck
    policyConsistent: VerificationCheck
    status: VerificationCheck
  }
}

/**
 * Canonical event order for a settled flow. `QUOTE_VERIFIED` must appear
 * after the quote is received and strictly before policy evaluation — a chain
 * that policy-evaluates or pays before verifying the quote is not acceptable
 * even if every hash matches.
 */
const REQUIRED_EVENT_ORDER: readonly string[] = [
  'QUOTE_RECEIVED',
  'QUOTE_VERIFIED',
  'POLICY_EVALUATED',
] as const

/**
 * Verify a receipt against the audit events in its sequence range.
 *
 * `reader` is the in-memory emitter in mock mode and a mirror-node reader
 * (`MirrorHcsReader`) on a real network. Only reads are needed, so no
 * credentials are involved.
 */
export async function verifyReceipt(
  receipt: VerifiableReceipt,
  reader: Pick<HcsReader, 'readSequenceRange'>,
): Promise<VerificationResult> {
  const checks: VerificationResult['checks'] = {
    schema: { ok: false },
    signature: { ok: false },
    chainIntegrity: { ok: false },
    anchoring: { ok: false },
    quoteVerified: { ok: false },
    policyConsistent: { ok: false },
    status: { ok: false },
  }

  // 1) schema
  checks.schema = {
    ok:
      receipt.schemaVersion === '1' &&
      typeof receipt.receiptId === 'string' &&
      typeof receipt.flowId === 'string' &&
      typeof receipt.hcsTopicId === 'string',
  }
  if (!checks.schema.ok) {
    return { ok: false, receiptId: receipt.receiptId, checks }
  }

  // 2) signature: a content digest, sha256(canonical(receiptWithoutSignature)).
  //    It detects accidental corruption; tamper resistance comes from the
  //    anchoring check below.
  const { signature, ...rest } = receipt
  const recomputed = sha256Hex(canonicalize(rest))
  checks.signature =
    signature === recomputed ? { ok: true } : { ok: false, detail: 'signature mismatch' }

  // 3) read the events for this flow
  let events
  try {
    events = await reader.readSequenceRange(receipt.hcsSequenceStart, receipt.hcsSequenceEnd)
  } catch (err) {
    checks.chainIntegrity = {
      ok: false,
      detail: `could not read the event range: ${err instanceof Error ? err.message : String(err)}`,
    }
    return { ok: false, receiptId: receipt.receiptId, checks }
  }
  // One event can span several topic messages, never the reverse. Every
  // event in the declared range must belong to this flow: a widened range
  // that swallows another flow fails here. `hcsSequenceEnd` is outside the
  // anchor hash, so the range itself is not trusted.
  const flowEvents = events.filter((e) => e.flowId === receipt.flowId)
  if (flowEvents.length === 0 || flowEvents.length !== events.length) {
    checks.chainIntegrity = {
      ok: false,
      detail: 'event count mismatch: the range contains events from another flow',
    }
    return { ok: false, receiptId: receipt.receiptId, checks }
  }

  // 4) chain integrity: the flow's chain starts inside the range and every
  //    event links to the one before it, so no event of the flow is missing.
  let prevHash: string | undefined
  let chainOk = true
  for (const ev of flowEvents) {
    if (ev.prevEventHash !== prevHash) {
      chainOk = false
      break
    }
    prevHash = eventChainHash(ev)
  }
  checks.chainIntegrity = chainOk
    ? { ok: true }
    : { ok: false, detail: 'prevEventHash chain is broken or does not start in the range' }

  // 5) anchoring: the flow's last event is RECEIPT_ISSUED and it commits to
  //    this exact receipt.
  const issuedEvent = flowEvents[flowEvents.length - 1]
  const issued = issuedEvent?.payload as { receiptId?: string; receiptHash?: string } | undefined
  if (issuedEvent?.eventType !== 'RECEIPT_ISSUED' || issued?.receiptId !== receipt.receiptId) {
    checks.anchoring = { ok: false, detail: 'RECEIPT_ISSUED event missing or mismatched' }
  } else if (issued.receiptHash !== receiptAnchorHash(receipt)) {
    checks.anchoring = {
      ok: false,
      detail: 'receipt does not match the receiptHash anchored in RECEIPT_ISSUED',
    }
  } else {
    checks.anchoring = { ok: true }
  }

  // 6) QUOTE_VERIFIED present, successful, correctly ordered, hash-matched
  const quoteVerifiedEvent = flowEvents.find((e) => e.eventType === 'QUOTE_VERIFIED')
  if (!quoteVerifiedEvent) {
    checks.quoteVerified = { ok: false, detail: 'QUOTE_VERIFIED event missing from flow' }
  } else {
    const payload = quoteVerifiedEvent.payload as
      | { ok?: boolean; quoteVerificationHash?: string; failedCheck?: string }
      | undefined
    const positions = REQUIRED_EVENT_ORDER.map((type) =>
      flowEvents.findIndex((e) => e.eventType === type),
    )
    const orderOk = positions.every(
      (pos, i) => pos !== -1 && (i === 0 || pos > (positions[i - 1] as number)),
    )
    if (payload?.ok !== true) {
      checks.quoteVerified = {
        ok: false,
        detail: `QUOTE_VERIFIED reported failure${payload?.failedCheck ? ` on '${payload.failedCheck}'` : ''}`,
      }
    } else if (!orderOk) {
      checks.quoteVerified = {
        ok: false,
        detail: `event order violation: expected ${REQUIRED_EVENT_ORDER.join(' → ')}`,
      }
    } else if (payload.quoteVerificationHash !== receipt.quoteVerificationHash) {
      checks.quoteVerified = {
        ok: false,
        detail: 'receipt.quoteVerificationHash does not match the QUOTE_VERIFIED event',
      }
    } else {
      checks.quoteVerified = { ok: true }
    }
  }

  // 7) policy + settlement hash consistency
  const policyEvent = events.find(
    (e) => e.eventType === 'POLICY_EVALUATED' && e.flowId === receipt.flowId,
  )
  const paymentEvent = events.find(
    (e) => e.eventType === 'PAYMENT_VERIFIED' && e.flowId === receipt.flowId,
  )
  const policyAnchor = (policyEvent?.payload as { policyDecisionHash?: string } | undefined)
    ?.policyDecisionHash
  const payment = paymentEvent?.payload as
    | { settlementHash?: string; settlementId?: string }
    | undefined
  // A receipt that claims no settlement must have no payment on the chain.
  const settlementOk =
    receipt.settlementHash === NO_SETTLEMENT
      ? paymentEvent === undefined && receipt.settlementId === undefined
      : payment?.settlementHash === receipt.settlementHash &&
        payment.settlementId === receipt.settlementId
  checks.policyConsistent = {
    ok: policyAnchor === receipt.policyDecisionHash && settlementOk,
  }

  // 8) terminal status
  const terminal = events.find(
    (e) =>
      (e.eventType === 'EXECUTION_COMPLETED' || e.eventType === 'EXECUTION_FAILED') &&
      e.flowId === receipt.flowId,
  )
  checks.status = {
    ok:
      (terminal?.eventType === 'EXECUTION_COMPLETED' && receipt.status === 'completed') ||
      (terminal?.eventType === 'EXECUTION_FAILED' && receipt.status === 'failed'),
  }

  const ok = Object.values(checks).every((c) => c.ok)
  return { ok, receiptId: receipt.receiptId, checks }
}

export function assertVerificationOk(result: VerificationResult): void {
  for (const [name, check] of Object.entries(result.checks)) {
    if (!check.ok) {
      throw new ReceiptVerificationError(name, check.detail ?? 'check failed')
    }
  }
}

export * from './mirror'
