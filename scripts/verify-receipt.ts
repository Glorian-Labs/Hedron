/**
 * Verify a Hedron receipt against a public Hedera mirror node.
 *
 * Needs no operator account and no keys: it reads the receipt file, the audit
 * topic, and the settlement transaction, and nothing else.
 *
 *   npm run verify:receipt -- <receipt.json> --submit-key <hex>
 *                             [--network testnet|mainnet] [--mirror <url>] [--json]
 *
 * Exit code 0 only when every check passes.
 */

import { readFileSync } from 'node:fs'
import { MIRROR_NODE_URLS } from '../src/hcs/mirror'
import { verifyReceiptOnMirror } from '../src/receipts'
import type { VerifiableReceipt } from '../src/types'

function usage(message: string): never {
  console.error(message)
  console.error(
    'usage: npm run verify:receipt -- <receipt.json> --submit-key <hex> [--network testnet|mainnet] [--mirror <url>] [--json]',
  )
  process.exit(2)
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  let file: string | undefined
  let network = 'testnet'
  let mirror: string | undefined
  let submitKey: string | undefined
  let json = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string
    if (arg === '--json') json = true
    else if (arg === '--network') network = args[++i] ?? usage('--network needs a value')
    else if (arg === '--mirror') mirror = args[++i] ?? usage('--mirror needs a value')
    else if (arg === '--submit-key') submitKey = args[++i] ?? usage('--submit-key needs a value')
    else if (arg.startsWith('--')) usage(`unknown option ${arg}`)
    else file = arg
  }
  if (file === undefined) usage('missing receipt file')
  if (submitKey === undefined || submitKey.trim() === '') {
    usage('--submit-key is required: a receipt does not get to choose which topic key to trust')
  }
  const mirrorNodeUrl =
    mirror ??
    MIRROR_NODE_URLS[network as keyof typeof MIRROR_NODE_URLS] ??
    usage(`unknown network ${network}`)

  const receipt = JSON.parse(readFileSync(file, 'utf8')) as VerifiableReceipt
  const result = await verifyReceiptOnMirror(receipt, {
    mirrorNodeUrl,
    expectedSubmitKey: submitKey,
  })

  if (json) {
    console.log(JSON.stringify(result, null, 2))
    return result.ok ? 0 : 1
  }

  const line = (ok: boolean, name: string, detail?: string): void =>
    console.log(`${ok ? '✔' : '✗'} ${name.padEnd(18)}${detail ? ` ${detail}` : ''}`)
  console.log(`receipt   ${receipt.receiptId} (${receipt.status})`)
  console.log(`mirror    ${mirrorNodeUrl}`)
  console.log(
    `topic     ${receipt.hcsTopicId} messages ${receipt.hcsSequenceStart}–${receipt.hcsSequenceEnd}\n`,
  )
  for (const [name, check] of Object.entries(result.receipt.checks)) {
    line(check.ok, name, check.detail)
  }
  line(
    result.topic.ok,
    'topicSubmitKey',
    result.topic.detail ?? `${result.topic.submitKey}, written by ${result.submitters.join(', ')}`,
  )
  line(
    result.settlement.ok,
    'settlement',
    result.settlement.detail ??
      `${result.settlement.transactionId} SUCCESS at ${result.settlement.consensusTimestamp}, ${receipt.amount} → ${receipt.recipient}`,
  )
  console.log(result.ok ? '\nReceipt verified ✅' : '\nVerification FAILED ❌')
  return result.ok ? 0 : 1
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? `✗ ${err.name}: ${err.message}` : err)
    process.exit(1)
  },
)
