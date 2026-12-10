/**
 * Write side of a real HCS audit topic, on `@hiero-ledger/sdk`.
 *
 * Kept out of the `hedron/hcs` barrel so the read path (mirror node, no keys)
 * never loads the SDK. Import from `hedron/hcs/hiero`.
 */

import {
  Client,
  PrivateKey,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
} from '@hiero-ledger/sdk'
import { ConfigError } from '../errors'
import type { HcsSubmitFn } from './index'

export interface HieroOperator {
  network: 'mainnet' | 'testnet' | 'previewnet'
  operatorId: string
  /** Operator private key, DER or hex. Used to sign; never logged or stored. */
  operatorKey: string
  keyType?: 'ecdsa' | 'ed25519'
}

export function hieroClient(opts: HieroOperator): Client {
  const key =
    opts.keyType === 'ed25519'
      ? PrivateKey.fromStringED25519(opts.operatorKey)
      : PrivateKey.fromStringECDSA(opts.operatorKey)
  return Client.forName(opts.network).setOperator(opts.operatorId, key)
}

/**
 * Create an audit topic whose submit key is the operator's key, so only the
 * operator can write to it. No admin key is set: the topic cannot be deleted
 * or re-keyed afterwards.
 */
export async function createAuditTopic(client: Client, memo: string): Promise<string> {
  const submitKey = client.operatorPublicKey
  if (submitKey === null) throw new ConfigError('client has no operator; cannot create a topic')
  const response = await new TopicCreateTransaction()
    .setSubmitKey(submitKey)
    .setTopicMemo(memo)
    .execute(client)
  const receipt = await response.getReceipt(client)
  if (receipt.topicId === null) throw new ConfigError('topic creation returned no topic id')
  return receipt.topicId.toString()
}

/** `HcsSubmitFn` that submits to `topicId` and waits for each chunk's receipt. */
export function hieroTopicSubmitter(client: Client, topicId: string): HcsSubmitFn {
  return async (message) => {
    const responses = await new TopicMessageSubmitTransaction()
      .setTopicId(topicId)
      .setMessage(message)
      .executeAll(client)
    const sequenceNumbers: number[] = []
    for (const response of responses) {
      const receipt = await response.getReceipt(client)
      if (receipt.topicSequenceNumber === null) {
        throw new Error(`HCS submit to ${topicId} returned no sequence number`)
      }
      sequenceNumbers.push(receipt.topicSequenceNumber.toNumber())
    }
    return {
      firstSequenceNumber: Math.min(...sequenceNumbers),
      lastSequenceNumber: Math.max(...sequenceNumbers),
    }
  }
}
