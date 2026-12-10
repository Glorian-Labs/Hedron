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
import type { VerifiableReceipt } from '../types'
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
  /** If set, the topic's submit key must be exactly this public key (hex). */
  expectedSubmitKey?: string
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
    } else if (
      opts.expectedSubmitKey !== undefined &&
      info.submitKey.key.toLowerCase() !== opts.expectedSubmitKey.toLowerCase()
    ) {
      topic = {
        ok: false,
        detail: 'topic submit key is not the expected key',
        submitKey: info.submitKey.key,
      }
    } else {
      topic = { ok: true, submitKey: info.submitKey.key }
    }
    settlement = await checkSettlement(receipt, fetchImpl, base)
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

async function checkSettlement(
  receipt: VerifiableReceipt,
  fetchImpl: MirrorFetch,
  base: string,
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
  const credits =
    asset.kind === 'hbar'
      ? (tx.transfers ?? [])
      : (tx.token_transfers ?? []).filter((t) => t.token_id === asset.tokenId)
  const credited = credits
    .filter((t) => t.account === receipt.recipient)
    .reduce((sum, t) => sum + BigInt(t.amount), 0n)
  if (credited !== BigInt(receipt.amount)) {
    return {
      ok: false,
      detail: `recipient ${receipt.recipient} was credited ${credited}, receipt says ${receipt.amount}`,
      ...found,
      ...at,
    }
  }
  return { ok: true, ...found, ...at }
}
