/**
 * Credential-free receipt verification against a public mirror node.
 *
 * `verifyReceipt` proves a receipt matches its audit chain. This adds what only
 * the network can tell a third party: that the chain sits on a topic nobody
 * else can write to, and that the payment it names really settled on-ledger
 * for the amount and recipient in the receipt.
 */

import {
  HcsReadError,
  MirrorHcsReader,
  mirrorGetJson,
  toMirrorTransactionId,
  type MirrorFetch,
  type MirrorTopicMessage,
} from '../hcs/mirror'
import type { HcsAuditEvent, VerifiableReceipt } from '../types'
import { NO_SETTLEMENT, verifyReceipt, type VerificationCheck, type VerificationResult } from './index'

export interface MirrorVerificationOptions {
  /**
   * Mirror node to trust. Supplied by the verifier, never taken from the
   * receipt: `receipt.verification.mirrorHints` are hints, not authority.
   */
  mirrorNodeUrl: string
  fetchImpl?: MirrorFetch
  /** Passed to `MirrorHcsReader`; how long to wait for the mirror to index. */
  indexWaitMs?: number
  /**
   * Public key that must be the topic's submit key. Required. A receipt does
   * not get to name its own topic and have that topic trusted.
   */
  expectedSubmitKey: string
}

export interface MirrorVerificationResult {
  ok: boolean
  receiptId: string
  /** The seven chain checks, evaluated on events read from the mirror node. */
  receipt: VerificationResult
  /** Topic exists, is not deleted, and is write-restricted by a submit key. */
  topic: VerificationCheck & { submitKey?: string }
  /** The settlement transaction succeeded and paid what the receipt says. */
  settlement: VerificationCheck & { transactionId?: string; consensusTimestamp?: string }
  /** Accounts that paid for the topic messages in the receipt's range. */
  submitters: string[]
}

interface MirrorTransaction {
  result?: string
  consensus_timestamp?: string
  transfers?: Array<{ account: string; amount: number | string }>
  token_transfers?: Array<{ token_id: string; account: string; amount: number | string }>
}

export async function verifyReceiptOnMirror(
  receipt: VerifiableReceipt,
  opts: MirrorVerificationOptions,
): Promise<MirrorVerificationResult> {
  const reader = new MirrorHcsReader({
    mirrorNodeUrl: opts.mirrorNodeUrl,
    topicId: receipt.hcsTopicId,
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.indexWaitMs !== undefined ? { indexWaitMs: opts.indexWaitMs } : {}),
  })
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as MirrorFetch)
  const base = opts.mirrorNodeUrl.replace(/\/$/, '')

  let messages: MirrorTopicMessage[] = []
  const chain = await verifyReceipt(receipt, {
    readSequenceRange: async (start, end) => {
      messages = await reader.readMessages(start, end)
      return messages.map((m) => m.event)
    },
  })
  const submitters = [...new Set(messages.map((m) => m.payerAccountId))]

  let topic: MirrorVerificationResult['topic'] = { ok: false, detail: 'not checked' }
  let settlement: MirrorVerificationResult['settlement'] = { ok: false, detail: 'not checked' }
  try {
    const info = await reader.topicInfo()
    if (info === null) {
      topic = { ok: false, detail: `topic ${receipt.hcsTopicId} not found on the mirror node` }
    } else if (info.deleted) {
      topic = { ok: false, detail: 'topic is deleted' }
    } else if (info.submitKey === null) {
      topic = { ok: false, detail: 'topic has no submit key: anyone can write to it' }
    } else if (opts.expectedSubmitKey.trim() === '') {
      topic = { ok: false, detail: 'expected submit key was not provided', submitKey: info.submitKey.key }
    } else if (info.submitKey.key.toLowerCase() !== opts.expectedSubmitKey.toLowerCase()) {
      topic = {
        ok: false,
        detail: 'topic submit key is not the expected key',
        submitKey: info.submitKey.key,
      }
    } else {
      topic = { ok: true, submitKey: info.submitKey.key }
    }
    settlement = await checkSettlement(receipt, fetchImpl, base, messages.map((m) => m.event), reader)
  } catch (err) {
    if (!(err instanceof HcsReadError)) throw err
    if (topic.detail === 'not checked') topic = { ok: false, detail: err.message }
    settlement = { ok: false, detail: err.message }
  }

  return {
    ok: chain.ok && topic.ok && settlement.ok,
    receiptId: receipt.receiptId,
    receipt: chain,
    topic,
    settlement,
    submitters,
  }
}

/** Whole-number amounts only. Floats and junk return undefined instead of throwing. */
function wholeAmount(amount: number | string): bigint | undefined {
  if (typeof amount === 'number') {
    if (!Number.isInteger(amount)) return undefined
    return BigInt(amount)
  }
  if (!/^-?\d+$/.test(amount)) return undefined
  return BigInt(amount)
}

/** Mirror consensus timestamp `seconds.nanos` to epoch milliseconds. */
function consensusMs(timestamp: string): number | undefined {
  const match = /^(\d+)\.(\d+)$/.exec(timestamp)
  if (match === null) return undefined
  const seconds = Number(match[1])
  const millis = Number((match[2] ?? '').slice(0, 3).padEnd(3, '0'))
  if (!Number.isFinite(seconds) || !Number.isFinite(millis)) return undefined
  return seconds * 1000 + millis
}

async function checkSettlement(
  receipt: VerifiableReceipt,
  fetchImpl: MirrorFetch,
  base: string,
  flowEvents: HcsAuditEvent[],
  reader: MirrorHcsReader,
): Promise<MirrorVerificationResult['settlement']> {
  if (receipt.settlementHash === NO_SETTLEMENT) {
    // `verifyReceipt` already requires that the chain holds no payment event.
    return { ok: true, detail: 'no settlement: the flow ended before payment' }
  }
  const mirrorTxId =
    receipt.settlementId !== undefined ? toMirrorTransactionId(receipt.settlementId) : undefined
  if (receipt.settlementId === undefined || mirrorTxId === undefined) {
    return {
      ok: false,
      detail: `settlementId ${receipt.settlementId ?? '(missing)'} is not a Hedera transaction id`,
    }
  }
  if (receipt.asset.kind === 'evm-erc20') {
    return { ok: false, detail: 'EVM settlements cannot be checked on a Hedera mirror node' }
  }
  if (!/^\d+$/.test(receipt.amount)) {
    return { ok: false, detail: `receipt amount ${receipt.amount} is not a whole number` }
  }

  const claimants = (await reader.readAll()).filter((event) => {
    if (event.eventType !== 'PAYMENT_VERIFIED') return false
    const payload = event.payload as { settlementId?: string } | undefined
    return payload?.settlementId === receipt.settlementId
  })
  const flows = new Set(claimants.map((event) => event.flowId))
  if (flows.size > 1) {
    return {
      ok: false,
      detail: `settlement ${receipt.settlementId} is cited by ${flows.size} flows`,
      transactionId: receipt.settlementId,
    }
  }

  const body = (await mirrorGetJson(fetchImpl, `${base}/api/v1/transactions/${mirrorTxId}`)) as {
    transactions?: MirrorTransaction[]
  } | null
  const tx = body?.transactions?.[0]
  const found = { transactionId: receipt.settlementId }
  if (tx === undefined) {
    return { ok: false, detail: 'settlement transaction not found on the mirror node', ...found }
  }
  const at = tx.consensus_timestamp !== undefined ? { consensusTimestamp: tx.consensus_timestamp } : {}
  if (tx.result !== 'SUCCESS') {
    return { ok: false, detail: `settlement transaction result is ${tx.result}`, ...found, ...at }
  }

  const asset = receipt.asset
  const entries =
    asset.kind === 'hbar'
      ? (tx.transfers ?? [])
      : (tx.token_transfers ?? []).filter((t) => t.token_id === asset.tokenId)
  const credits = entries.filter((t) => t.account === receipt.recipient)
  if (credits.length !== 1) {
    return {
      ok: false,
      detail: `recipient ${receipt.recipient} has ${credits.length} credit entries; a payment is one`,
      ...found,
      ...at,
    }
  }
  const credited = wholeAmount(credits[0]?.amount ?? '')
  if (credited === undefined) {
    return { ok: false, detail: 'transfer amount is not a whole number', ...found, ...at }
  }
  if (credited !== BigInt(receipt.amount)) {
    return {
      ok: false,
      detail: `recipient ${receipt.recipient} was credited ${credited}, receipt says ${receipt.amount}`,
      ...found,
      ...at,
    }
  }
  if (receipt.payerAccount !== undefined) {
    const debited = entries
      .filter((t) => t.account === receipt.payerAccount)
      .map((t) => wholeAmount(t.amount))
    if (debited.some((amount) => amount === undefined)) {
      return { ok: false, detail: 'payer transfer amount is not a whole number', ...found, ...at }
    }
    const paid = (debited as bigint[]).filter((amount) => amount < 0n).reduce((sum, amount) => sum - amount, 0n)
    if (paid < BigInt(receipt.amount)) {
      return {
        ok: false,
        detail: `payer ${receipt.payerAccount} debited ${paid}, receipt says ${receipt.amount}`,
        ...found,
        ...at,
      }
    }
  }

  const quoted = flowEvents.find((event) => event.eventType === 'QUOTE_RECEIVED')
  const settledAt = tx.consensus_timestamp !== undefined ? consensusMs(tx.consensus_timestamp) : undefined
  const quotedAt = quoted !== undefined ? Date.parse(quoted.timestamp) : Number.NaN
  const issuedAt = Date.parse(receipt.issuedAt)
  const skewMs = 120_000
  if (
    settledAt === undefined ||
    !Number.isFinite(quotedAt) ||
    !Number.isFinite(issuedAt) ||
    settledAt < quotedAt - skewMs ||
    settledAt > issuedAt + skewMs
  ) {
    return {
      ok: false,
      detail: 'settlement consensus time is outside the quote-to-receipt window',
      ...found,
      ...at,
    }
  }
  return { ok: true, ...found, ...at }
}
