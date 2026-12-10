/**
 * Broker — coordinates a single commerce flow lifecycle.
 *
 * The same state machine runs against in-memory adapters (local demo, unit
 * tests) and against real ones (HCS topic + x402 settlement); only the
 * `emitter` and `paymentAdapter` in `BrokerDeps` differ.
 */

import {
  ApprovalRequiredError,
  PolicyDeniedError,
  QuoteExpiredError,
  QuoteMismatchError,
  QuoteSignatureError,
} from '../errors'
import { policy, evaluate as evaluatePolicy } from '../policy'
import type { PolicyDecisionEvent, RuleSet } from '../policy'
import { canonicalHash } from '../utils/canonical'
import { newFlowId, newPaymentId, newReceiptId } from '../utils/ids'
import { buildEvent, type HcsEmitter } from '../hcs'
import {
  NO_SETTLEMENT,
  receiptAnchorHash,
  verifyReceipt,
  type VerificationResult,
} from '../receipts'
import { toMirrorTransactionId } from '../hcs/mirror'
import type { PaymentAdapter } from '../settlement'
import type { QuoteVerificationResult, QuoteVerifier } from '../quotes'
import type {
  IntentRequest,
  PaymentRequirement,
  PolicyContext,
  QuoteResponse,
  VerifiableReceipt,
} from '../types'

export interface BrokerDeps {
  emitter: HcsEmitter
  paymentAdapter: PaymentAdapter
  rules: RuleSet
  operatorId: string
  topicId: string
  /**
   * Verifies quote signature, quote→payment-requirement binding, and expiry
   * before any policy evaluation or settlement. Required: a broker without a
   * verifier would spend against unverified quotes.
   */
  quoteVerifier: QuoteVerifier
  /**
   * Mirror node base URL for the network the topic lives on. When set,
   * receipts carry mirror URLs for the topic and the settlement transaction.
   */
  mirrorNodeUrl?: string
}

/**
 * Canonical anchor for a quote verification outcome. Recomputable by an
 * auditor from the `QUOTE_VERIFIED` event payload alone.
 */
export function quoteVerificationHash(result: QuoteVerificationResult): string {
  return canonicalHash({
    scheme: 'hedron-quote-verification-hash-v1',
    quoteId: result.quoteId,
    agentId: result.agentId,
    verifierScheme: result.scheme,
    ok: result.ok,
    checks: Object.fromEntries(
      Object.entries(result.checks).map(([name, check]) => [name, check.ok]),
    ),
  })
}

export interface SignPaymentContext {
  requirement: PaymentRequirement
  paymentId: string
}

export interface RunFlowInput {
  intent: IntentRequest
  quote: QuoteResponse
  /** Function that returns an approval signal when policy requires it. */
  approver?: () => Promise<{ approvalId: string; approverId: string }>
  /**
   * Returns the payer-signed payload for the rail — for x402, the base64
   * `X-PAYMENT` header over the adapter's wire requirements. The Broker never
   * holds the payer key. Required for real rails; without it the Broker sends
   * a placeholder that only `MockPaymentAdapter` accepts.
   */
  signPayment?: (ctx: SignPaymentContext) => Promise<string>
  /** Provider agent execution function. Returns the canonical result. */
  execute: (input: unknown) => Promise<unknown>
  /** Optional pre-stamped now() for deterministic testing. */
  now?: () => Date
}

export interface RunFlowOutput {
  flowId: string
  receipt: VerifiableReceipt
  verification: VerificationResult
}

type ReceiptBody = Omit<VerifiableReceipt, 'hcsSequenceEnd' | 'signature'>

/**
 * Finished and in-flight flows, shared by every Broker in this process.
 * Keyed on the signed quote, not on the caller's intent. Memory only: a
 * restart forgets it. A durable store is a later milestone.
 */
const flows = new Map<string, { expiresAtMs: number; out: Promise<RunFlowOutput> }>()

/** Fields of a payment requirement that move value. Metadata may differ. */
function requirementDivergence(quote: QuoteResponse, requirement: PaymentRequirement): string | undefined {
  const agreed = quote.paymentRequirement
  const fields: string[] = []
  if (requirement.rail !== agreed.rail) fields.push('rail')
  if (requirement.amount !== agreed.amount) fields.push('amount')
  if (requirement.recipient !== agreed.recipient) fields.push('recipient')
  if (requirement.actionHash !== agreed.actionHash) fields.push('actionHash')
  if (requirement.correlationId !== agreed.correlationId) fields.push('correlationId')
  if (requirement.quoteHash !== agreed.quoteHash) fields.push('quoteHash')
  if (canonicalHash(requirement.asset) !== canonicalHash(agreed.asset)) fields.push('asset')
  return fields.length > 0 ? fields.join(', ') : undefined
}

export class Broker {
  constructor(private readonly deps: BrokerDeps) {}

  /**
   * Run one commerce flow. Idempotent on the signed quote (`quoteId` +
   * `paymentRequirement.quoteHash`): a repeat returns the first outcome and
   * never pays twice. The caller's `correlationId` is not part of the key,
   * and it must equal the correlation id the quote was signed with.
   * Memory is per process and lasts until the quote expires.
   */
  async runFlow(input: RunFlowInput): Promise<RunFlowOutput> {
    if (input.intent.correlationId !== input.quote.correlationId) {
      throw new QuoteMismatchError(
        'correlationId',
        input.intent.correlationId,
      )
    }
    const nowMs = (input.now ?? (() => new Date()))().getTime()
    for (const [key, flow] of flows) {
      if (flow.expiresAtMs <= nowMs) flows.delete(key)
    }
    const idempotencyKey = canonicalHash({
      quoteId: input.quote.quoteId,
      quoteHash: input.quote.paymentRequirement.quoteHash,
    })
    const existing = flows.get(idempotencyKey)
    if (existing) return existing.out

    const state = { paymentAttempted: false }
    const out = this.runFlowOnce(input, idempotencyKey, state)
    const expiresAtMs = Date.parse(input.quote.expiresAt)
    if (expiresAtMs > nowMs) flows.set(idempotencyKey, { expiresAtMs, out })
    try {
      return await out
    } catch (err) {
      // Safe to retry only if nothing was sent to the rail. Once settlement
      // was attempted the failure stays cached, so a retry cannot double-pay.
      if (!state.paymentAttempted) flows.delete(idempotencyKey)
      throw err
    }
  }

  private async runFlowOnce(
    input: RunFlowInput,
    idempotencyKey: string,
    state: { paymentAttempted: boolean },
  ): Promise<RunFlowOutput> {
    const flowId = newFlowId()
    const { intent, quote } = input
    const correlationId = intent.correlationId
    const operatorId = this.deps.operatorId

    // 1) INTENT_CREATED
    const first = await this.deps.emitter.emit(
      buildEvent({
        type: 'INTENT_CREATED',
        correlationId,
        flowId,
        operatorId,
        payload: { intent: { intentId: intent.intentId, capabilityFilter: intent.capabilityFilter } },
      }),
    )
    const seqStart = first.firstSequenceNumber ?? first.sequenceNumber

    // 2) AGENTS_DISCOVERED (single-agent path in mock)
    await this.deps.emitter.emit(
      buildEvent({
        type: 'AGENTS_DISCOVERED',
        correlationId,
        flowId,
        operatorId,
        payload: { candidates: [quote.agentId] },
      }),
    )

    // 3) QUOTE_REQUESTED + 4) QUOTE_RECEIVED
    await this.deps.emitter.emit(
      buildEvent({
        type: 'QUOTE_REQUESTED',
        correlationId,
        flowId,
        agentId: quote.agentId,
        capabilityId: quote.capabilityId,
        operatorId,
        payload: { quoteRequestId: quote.quoteRequestId },
      }),
    )
    await this.deps.emitter.emit(
      buildEvent({
        type: 'QUOTE_RECEIVED',
        correlationId,
        flowId,
        quoteId: quote.quoteId,
        capabilityId: quote.capabilityId,
        agentId: quote.agentId,
        operatorId,
        payload: { actionHash: quote.actionHash, pricing: quote.pricing },
      }),
    )

    // 5) QUOTE_VERIFIED — signature, requirement binding, expiry. Fails closed
    //    BEFORE policy evaluation and before any settlement side effect.
    const now = input.now ?? (() => new Date())
    const quoteVerification = this.deps.quoteVerifier.verify(quote, { now: now() })
    const quoteVerificationAnchor = quoteVerificationHash(quoteVerification)
    await this.deps.emitter.emit(
      buildEvent({
        type: 'QUOTE_VERIFIED',
        correlationId,
        flowId,
        quoteId: quote.quoteId,
        agentId: quote.agentId,
        capabilityId: quote.capabilityId,
        operatorId,
        payload: {
          ok: quoteVerification.ok,
          verifierScheme: quoteVerification.scheme,
          verifiedAt: quoteVerification.verifiedAt,
          checks: quoteVerification.checks,
          ...(quoteVerification.failedCheck !== undefined
            ? { failedCheck: quoteVerification.failedCheck }
            : {}),
          quoteVerificationHash: quoteVerificationAnchor,
        },
      }),
    )

    if (!quoteVerification.ok) {
      const failed = quoteVerification.failedCheck!
      const detail = quoteVerification.checks[failed].detail
      if (failed === 'quoteExpiry' || failed === 'paymentRequirementExpiry') {
        throw new QuoteExpiredError(
          {
            quoteId: quote.quoteId,
            expiredAt:
              failed === 'quoteExpiry' ? quote.expiresAt : quote.paymentRequirement.expiresAt,
            check: failed,
            ...(detail !== undefined ? { detail } : {}),
          },
          correlationId,
        )
      }
      throw new QuoteSignatureError(
        {
          quoteId: quote.quoteId,
          agentId: quote.agentId,
          check: failed,
          ...(detail !== undefined ? { detail } : {}),
        },
        correlationId,
      )
    }

    // 6) POLICY_EVALUATED
    const ctx: PolicyContext = {
      timestamp: now().toISOString(),
      correlationId,
      intent,
      quote,
      agent: { id: quote.agentId },
      caller: intent.caller,
      spendWindow: { dailySpentHbar: '0', since: new Date(0).toISOString() },
    }
    const policyEvent: PolicyDecisionEvent = evaluatePolicy(this.deps.rules, ctx)
    const policyDecisionHash = canonicalHash({
      policyId: policyEvent.policyId,
      inputHash: policyEvent.inputHash,
      decision: policyEvent.decision,
    })
    await this.deps.emitter.emit(
      buildEvent({
        type: 'POLICY_EVALUATED',
        correlationId,
        flowId,
        operatorId,
        payload: { ...policyEvent, policyDecisionHash },
      }),
    )

    if (policyEvent.decision.kind === 'deny') {
      return this.terminateFailure(
        flowId,
        intent,
        quote,
        correlationId,
        seqStart,
        policyDecisionHash,
        quoteVerificationAnchor,
        new PolicyDeniedError(policyEvent.decision.reason, correlationId).message,
      )
    }

    if (policyEvent.decision.kind === 'requireApproval') {
      await this.deps.emitter.emit(
        buildEvent({
          type: 'APPROVAL_REQUIRED',
          correlationId,
          flowId,
          operatorId,
          payload: { approverScope: policyEvent.decision.approverScope },
        }),
      )
      if (!input.approver) {
        throw new ApprovalRequiredError(policyEvent.decision.approverScope, correlationId)
      }
      const approval = await input.approver()
      await this.deps.emitter.emit(
        buildEvent({
          type: 'APPROVAL_GRANTED',
          correlationId,
          flowId,
          operatorId,
          payload: approval,
        }),
      )
    }

    // 8) PAYMENT_REQUIRED
    const requirement = await this.deps.paymentAdapter.createPaymentRequirement({
      quote,
      correlationId,
    })
    await this.deps.emitter.emit(
      buildEvent({
        type: 'PAYMENT_REQUIRED',
        correlationId,
        flowId,
        operatorId,
        payload: { requirement },
      }),
    )

    // The verified quote is the authority. The adapter may add rail metadata
    // and nothing that changes what is paid, to whom, or for which quote.
    const divergence = requirementDivergence(quote, requirement)
    if (divergence !== undefined) {
      return this.terminateFailure(
        flowId,
        intent,
        quote,
        correlationId,
        seqStart,
        policyDecisionHash,
        quoteVerificationAnchor,
        `payment requirement diverges from the verified quote: ${divergence}`,
      )
    }

    // The payer signs; the Broker only carries the payload to the rail.
    const paymentId = newPaymentId()
    const payload = {
      rail: quote.pricing.rail,
      quoteId: quote.quoteId,
      paymentId,
      signedPayload: input.signPayment
        ? await input.signPayment({ requirement, paymentId })
        : canonicalHash({ paymentId, quoteId: quote.quoteId }),
    }
    const payloadCheck = await this.deps.paymentAdapter.validatePaymentPayload({
      requirement,
      payload,
    })
    if (!payloadCheck.ok) {
      const [name, check] = Object.entries(payloadCheck.checks).find(([, c]) => !c.ok) ?? []
      return this.terminateFailure(
        flowId,
        intent,
        quote,
        correlationId,
        seqStart,
        policyDecisionHash,
        quoteVerificationAnchor,
        `payment payload rejected before settlement: ${name ?? 'unknown'}${
          check?.detail !== undefined ? ` (${check.detail})` : ''
        }`,
      )
    }
    state.paymentAttempted = true
    const settlement = await this.deps.paymentAdapter.settlePayment({
      requirement,
      payload,
      idempotencyKey,
    })

    // 9) PAYMENT_VERIFIED
    await this.deps.emitter.emit(
      buildEvent({
        type: 'PAYMENT_VERIFIED',
        correlationId,
        flowId,
        paymentId: settlement.paymentId,
        operatorId,
        payload: {
          settlementId: settlement.settlementId,
          settlementHash: settlement.settlementHash,
          rail: settlement.rail,
        },
      }),
    )

    // 10) EXECUTION_STARTED
    const executionId = `exec_${paymentId.slice(4)}`
    await this.deps.emitter.emit(
      buildEvent({
        type: 'EXECUTION_STARTED',
        correlationId,
        flowId,
        operatorId,
        payload: { executionId },
      }),
    )

    let resultHash: string
    let terminalType: 'EXECUTION_COMPLETED' | 'EXECUTION_FAILED' = 'EXECUTION_COMPLETED'
    let failureReason: string | undefined
    try {
      const result = await input.execute(intent.action)
      resultHash = canonicalHash({ result })
    } catch (err) {
      terminalType = 'EXECUTION_FAILED'
      failureReason = err instanceof Error ? err.message : String(err)
      resultHash = canonicalHash({ failure: failureReason })
    }

    // 11) EXECUTION_COMPLETED | EXECUTION_FAILED
    await this.deps.emitter.emit(
      buildEvent({
        type: terminalType,
        correlationId,
        flowId,
        operatorId,
        payload: terminalType === 'EXECUTION_COMPLETED'
          ? { executionId, resultHash }
          : { executionId, resultHash, failureReason },
      }),
    )

    // 12) RECEIPT_ISSUED
    const recipient = (() => {
      if ('recipient' in requirement) return requirement.recipient
      return `agent:${quote.agentId}`
    })()
    return this.issueReceipt({
      receiptId: newReceiptId(),
      schemaVersion: '1',
      flowId,
      intentId: intent.intentId,
      correlationId,
      quoteId: quote.quoteId,
      paymentId: settlement.paymentId,
      executionId,
      hcsTopicId: this.deps.topicId,
      hcsSequenceStart: seqStart,
      resultHash,
      policyDecisionHash,
      quoteVerificationHash: quoteVerificationAnchor,
      settlementHash: settlement.settlementHash,
      settlementId: settlement.settlementId,
      payerAccount: operatorId,
      rail: quote.pricing.rail,
      asset: requirement.asset,
      amount: requirement.amount,
      recipient,
      status: terminalType === 'EXECUTION_COMPLETED' ? 'completed' : 'failed',
      ...(failureReason !== undefined ? { failureReason } : {}),
      issuedAt: new Date().toISOString(),
      verification: {
        method: 'hcs-mirror',
        mirrorHints: this.mirrorHints(settlement.settlementId),
        chainAlgorithm: 'sha-256-prevhash',
      },
    })
  }

  /** Emit `RECEIPT_ISSUED` committing to `body`, then build and verify the receipt. */
  private async issueReceipt(body: ReceiptBody): Promise<RunFlowOutput> {
    const issued = await this.deps.emitter.emit(
      buildEvent({
        type: 'RECEIPT_ISSUED',
        correlationId: body.correlationId,
        flowId: body.flowId,
        operatorId: this.deps.operatorId,
        payload: {
          receiptId: body.receiptId,
          resultHash: body.resultHash,
          policyDecisionHash: body.policyDecisionHash,
          quoteVerificationHash: body.quoteVerificationHash,
          settlementHash: body.settlementHash,
          receiptHash: receiptAnchorHash(body),
        },
      }),
    )
    const unsignedReceipt = { ...body, hcsSequenceEnd: issued.sequenceNumber }
    const receipt: VerifiableReceipt = {
      ...unsignedReceipt,
      signature: canonicalHash(unsignedReceipt),
    }
    const verification = await verifyReceipt(receipt, this.deps.emitter)
    return { flowId: body.flowId, receipt, verification }
  }

  private mirrorHints(settlementId?: string): string[] {
    const base = this.deps.mirrorNodeUrl
    if (base === undefined) return []
    const txId = settlementId !== undefined ? toMirrorTransactionId(settlementId) : undefined
    return [
      `${base}/api/v1/topics/${this.deps.topicId}/messages`,
      ...(txId !== undefined ? [`${base}/api/v1/transactions/${txId}`] : []),
    ]
  }

  /** End a flow that took no payment: `EXECUTION_FAILED`, then a failed receipt. */
  private async terminateFailure(
    flowId: string,
    intent: IntentRequest,
    quote: QuoteResponse,
    correlationId: string,
    seqStart: number,
    policyDecisionHash: string,
    quoteVerificationAnchor: string,
    failureReason: string,
  ): Promise<RunFlowOutput> {
    const resultHash = canonicalHash({ failureReason })
    await this.deps.emitter.emit(
      buildEvent({
        type: 'EXECUTION_FAILED',
        correlationId,
        flowId,
        operatorId: this.deps.operatorId,
        payload: { failureReason, resultHash },
      }),
    )
    return this.issueReceipt({
      receiptId: newReceiptId(),
      schemaVersion: '1',
      flowId,
      intentId: intent.intentId,
      correlationId,
      quoteId: quote.quoteId,
      paymentId: 'pay_unsettled',
      executionId: 'exec_aborted',
      hcsTopicId: this.deps.topicId,
      hcsSequenceStart: seqStart,
      resultHash,
      policyDecisionHash,
      quoteVerificationHash: quoteVerificationAnchor,
      settlementHash: NO_SETTLEMENT,
      rail: quote.pricing.rail,
      asset: { kind: 'hbar' },
      amount: '0',
      recipient: 'no-recipient',
      status: 'failed',
      failureReason,
      issuedAt: new Date().toISOString(),
      verification: {
        method: 'hcs-mirror',
        mirrorHints: this.mirrorHints(),
        chainAlgorithm: 'sha-256-prevhash',
      },
    })
  }
}

export { policy }
