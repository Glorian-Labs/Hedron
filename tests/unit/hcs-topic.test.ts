import { describe, it, expect } from 'vitest'
import { AgentRegistry } from '../../src/registry'
import { Router } from '../../src/router'
import { Broker } from '../../src/broker'
import {
  HcsReadError,
  MirrorHcsReader,
  TopicHcsEmitter,
  buildEvent,
  toMirrorTransactionId,
} from '../../src/hcs'
import { MockPaymentAdapter } from '../../src/settlement'
import { RegistryQuoteVerifier } from '../../src/quotes'
import { policy } from '../../src/policy'
import { verifyReceipt } from '../../src/receipts'
import { canonicalHash } from '../../src/utils/canonical'
import { newCorrelationId } from '../../src/utils/ids'
import type { AgentCard, IntentRequest } from '../../src/types'
import { FakeTopic, MIRROR_URL } from './helpers/fake-mirror'

function reader(topic: FakeTopic, indexWaitMs = 40) {
  return new MirrorHcsReader({
    mirrorNodeUrl: `${MIRROR_URL}/`,
    topicId: topic.topicId,
    fetchImpl: topic.fetch,
    indexWaitMs,
    pollIntervalMs: 5,
  })
}

function world(topic: FakeTopic, action: unknown = { hello: 'world' }) {
  const registry = new AgentRegistry()
  const card: AgentCard = {
    identity: { id: 'agent-x', publicKey: 'pk-agent-x' },
    manifest: { id: 'm', kind: 'agent-runtime', version: '0' },
    capabilities: [
      {
        id: 'cap-x',
        agentId: 'agent-x',
        name: 'invoice.analyze',
        description: '',
        tags: ['demo'],
        pricing: { kind: 'fixed-hbar', amountTinybar: '100000000' },
        allowedRails: ['hedera-hbar'],
        adapterId: 'demo',
      },
    ],
  }
  registry.register(card)
  const router = new Router(registry)
  const intent: IntentRequest = {
    intentId: 'i1',
    correlationId: newCorrelationId(),
    caller: { id: 'u1', role: 'user' },
    capabilityFilter: { name: 'invoice.analyze' },
    action,
  }
  const quote = router.mockQuoteFromCapability(
    router.buildQuoteRequest(intent, router.discover(intent)[0]!),
    card,
  )
  const emitter = new TopicHcsEmitter({ submit: topic.submit, reader: reader(topic) })
  const broker = new Broker({
    emitter,
    paymentAdapter: new MockPaymentAdapter(),
    rules: policy.compose([policy.allow({ description: 'allow all' })]),
    operatorId: '0.0.1001',
    topicId: topic.topicId,
    quoteVerifier: new RegistryQuoteVerifier(registry),
    mirrorNodeUrl: MIRROR_URL,
  })
  return { broker, emitter, intent, quote }
}

const run = (w: ReturnType<typeof world>) =>
  w.broker.runFlow({ intent: w.intent, quote: w.quote, execute: async () => ({ ok: true }) })

describe('TopicHcsEmitter + MirrorHcsReader', () => {
  it('runs a Broker flow whose receipt verifies from mirror-node reads alone', async () => {
    const topic = new FakeTopic()
    const out = await run(world(topic))

    expect(out.verification.ok).toBe(true)
    expect(out.receipt.hcsSequenceStart).toBe(1)
    expect(out.receipt.hcsSequenceEnd).toBe(topic.messages.length)
    expect(out.receipt.verification.mirrorHints).toEqual([
      `${MIRROR_URL}/api/v1/topics/${topic.topicId}/messages`,
    ])

    // A second party with only the receipt and the mirror URL reaches the same verdict.
    const independent = await verifyReceipt(out.receipt, reader(topic))
    expect(independent.ok).toBe(true)
  })

  it('writes canonical JSON events that chain by prevEventHash', async () => {
    const topic = new FakeTopic()
    await run(world(topic))
    const events = await reader(topic).readSequenceRange(1, topic.messages.length)
    expect(events[0]?.eventType).toBe('INTENT_CREATED')
    expect(events[0]?.prevEventHash).toBeUndefined()
    expect(events.at(-1)?.eventType).toBe('RECEIPT_ISSUED')
    expect(events.slice(1).every((e) => /^[0-9a-f]{64}$/.test(e.prevEventHash ?? ''))).toBe(true)
  })

  it('reassembles events larger than one HCS message and keeps the range exact', async () => {
    const topic = new FakeTopic()
    // An intent filter this large pushes INTENT_CREATED past the 1024-byte chunk size.
    const w = world(topic)
    w.intent.capabilityFilter.tags = Array.from({ length: 80 }, (_, i) => `tag-${i}-${'x'.repeat(16)}`)
    const out = await w.broker.runFlow({
      intent: w.intent,
      quote: w.quote,
      execute: async () => ({ ok: true }),
    })

    const messages = await reader(topic).readMessages(1, topic.messages.length)
    expect(messages[0]?.chunks).toBeGreaterThan(1)
    expect(messages.length).toBeLessThan(topic.messages.length)
    expect(out.receipt.hcsSequenceStart).toBe(1)
    expect(out.receipt.hcsSequenceEnd).toBe(topic.messages.length)
    expect(out.verification.ok).toBe(true)
  })

  it('follows mirror paging', async () => {
    const topic = new FakeTopic()
    topic.pageSize = 3
    const out = await run(world(topic))
    expect(out.verification.ok).toBe(true)
    expect(topic.requests).toBeGreaterThan(3)
  })

  it('waits for the mirror node to index the end of the range', async () => {
    const topic = new FakeTopic()
    const w = world(topic)
    topic.indexed = 4
    setTimeout(() => (topic.indexed = Number.POSITIVE_INFINITY), 15)
    const out = await run(w)
    expect(out.verification.ok).toBe(true)
  })

  it('fails verification, not the flow, when the mirror never indexes the range', async () => {
    const topic = new FakeTopic()
    topic.indexed = 4
    const out = await run(world(topic))
    expect(out.verification.ok).toBe(false)
    expect(out.verification.checks.chainIntegrity.detail).toMatch(/could not read the event range/)
  })

  it('rejects a range containing a message that is not a Hedron event', async () => {
    const topic = new FakeTopic()
    topic.pushForeign('not json')
    await expect(reader(topic).readSequenceRange(1, 1)).rejects.toMatchObject({
      name: 'HcsReadError',
      reason: 'malformed_message',
    })
  })

  it('rejects a range that cuts through a chunked event', async () => {
    const topic = new FakeTopic()
    await topic.submit(JSON.stringify({ pad: 'x'.repeat(3000) }))
    expect(topic.messages.length).toBeGreaterThan(2)
    await expect(reader(topic).readSequenceRange(1, 2)).rejects.toBeInstanceOf(HcsReadError)
  })

  it('reads by correlation id across the topic and skips foreign messages', async () => {
    const topic = new FakeTopic()
    const a = world(topic)
    await run(a)
    topic.pushForeign('{"some":"other app"}')
    const b = world(topic)
    await run(b)
    const events = await reader(topic).readByCorrelation(b.intent.correlationId)
    expect(events.length).toBeGreaterThan(0)
    expect(events.every((e) => e.correlationId === b.intent.correlationId)).toBe(true)
  })

  it('does not advance the chain when a submit fails', async () => {
    const topic = new FakeTopic()
    let failNext = false
    const emitter = new TopicHcsEmitter({
      submit: (m) => (failNext ? Promise.reject(new Error('BUSY')) : topic.submit(m)),
      reader: reader(topic),
    })
    const ev = (type: 'INTENT_CREATED' | 'AGENTS_DISCOVERED') =>
      buildEvent({ type, correlationId: 'c', flowId: 'f', operatorId: 'op', payload: {} })
    await emitter.emit(ev('INTENT_CREATED'))
    failNext = true
    await expect(emitter.emit(ev('AGENTS_DISCOVERED'))).rejects.toThrow('BUSY')
    failNext = false
    await emitter.emit(ev('AGENTS_DISCOVERED'))

    const [first, second] = await emitter.readSequenceRange(1, 2)
    const { signature: _s, ...unsigned } = first!
    expect(second?.prevEventHash).toBe(canonicalHash(unsigned))
  })

  it('reports topic write restrictions', async () => {
    const topic = new FakeTopic()
    expect((await reader(topic).topicInfo())?.submitKey?.key).toBe('02ab')
    topic.submitKey = null
    expect((await reader(topic).topicInfo())?.submitKey).toBeNull()
  })
})

describe('toMirrorTransactionId', () => {
  it('converts SDK transaction ids to the mirror REST form', () => {
    expect(toMirrorTransactionId('0.0.7162784@1796900747.490000460')).toBe(
      '0.0.7162784-1796900747-490000460',
    )
    expect(toMirrorTransactionId('set_abc')).toBeUndefined()
  })
})
