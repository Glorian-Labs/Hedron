/**
 * Hedron live loop on Hedera testnet. Opt-in; submits real transactions.
 *
 * Runs three scenarios through `Broker.runFlow` with a real HCS audit topic
 * and real x402 HBAR settlement — no mock emitter or mock payment adapter:
 *
 *   deny    quote priced over the policy cap → failed receipt, no payment
 *   allow   quote within policy → x402 settlement → provider result → receipt
 *   replay  the allowed flow again → same receipt, no second transfer
 *
 * Every receipt is then re-verified through the public mirror node only (the
 * same check `npm run verify:receipt` does without any credentials). The exit
 * code is 0 only if the mirror node returns the matching `RECEIPT_ISSUED`
 * events and the settlement transaction.
 *
 * Requires in `.env`:
 *   HEDERA_NETWORK=testnet
 *   HEDERA_OPERATOR_ID / HEDERA_OPERATOR_KEY   funded testnet account (pays, writes HCS)
 *   HEDERA_KEY_TYPE=ecdsa|ed25519              default ecdsa
 *   HEDRON_X402_PAY_TO                         provider account; must differ from the operator
 *   RUN_HEDERA_INTEGRATION=true
 * Optional:
 *   HEDRON_HCS_AUDIT_TOPIC_ID                  reuse a topic instead of creating one
 *   HEDRON_X402_FACILITATOR_URL                default https://api.testnet.blocky402.com
 *   HEDERA_MIRROR_NODE_URL                     default public testnet mirror
 *   HEDRON_EVIDENCE_DIR                        default ./evidence
 *
 *   npm run demo:testnet
 */

import { execSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadHedronConfig, validateForNetwork } from '../src/config'
import { AgentRegistry } from '../src/registry'
import { Router } from '../src/router'
import { Broker, type RunFlowOutput, type SignPaymentContext } from '../src/broker'
import { MIRROR_NODE_URLS, MirrorHcsReader, TopicHcsEmitter } from '../src/hcs'
import { createAuditTopic, hieroClient, hieroTopicSubmitter } from '../src/hcs/hiero'
import { RegistryQuoteVerifier } from '../src/quotes'
import { policy } from '../src/policy'
import {
  NO_SETTLEMENT,
  verifyReceiptOnMirror,
  type MirrorVerificationResult,
} from '../src/receipts'
import { X402FacilitatorClient, X402HederaAdapter, type FetchLike } from '../src/settlement'
import { X402HederaPayer } from '../src/settlement/x402/client'
import { canonicalHash } from '../src/utils/canonical'
import { newCorrelationId, newPaymentId } from '../src/utils/ids'
import type { AgentCard, IntentRequest, QuoteResponse, VerifiableReceipt } from '../src/types'

const PRICE_TINYBAR = '1000' // 0.00001 HBAR
const OVER_CAP_TINYBAR = '200000000' // 2 HBAR
const POLICY_CAP_TINYBAR = '100000000' // 1 HBAR
const QUOTE_TTL_MS = 5 * 60_000

const LIMITATIONS = [
  'Testnet only. HBAR only: HTS settlement is implemented but not exercised by this run.',
  'The provider is an in-process fixture that returns canned wallet-risk data.',
  'Quote signatures use the deterministic scheme hedron-mock-quote-sig-v1, not a provider key.',
  'Replay protection is in process memory; it does not survive a Broker restart.',
  'The settlement transaction still carries no memo naming the flow. Verification binds it by payer, amount, a single credit, consensus time, and one citing flow on a topic whose submit key was supplied out of band.',
]

/** Fixture provider. The data is canned and labelled as such in its own output. */
async function fixtureWalletRisk(action: unknown): Promise<unknown> {
  const account = (action as { account?: string } | null)?.account ?? 'unknown'
  return {
    fixture: true,
    provider: 'hedron-fixture-wallet-risk',
    notice: 'Fixture data for exercising the commerce loop. Not a real risk assessment.',
    account,
    score: 27,
    components: { accountAgeDays: 412, counterpartyExposure: 0.18, velocity: 0.07 },
    riskFlags: [],
  }
}

function fail(message: string): never {
  console.error(`✗ ${message}`)
  process.exit(1)
}

function gitCommit(): string {
  try {
    const head = execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
    const dirty = execSync('git status --porcelain', { stdio: ['ignore', 'pipe', 'ignore'] })
    return `${head.toString().trim()}${dirty.toString().trim().length > 0 ? '+dirty' : ''}`
  } catch {
    return 'unknown'
  }
}

function printChecks(label: string, v: MirrorVerificationResult): void {
  console.log(`  ${label} — mirror-node verification`)
  for (const [name, c] of Object.entries(v.receipt.checks)) {
    console.log(`    ${c.ok ? '✔' : '✗'} ${name}${c.detail ? ` — ${c.detail}` : ''}`)
  }
  console.log(
    `    ${v.topic.ok ? '✔' : '✗'} topic submit key${v.topic.detail ? ` — ${v.topic.detail}` : ''}`,
  )
  console.log(
    `    ${v.settlement.ok ? '✔' : '✗'} settlement${v.settlement.detail ? ` — ${v.settlement.detail}` : ''}`,
  )
}

async function main(): Promise<number> {
  const cfg = loadHedronConfig()
  validateForNetwork(cfg, 'testnet')
  if (!cfg.flags.runHederaIntegration) {
    fail('RUN_HEDERA_INTEGRATION=true is required: this demo submits real testnet transactions.')
  }
  const operatorId = cfg.hedera.operatorId
  const operatorKey = process.env['HEDERA_OPERATOR_KEY']
  if (operatorId === undefined || operatorKey === undefined || operatorKey === 'REPLACE_ME') {
    fail('HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY are required. There is no mock fallback.')
  }
  const payTo = cfg.adapters.x402.payTo
  if (payTo === undefined || payTo === operatorId) {
    fail('HEDRON_X402_PAY_TO must be a provider account different from the operator.')
  }
  const keyType = process.env['HEDERA_KEY_TYPE'] === 'ed25519' ? 'ed25519' : 'ecdsa'
  const mirrorNodeUrl = cfg.hedera.mirrorNodeUrl ?? MIRROR_NODE_URLS.testnet
  const facilitatorUrl = cfg.adapters.x402.facilitatorUrl ?? 'https://api.testnet.blocky402.com'

  const client = hieroClient({ network: 'testnet', operatorId, operatorKey, keyType })
  const submitKey = client.operatorPublicKey?.toStringRaw()
  if (submitKey === undefined) fail('operator public key is required to pin the audit topic')
  try {
    // --- real HCS topic ------------------------------------------------------
    let topicId = cfg.hcs.auditTopicId
    if (topicId === undefined || !/^\d+\.\d+\.\d+$/.test(topicId)) {
      topicId = await createAuditTopic(client, 'hedron audit trail v1')
      console.log(`✔ created audit topic ${topicId} (set HEDRON_HCS_AUDIT_TOPIC_ID to reuse it)`)
    }
    let hcsSubmits = 0
    const submit = hieroTopicSubmitter(client, topicId)
    const emitter = new TopicHcsEmitter({
      submit: (message) => {
        hcsSubmits += 1
        return submit(message)
      },
      reader: new MirrorHcsReader({ mirrorNodeUrl, topicId }),
    })

    // --- real x402 settlement ------------------------------------------------
    let settleCalls = 0
    const countingFetch: FetchLike = (url, init) => {
      if (url.endsWith('/settle')) settleCalls += 1
      return fetch(url, init)
    }
    const facilitator = new X402FacilitatorClient({
      baseUrl: facilitatorUrl,
      fetchImpl: countingFetch,
    })
    if (!(await facilitator.supportsHederaNetwork('hedera:testnet'))) {
      fail(`facilitator ${facilitatorUrl} does not advertise hedera:testnet`)
    }
    const adapter = new X402HederaAdapter({ facilitator, payTo, network: 'testnet' })
    const payer = new X402HederaPayer({
      accountId: operatorId,
      privateKey: operatorKey,
      keyType,
      network: 'testnet',
    })
    let paymentsSigned = 0
    const signPayment = async (ctx: SignPaymentContext): Promise<string> => {
      paymentsSigned += 1
      const built = await payer.buildPaymentHeader(
        await adapter.toWireRequirements(ctx.requirement),
      )
      return built.header
    }

    // --- registry, router, policy, broker ------------------------------------
    const registry = new AgentRegistry()
    const card: AgentCard = {
      identity: {
        id: 'fixture-wallet-risk',
        displayName: 'Wallet Risk (fixture provider)',
        publicKey: 'pk-fixture-wallet-risk',
      },
      manifest: { id: 'hedron/fixture-wallet-risk', kind: 'agent-runtime', version: '1' },
      capabilities: [
        {
          id: 'cap-wallet-risk-score',
          agentId: 'fixture-wallet-risk',
          name: 'wallet.risk-score',
          description: 'Risk score for a Hedera account (fixture data)',
          tags: ['wallet', 'risk'],
          pricing: { kind: 'fixed-hbar', amountTinybar: PRICE_TINYBAR },
          allowedRails: ['x402'],
          adapterId: 'hedron/fixture-wallet-risk',
        },
        {
          id: 'cap-wallet-risk-report',
          agentId: 'fixture-wallet-risk',
          name: 'wallet.risk-report',
          description: 'Full risk report, priced above the demo policy cap (fixture data)',
          tags: ['wallet', 'risk'],
          pricing: { kind: 'fixed-hbar', amountTinybar: OVER_CAP_TINYBAR },
          allowedRails: ['x402'],
          adapterId: 'hedron/fixture-wallet-risk',
        },
      ],
    }
    registry.register(card)
    const router = new Router(registry)
    const broker = new Broker({
      emitter,
      paymentAdapter: adapter,
      rules: policy.compose([
        policy.allowedRails({ rails: ['x402'] }),
        policy.maxPricePerCall({ asset: 'hbar', maxAmountTinybar: POLICY_CAP_TINYBAR }),
        policy.allow({ description: 'allow within rail and price gates' }),
      ]),
      operatorId,
      topicId,
      quoteVerifier: new RegistryQuoteVerifier(registry),
      mirrorNodeUrl,
    })

    const quoteFor = (capabilityName: string): { intent: IntentRequest; quote: QuoteResponse } => {
      const intent: IntentRequest = {
        intentId: `intent_${newPaymentId().slice(4)}`,
        correlationId: newCorrelationId(),
        caller: { id: operatorId, role: 'agent' },
        capabilityFilter: { name: capabilityName },
        action: { kind: capabilityName, account: payTo },
        expiresAt: new Date(Date.now() + QUOTE_TTL_MS).toISOString(),
      }
      const cap = router.discover(intent)[0]
      if (cap === undefined) fail(`no capability matches ${capabilityName}`)
      const quote = router.mockQuoteFromCapability(router.buildQuoteRequest(intent, cap), card, {
        ttlMs: QUOTE_TTL_MS,
        recipient: payTo,
      })
      return { intent, quote }
    }

    console.log(`network   testnet`)
    console.log(`operator  ${operatorId} (payer and HCS submitter)`)
    console.log(`provider  ${payTo}`)
    console.log(`topic     ${topicId}`)
    console.log(`x402      ${facilitatorUrl}\n`)

    // --- scenario 1: deny ----------------------------------------------------
    console.log('1) deny — quote over the policy cap')
    const denied = quoteFor('wallet.risk-report')
    const denyOut = await broker.runFlow({ ...denied, signPayment, execute: fixtureWalletRisk })
    const denyOk = denyOut.receipt.status === 'failed' && paymentsSigned === 0 && settleCalls === 0
    console.log(
      `  ${denyOk ? '✔' : '✗'} receipt ${denyOut.receipt.status}: ${denyOut.receipt.failureReason}`,
    )
    console.log(
      `  ${denyOk ? '✔' : '✗'} payments signed ${paymentsSigned}, /settle calls ${settleCalls}`,
    )

    // --- scenario 2: allow ---------------------------------------------------
    console.log('\n2) allow — policy pass, x402 settlement, provider result')
    const allowed = quoteFor('wallet.risk-score')
    let providerResult: unknown
    const allowOut = await broker.runFlow({
      ...allowed,
      signPayment,
      execute: async (action) => (providerResult = await fixtureWalletRisk(action)),
    })
    const allowOk =
      allowOut.receipt.status === 'completed' &&
      allowOut.receipt.resultHash === canonicalHash({ result: providerResult }) &&
      settleCalls === 1
    console.log(
      `  ${allowOk ? '✔' : '✗'} receipt ${allowOut.receipt.status}, payment ${allowOut.receipt.settlementId}`,
    )

    // --- scenario 3: replay --------------------------------------------------
    console.log('\n3) replay — same intent and quote again')
    const before = { hcsSubmits, settleCalls, paymentsSigned }
    const replayOut = await broker.runFlow({ ...allowed, signPayment, execute: fixtureWalletRisk })
    const replayOk =
      replayOut.receipt.receiptId === allowOut.receipt.receiptId &&
      hcsSubmits === before.hcsSubmits &&
      settleCalls === before.settleCalls &&
      paymentsSigned === before.paymentsSigned
    console.log(
      `  ${replayOk ? '✔' : '✗'} same receipt returned; no new payment signed, /settle call or HCS message`,
    )

    // --- independent verification: public mirror node only -------------------
    console.log('\n4) verify — public mirror node, no credentials')
    const denyCheck = await verifyReceiptOnMirror(denyOut.receipt, { mirrorNodeUrl, expectedSubmitKey: submitKey })
    printChecks('deny receipt', denyCheck)
    const allowCheck = await verifyReceiptOnMirror(allowOut.receipt, { mirrorNodeUrl, expectedSubmitKey: submitKey })
    printChecks('allow receipt', allowCheck)

    // --- evidence ------------------------------------------------------------
    const runId = `run_${new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, 'Z')}`
    const dir = join(process.env['HEDRON_EVIDENCE_DIR'] ?? 'evidence', 'testnet', runId)
    // Read before writing: this run's own evidence files would mark the tree dirty.
    const commit = gitCommit()
    mkdirSync(dir, { recursive: true })
    const write = (name: string, value: unknown): void =>
      writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`)
    write('receipt-deny.json', denyOut.receipt)
    write('receipt-allow.json', allowOut.receipt)
    write('provider-result.json', providerResult)

    const ok = denyOk && allowOk && replayOk && denyCheck.ok && allowCheck.ok
    const scenario = (
      flow: { intent: IntentRequest; quote: QuoteResponse },
      out: RunFlowOutput,
      check: MirrorVerificationResult,
      file: string,
    ) => {
      const r: VerifiableReceipt = out.receipt
      return {
        correlationId: flow.intent.correlationId,
        quoteId: flow.quote.quoteId,
        quoteHash: flow.quote.paymentRequirement.quoteHash,
        policyResult: r.settlementHash === NO_SETTLEMENT ? 'deny' : 'allow',
        receiptStatus: r.status,
        ...(r.failureReason !== undefined ? { failureReason: r.failureReason } : {}),
        paymentTransactionId: r.settlementId ?? null,
        amountTinybar: r.amount,
        recipient: r.recipient,
        hcsTopicId: r.hcsTopicId,
        hcsSequenceRange: [r.hcsSequenceStart, r.hcsSequenceEnd],
        resultHash: r.resultHash,
        receiptFile: file,
        links: [
          `${mirrorNodeUrl}/api/v1/topics/${r.hcsTopicId}/messages?sequencenumber=gte:${r.hcsSequenceStart}&sequencenumber=lte:${r.hcsSequenceEnd}`,
          `https://hashscan.io/testnet/topic/${r.hcsTopicId}`,
          ...(r.settlementId !== undefined
            ? [`https://hashscan.io/testnet/transaction/${r.settlementId}`]
            : []),
        ],
        verifier: check,
      }
    }
    write('manifest.json', {
      schema: 'hedron-run-manifest-v1',
      ok,
      runId,
      commit,
      network: 'testnet',
      operatorAccount: operatorId,
      providerAccount: payTo,
      facilitator: facilitatorUrl,
      mirrorNode: mirrorNodeUrl,
      scenarios: {
        deny: scenario(denied, denyOut, denyCheck, 'receipt-deny.json'),
        allow: scenario(allowed, allowOut, allowCheck, 'receipt-allow.json'),
        replay: {
          ok: replayOk,
          returnedReceiptId: replayOut.receipt.receiptId,
          newPaymentsSigned: paymentsSigned - before.paymentsSigned,
          newSettleCalls: settleCalls - before.settleCalls,
          newHcsMessages: hcsSubmits - before.hcsSubmits,
        },
      },
      verifyCommand: `npm run verify:receipt -- ${join(dir, 'receipt-allow.json')} --submit-key ${submitKey}`,
      limitations: LIMITATIONS,
    })

    console.log(`\nevidence  ${dir}`)
    console.log(`verify    npm run verify:receipt -- ${join(dir, 'receipt-allow.json')} --submit-key ${submitKey}`)
    console.log(ok ? '\nLive loop verified on testnet ✅' : '\nLive loop FAILED ❌')
    return ok ? 0 : 1
  } finally {
    client.close()
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? `✗ ${err.name}: ${err.message}` : err)
    process.exit(1)
  },
)
