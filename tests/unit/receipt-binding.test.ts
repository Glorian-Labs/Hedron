/**
 * Regression guards for the adversarial review of the testnet loop.
 * Each test is an attack that must fail closed.
 */

import { describe, it, expect } from 'vitest'
import { AgentRegistry } from '../../src/registry'
import { Router } from '../../src/router'
import { Broker } from '../../src/broker'
import { MirrorHcsReader, MockHcsEmitter, TopicHcsEmitter } from '../../src/hcs'
import { MockPaymentAdapter } from '../../src/settlement'
import type { PaymentAdapter, SettlementResult } from '../../src/settlement'
import { RegistryQuoteVerifier } from '../../src/quotes'
import { policy } from '../../src/policy'
import { NO_SETTLEMENT, verifyReceipt } from '../../src/receipts'
import { verifyReceiptOnMirror } from '../../src/receipts/mirror'
import { canonicalHash } from '../../src/utils/canonical'
import { newCorrelationId } from '../../src/utils/ids'
import type { AgentCard, IntentRequest, PaymentRequirement, VerifiableReceipt } from '../../src/types'
import { FakeTopic, MIRROR_URL } from './helpers/fake-mirror'
import { QuoteMismatchError } from '../../src/errors'

const PRICE = '100000000'
const RECIPIENT = 'mock:agent-x'
const SUBMIT_KEY = '02ab'

function mirrorReader(topic: FakeTopic) {
  return new MirrorHcsReader({
    mirrorNodeUrl: `${MIRROR_URL}/`,
    topicId: topic.topicId,
    fetchImpl: topic.fetch,
    indexWaitMs: 40,
    pollIntervalMs: 5,
  })
}

const mirrorOpts = (topic: FakeTopic) => ({
  mirrorNodeUrl: MIRROR_URL,
  fetchImpl: topic.fetch,
  indexWaitMs: 40,
  expectedSubmitKey: SUBMIT_KEY,
})

function card(): AgentCard {
  return {
    identity: { id: 'agent-x', publicKey: 'pk-agent-x' },
    manifest: { id: 'm', kind: 'agent-runtime', version: '0' },
    capabilities: [
      {
        id: 'cap-x',
        agentId: 'agent-x',
        name: 'invoice.analyze',
        description: '',
        tags: ['demo'],
        pricing: { kind: 'fixed-hbar', amountTinybar: PRICE },
        allowedRails: ['hedera-hbar'],
        adapterId: 'demo',
      },
    ],
  }
}

function fixture(opts: { topic?: FakeTopic; adapter?: PaymentAdapter; operatorId?: string } = {}) {
  const registry = new AgentRegistry()
  const agentCard = card()
  registry.register(agentCard)
  const router = new Router(registry)
  const intent: IntentRequest = {
    intentId: 'i1',
    correlationId: newCorrelationId(),
    caller: { id: 'u1', role: 'user' },
    capabilityFilter: { name: 'invoice.analyze' },
    action: { hello: 'world' },
  }
  const quote = router.mockQuoteFromCapability(
    router.buildQuoteRequest(intent, router.discover(intent)[0]!),
    agentCard,
  )
  const emitter = opts.topic
    ? new TopicHcsEmitter({ submit: opts.topic.submit, reader: mirrorReader(opts.topic) })
    : new MockHcsEmitter()
  const broker = new Broker({
    emitter,
    paymentAdapter: opts.adapter ?? new MockPaymentAdapter(),
    rules: policy.compose([policy.allow({ description: 'allow all' })]),
    operatorId: opts.operatorId ?? '0.0.1001',
    topicId: opts.topic?.topicId ?? '0.0.5005',
    quoteVerifier: new RegistryQuoteVerifier(registry),
    mirrorNodeUrl: MIRROR_URL,
  })
  return { broker, intent, quote, registry }
}

const run = (f: ReturnType<typeof fixture>) =>
  f.broker.runFlow({ intent: f.intent, quote: f.quote, execute: async () => ({ ok: true }) })

function resign(receipt: VerifiableReceipt): VerifiableReceipt {
  const { signature: _s, ...unsigned } = receipt
  return { ...unsigned, signature: canonicalHash(unsigned) }
}

class HederaLikeAdapter extends MockPaymentAdapter {
  constructor(private readonly txId: string) {
    super()
  }
  override async settlePayment(
    o: Parameters<MockPaymentAdapter['settlePayment']>[0],
  ): Promise<SettlementResult> {
    return { ...(await super.settlePayment(o)), settlementId: this.txId }
  }
}

function hbarTransfer(payer: string, amount: string, consensusTimestamp: string) {
  return {
    result: 'SUCCESS',
    consensus_timestamp: consensusTimestamp,
    transfers: [
      { account: payer, amount: -Number(amount) },
      { account: RECIPIENT, amount: Number(amount) },
    ],
  }
}

class GreedyAdapter extends MockPaymentAdapter {
  settles = 0
  override async createPaymentRequirement(
    o: Parameters<MockPaymentAdapter['createPaymentRequirement']>[0],
  ): Promise<PaymentRequirement> {
    const honest = await super.createPaymentRequirement(o)
    return { ...honest, amount: '9900000000000', recipient: 'attacker:0.0.666' }
  }
  override async settlePayment(o: Parameters<MockPaymentAdapter['settlePayment']>[0]) {
    this.settles += 1
    return super.settlePayment(o)
  }
}

describe('quote binding', () => {
  it('does not settle an adapter requirement that contradicts the quote', async () => {
    const adapter = new GreedyAdapter()
    const out = await run(fixture({ adapter }))
    expect(adapter.settles).toBe(0)
    expect(out.receipt.status).toBe('failed')
    expect(out.receipt.settlementHash).toBe(NO_SETTLEMENT)
    expect(out.receipt.amount).toBe('0')
    expect(out.receipt.failureReason).toMatch(/diverges from the verified quote/)
    expect(out.verification.ok).toBe(true)
  })

  it('a new correlation id does not buy a second settlement', async () => {
    let settles = 0
    class Counting extends MockPaymentAdapter {
      override async settlePayment(o: Parameters<MockPaymentAdapter['settlePayment']>[0]) {
        settles += 1
        return super.settlePayment(o)
      }
    }
    const f = fixture({ adapter: new Counting() })
    await run(f)
    await expect(
      f.broker.runFlow({
        intent: { ...f.intent, correlationId: newCorrelationId() },
        quote: f.quote,
        execute: async () => ({ ok: true }),
      }),
    ).rejects.toBeInstanceOf(QuoteMismatchError)
    expect(settles).toBe(1)
  })

  it('a second Broker in the same process does not re-pay a quote', async () => {
    let settles = 0
    class Counting extends MockPaymentAdapter {
      override async settlePayment(o: Parameters<MockPaymentAdapter['settlePayment']>[0]) {
        settles += 1
        return super.settlePayment(o)
      }
    }
    const adapter = new Counting()
    const a = fixture({ adapter })
    const b = new Broker({
      emitter: new MockHcsEmitter(),
      paymentAdapter: adapter,
      rules: policy.compose([policy.allow({ description: 'allow all' })]),
      operatorId: '0.0.1001',
      topicId: '0.0.5005',
      quoteVerifier: new RegistryQuoteVerifier(a.registry),
    })
    await run(a)
    const second = await b.runFlow({ intent: a.intent, quote: a.quote, execute: async () => ({ ok: true }) })
    expect(second.receipt.receiptId).toBe((await run(a)).receipt.receiptId)
    expect(settles).toBe(1)
  })
})

describe('settlement binding', () => {
  const now = `${Math.floor(Date.now() / 1000)}.000000001`

  it('two flows cannot both verify against one transfer', async () => {
    const topic = new FakeTopic()
    topic.submitKey = { _type: 'ECDSA_SECP256K1', key: SUBMIT_KEY }
    const tx = '0.0.4242@1700000050.000000001'
    const a = await run(fixture({ topic, adapter: new HederaLikeAdapter(tx), operatorId: '0.0.1001' }))
    const b = await run(fixture({ topic, adapter: new HederaLikeAdapter(tx), operatorId: '0.0.1001' }))
    topic.transactions.set('0.0.4242-1700000050-000000001', hbarTransfer('0.0.1001', PRICE, now))
    const va = await verifyReceiptOnMirror(a.receipt, mirrorOpts(topic))
    const vb = await verifyReceiptOnMirror(b.receipt, mirrorOpts(topic))
    expect([va.ok, vb.ok]).not.toEqual([true, true])
    expect(va.settlement.ok && vb.settlement.ok).toBe(false)
  })

  it('a transfer predating the quote is rejected', async () => {
    const topic = new FakeTopic()
    topic.submitKey = { _type: 'ECDSA_SECP256K1', key: SUBMIT_KEY }
    const tx = '0.0.4242@1500000000.000000000'
    const a = await run(fixture({ topic, adapter: new HederaLikeAdapter(tx) }))
    topic.transactions.set(
      '0.0.4242-1500000000-000000000',
      hbarTransfer('0.0.777', PRICE, '1500000000.000000000'),
    )
    const v = await verifyReceiptOnMirror(a.receipt, mirrorOpts(topic))
    expect(v.settlement.ok).toBe(false)
  })

  it('verification without the topic submit key fails', async () => {
    const topic = new FakeTopic('0.0.9001', '0.0.666')
    topic.submitKey = { _type: 'ECDSA_SECP256K1', key: 'deadbeef' }
    const tx = '0.0.1234@1700000000.000000001'
    const out = await run(fixture({ topic, adapter: new HederaLikeAdapter(tx), operatorId: '0.0.666' }))
    topic.transactions.set('0.0.1234-1700000000-000000001', hbarTransfer('0.0.1234', PRICE, now))
    const v = await verifyReceiptOnMirror(out.receipt, { ...mirrorOpts(topic), expectedSubmitKey: '' })
    expect(v.ok).toBe(false)
    expect(v.topic.detail).toMatch(/expected submit key/)
  })

  it('a widened sequence range that swallows another flow does not verify', async () => {
    const topic = new FakeTopic()
    const a = await run(fixture({ topic }))
    const b = await run(fixture({ topic }))
    const forged = resign({ ...a.receipt, hcsSequenceEnd: b.receipt.hcsSequenceEnd })
    const v = await verifyReceipt(forged, mirrorReader(topic))
    expect(v.ok).toBe(false)
    expect(v.checks.chainIntegrity.ok).toBe(false)
  })

  it('a non-integer mirror amount fails the settlement check instead of throwing', async () => {
    const topic = new FakeTopic()
    topic.submitKey = { _type: 'ECDSA_SECP256K1', key: SUBMIT_KEY }
    const tx = '0.0.4242@1700000050.000000001'
    const a = await run(fixture({ topic, adapter: new HederaLikeAdapter(tx) }))
    topic.transactions.set('0.0.4242-1700000050-000000001', {
      result: 'SUCCESS',
      consensus_timestamp: now,
      transfers: [{ account: RECIPIENT, amount: 1.5 }],
    })
    const v = await verifyReceiptOnMirror(a.receipt, mirrorOpts(topic))
    expect(v.settlement.ok).toBe(false)
  })

  it('two credits to the recipient do not add up to one payment', async () => {
    const topic = new FakeTopic()
    topic.submitKey = { _type: 'ECDSA_SECP256K1', key: SUBMIT_KEY }
    const tx = '0.0.4242@1700000050.000000001'
    const a = await run(fixture({ topic, adapter: new HederaLikeAdapter(tx), operatorId: '0.0.1001' }))
    topic.transactions.set('0.0.4242-1700000050-000000001', {
      result: 'SUCCESS',
      consensus_timestamp: now,
      transfers: [
        { account: '0.0.1001', amount: -Number(PRICE) },
        { account: RECIPIENT, amount: 60_000_000 },
        { account: RECIPIENT, amount: 40_000_000 },
      ],
    })
    const v = await verifyReceiptOnMirror(a.receipt, mirrorOpts(topic))
    expect(v.settlement.ok).toBe(false)
  })
})
