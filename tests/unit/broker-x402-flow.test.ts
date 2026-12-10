/**
 * Broker.runFlow over the real x402 adapter and a topic emitter, offline:
 * the facilitator and the mirror node are stubbed at the HTTP boundary, and
 * the "signed" transaction is a placeholder the stub facilitator accepts.
 */

import { describe, it, expect } from 'vitest'
import { AgentRegistry } from '../../src/registry'
import { Router } from '../../src/router'
import { Broker, type SignPaymentContext } from '../../src/broker'
import { MirrorHcsReader, MockHcsEmitter, TopicHcsEmitter } from '../../src/hcs'
import { IdempotencyHitError } from '../../src/errors'
import { AlwaysTrustQuoteVerifier, RegistryQuoteVerifier } from '../../src/quotes'
import { policy } from '../../src/policy'
import { NO_SETTLEMENT, verifyReceipt, verifyReceiptOnMirror } from '../../src/receipts'
import {
  MockPaymentAdapter,
  X402FacilitatorClient,
  X402HederaAdapter,
  X402_VERSION,
  encodePaymentHeader,
  type FetchLike,
} from '../../src/settlement'
import { canonicalHash } from '../../src/utils/canonical'
import { newCorrelationId } from '../../src/utils/ids'
import type { AgentCard, IntentRequest, VerifiableReceipt } from '../../src/types'
import type { RuleSet } from '../../src/policy'
import { FakeTopic, MIRROR_URL } from './helpers/fake-mirror'

const FEE_PAYER = '0.0.1235'
const PAY_TO = '0.0.1234'
const PAYER = '0.0.1001'
const AMOUNT = '1000'
const TX_ID = `${FEE_PAYER}@1700000000.000000001`
const TX_MIRROR_ID = `${FEE_PAYER}-1700000000-000000001`

function facilitator(opts: { settleOk?: boolean; verifyOk?: boolean } = {}) {
  const calls: string[] = []
  const fetchImpl: FetchLike = async (url, init) => {
    const path = url.replace(/^https?:\/\/[^/]+/, '')
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    const body =
      path === '/supported'
        ? {
            kinds: [
              { x402Version: 2, scheme: 'exact', network: 'hedera:testnet', extra: { feePayer: FEE_PAYER } },
            ],
            extensions: [],
          }
        : path === '/verify'
          ? opts.verifyOk === false
            ? { isValid: false, invalidReason: 'invalid_signature' }
            : { isValid: true, payer: PAYER }
          : opts.settleOk === false
            ? { success: false, errorReason: 'insufficient_funds', transaction: '', network: 'hedera:testnet' }
            : { success: true, transaction: TX_ID, network: 'hedera:testnet', payer: PAYER }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) }
  }
  return {
    client: new X402FacilitatorClient({ baseUrl: 'https://facilitator.test', fetchImpl }),
    settles: () => calls.filter((c) => c === 'POST /settle').length,
  }
}

function world(opts: { rules?: RuleSet; settleOk?: boolean; verifyOk?: boolean } = {}) {
  const topic = new FakeTopic('0.0.5005', PAYER)
  topic.transactions.set(TX_MIRROR_ID, {
    result: 'SUCCESS',
    consensus_timestamp: `${Math.floor(Date.now() / 1000)}.000000001`,
    transfers: [
      { account: PAYER, amount: -1000 },
      { account: PAY_TO, amount: 1000 },
      { account: FEE_PAYER, amount: -292737 },
      { account: '0.0.802', amount: 292737 },
    ],
    token_transfers: [],
  })
  const registry = new AgentRegistry()
  const card: AgentCard = {
    identity: { id: 'agent-x', publicKey: 'pk-agent-x' },
    manifest: { id: 'm', kind: 'agent-runtime', version: '0' },
    capabilities: [
      {
        id: 'cap-x',
        agentId: 'agent-x',
        name: 'wallet.risk-score',
        description: '',
        tags: [],
        pricing: { kind: 'fixed-hbar', amountTinybar: AMOUNT },
        allowedRails: ['x402'],
        adapterId: 'demo',
      },
    ],
  }
  registry.register(card)
  const router = new Router(registry)
  const intent: IntentRequest = {
    intentId: 'i1',
    correlationId: newCorrelationId(),
    caller: { id: 'u1', role: 'agent' },
    capabilityFilter: { name: 'wallet.risk-score' },
    action: { account: PAY_TO },
  }
  const quote = router.mockQuoteFromCapability(
    router.buildQuoteRequest(intent, router.discover(intent)[0]!),
    card,
    { recipient: PAY_TO },
  )
  const f = facilitator(opts)
  const adapter = new X402HederaAdapter({ facilitator: f.client, payTo: PAY_TO, network: 'testnet' })
  const reader = new MirrorHcsReader({
    mirrorNodeUrl: MIRROR_URL,
    topicId: topic.topicId,
    fetchImpl: topic.fetch,
    indexWaitMs: 20,
    pollIntervalMs: 5,
  })
  const broker = new Broker({
    emitter: new TopicHcsEmitter({ submit: topic.submit, reader }),
    paymentAdapter: adapter,
    rules: opts.rules ?? policy.compose([policy.allow({ description: 'allow all' })]),
    operatorId: PAYER,
    topicId: topic.topicId,
    quoteVerifier: new RegistryQuoteVerifier(registry),
    mirrorNodeUrl: MIRROR_URL,
  })
  let signed = 0
  const signPayment = async ({ requirement }: SignPaymentContext): Promise<string> => {
    signed += 1
    return encodePaymentHeader({
      x402Version: X402_VERSION,
      accepted: await adapter.toWireRequirements(requirement),
      payload: { transaction: Buffer.from('placeholder-signed-tx').toString('base64') },
    })
  }
  const run = () => broker.runFlow({ intent, quote, signPayment, execute: async () => ({ score: 27 }) })
  const onMirror = (receipt: VerifiableReceipt) =>
    verifyReceiptOnMirror(receipt, {
      mirrorNodeUrl: MIRROR_URL,
      fetchImpl: topic.fetch,
      indexWaitMs: 20,
      expectedSubmitKey: '02ab',
    })
  return { topic, reader, broker, intent, quote, run, onMirror, settles: f.settles, signed: () => signed }
}

describe('Broker.runFlow over x402 + HCS topic', () => {
  it('settles through the facilitator and anchors the transaction id in the receipt', async () => {
    const w = world()
    const out = await w.run()

    expect(out.receipt.status).toBe('completed')
    expect(out.receipt.rail).toBe('x402')
    expect(out.receipt.settlementId).toBe(TX_ID)
    expect(out.receipt.recipient).toBe(PAY_TO)
    expect(out.receipt.amount).toBe(AMOUNT)
    expect(out.receipt.resultHash).toBe(canonicalHash({ result: { score: 27 } }))
    expect(out.receipt.verification.mirrorHints).toContain(
      `${MIRROR_URL}/api/v1/transactions/${TX_MIRROR_ID}`,
    )
    expect(out.verification.ok).toBe(true)
    expect(w.settles()).toBe(1)
  })

  it('verifies on the mirror node without credentials: chain, topic key, settlement', async () => {
    const w = world()
    const { receipt } = await w.run()
    const result = await w.onMirror(receipt)
    expect(result.ok).toBe(true)
    expect(result.topic).toEqual({ ok: true, submitKey: '02ab' })
    expect(result.settlement).toMatchObject({ ok: true, transactionId: TX_ID })
    expect(result.submitters).toEqual([PAYER])
  })

  it('replay returns the first receipt: no second signature, settlement, or HCS message', async () => {
    const w = world()
    const first = await w.run()
    const messages = w.topic.messages.length
    const second = await w.run()
    expect(second.receipt).toEqual(first.receipt)
    expect(w.signed()).toBe(1)
    expect(w.settles()).toBe(1)
    expect(w.topic.messages.length).toBe(messages)
  })

  it('concurrent duplicates share one flow', async () => {
    const w = world()
    const [a, b] = await Promise.all([w.run(), w.run()])
    expect(a.receipt.receiptId).toBe(b.receipt.receiptId)
    expect(w.settles()).toBe(1)
  })

  it('policy deny issues a verifiable failed receipt and never signs or settles', async () => {
    const w = world({
      rules: policy.compose([
        policy.maxPricePerCall({ asset: 'hbar', maxAmountTinybar: '10' }),
        policy.allow({ description: 'tail' }),
      ]),
    })
    const out = await w.run()
    expect(out.receipt.status).toBe('failed')
    expect(out.receipt.settlementHash).toBe(NO_SETTLEMENT)
    expect(out.receipt.settlementId).toBeUndefined()
    expect(w.signed()).toBe(0)
    expect(w.settles()).toBe(0)
    expect(out.verification.ok).toBe(true)

    const result = await w.onMirror(out.receipt)
    expect(result.ok).toBe(true)
    const events = await w.reader.readSequenceRange(out.receipt.hcsSequenceStart, out.receipt.hcsSequenceEnd)
    expect(events.some((e) => e.eventType.startsWith('PAYMENT_'))).toBe(false)
  })

  it('a payload the facilitator rejects at /verify ends in a failed receipt with no /settle', async () => {
    const w = world({ verifyOk: false })
    const out = await w.run()
    expect(out.receipt.status).toBe('failed')
    expect(out.receipt.failureReason).toMatch(/facilitatorVerify.*invalid_signature/)
    expect(out.receipt.settlementHash).toBe(NO_SETTLEMENT)
    expect(w.settles()).toBe(0)
    expect(out.verification.ok).toBe(true)
  })

  it('a failed settlement stays failed on retry instead of paying again', async () => {
    const w = world({ settleOk: false })
    await expect(w.run()).rejects.toThrow(/insufficient_funds/)
    await expect(w.run()).rejects.toThrow(/insufficient_funds/)
    expect(w.signed()).toBe(1)
    expect(w.settles()).toBe(1)
  })
})

describe('receipt tamper and mirror checks', () => {
  it('rejects a receipt edited after issuance even when its digest is recomputed', async () => {
    const w = world()
    const { receipt } = await w.run()
    const { signature: _sig, ...body } = { ...receipt, amount: '1', recipient: '0.0.666' }
    const forged: VerifiableReceipt = { ...body, signature: canonicalHash(body) }
    const result = await verifyReceipt(forged, w.reader)
    expect(result.checks.signature.ok).toBe(true)
    expect(result.checks.anchoring.ok).toBe(false)
    expect(result.ok).toBe(false)
  })

  it('rejects a receipt whose range skips the start of the chain', async () => {
    const w = world()
    const { receipt } = await w.run()
    const shifted = { ...receipt, hcsSequenceStart: receipt.hcsSequenceStart + 1 }
    const result = await verifyReceipt(shifted, w.reader)
    expect(result.ok).toBe(false)
    expect(result.checks.chainIntegrity.ok).toBe(false)
  })

  it('fails when the topic has no submit key', async () => {
    const w = world()
    const { receipt } = await w.run()
    w.topic.submitKey = null
    const result = await w.onMirror(receipt)
    expect(result.receipt.ok).toBe(true)
    expect(result.topic.ok).toBe(false)
    expect(result.ok).toBe(false)
  })

  it('fails when the on-ledger transfer does not match the receipt', async () => {
    const w = world()
    const { receipt } = await w.run()
    w.topic.transactions.set(TX_MIRROR_ID, {
      result: 'SUCCESS',
      transfers: [
        { account: PAYER, amount: -1 },
        { account: PAY_TO, amount: 1 },
      ],
    })
    const result = await w.onMirror(receipt)
    expect(result.settlement.ok).toBe(false)
    expect(result.settlement.detail).toMatch(/credited 1, receipt says 1000/)
  })

  it('fails when the settlement transaction is missing or unsuccessful', async () => {
    const w = world()
    const { receipt } = await w.run()
    w.topic.transactions.set(TX_MIRROR_ID, { result: 'INSUFFICIENT_PAYER_BALANCE', transfers: [] })
    expect((await w.onMirror(receipt)).settlement.detail).toMatch(/INSUFFICIENT_PAYER_BALANCE/)
    w.topic.transactions.delete(TX_MIRROR_ID)
    expect((await w.onMirror(receipt)).settlement.detail).toMatch(/not found/)
  })

  it('does not treat a mock settlement id as a Hedera transaction', async () => {
    const w = world()
    const broker = new Broker({
      emitter: new MockHcsEmitter(),
      paymentAdapter: new MockPaymentAdapter(),
      rules: policy.compose([policy.allow({ description: 'allow all' })]),
      operatorId: 'op',
      topicId: w.topic.topicId,
      quoteVerifier: new AlwaysTrustQuoteVerifier(),
    })
    const { receipt } = await broker.runFlow({
      intent: w.intent,
      quote: w.quote,
      execute: async () => ({}),
    })
    expect(receipt.verification.mirrorHints).toEqual([])
    // Nothing was written to the real topic, so the mirror check must fail.
    expect((await w.onMirror(receipt)).ok).toBe(false)
  })
})

describe('X402HederaAdapter idempotency', () => {
  it('rejects a second settlement under the same idempotency key before the wire', async () => {
    const f = facilitator()
    const adapter = new X402HederaAdapter({ facilitator: f.client, payTo: PAY_TO, network: 'testnet' })
    const requirement = {
      rail: 'x402' as const,
      asset: { kind: 'hbar' as const },
      amount: AMOUNT,
      recipient: PAY_TO,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      actionHash: 'a'.repeat(64),
      quoteHash: 'b'.repeat(64),
      correlationId: 'corr_1',
    }
    const payload = async (paymentId: string) => ({
      rail: 'x402' as const,
      quoteId: 'quote_1',
      paymentId,
      signedPayload: encodePaymentHeader({
        x402Version: X402_VERSION,
        accepted: await adapter.toWireRequirements(requirement),
        payload: { transaction: 'AA==' },
      }),
    })
    await adapter.settlePayment({ requirement, payload: await payload('pay_1'), idempotencyKey: 'k' })
    await expect(
      adapter.settlePayment({ requirement, payload: await payload('pay_2'), idempotencyKey: 'k' }),
    ).rejects.toBeInstanceOf(IdempotencyHitError)
    expect(f.settles()).toBe(1)
  })
})
