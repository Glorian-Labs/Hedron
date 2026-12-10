/**
 * Live integration checks against Hedera testnet. Opt-in.
 *
 *   RUN_HEDERA_INTEGRATION=true npm run test:integration
 *
 * Without the flag nothing runs and the script says so; it does not report a
 * pass. With the flag, missing operator credentials are a failure, not a skip.
 */

import { spawnSync } from 'node:child_process'
import { loadEnvIfNeeded } from '../src/utils/env'

loadEnvIfNeeded()

if (process.env['RUN_HEDERA_INTEGRATION'] !== 'true') {
  console.log('SKIPPED: RUN_HEDERA_INTEGRATION is not "true". No live checks were run.')
  process.exit(0)
}

const steps: Array<[label: string, script: string]> = [
  ['x402 facilitator probe', 'scripts/e2e-x402-testnet.ts'],
  ['Broker loop on testnet (HCS + x402 + mirror verification)', 'demo/testnet.ts'],
]

let failed = 0
for (const [label, script] of steps) {
  console.log(`\n=== ${label} ===`)
  const run = spawnSync('npx', ['tsx', script], { stdio: 'inherit' })
  if (run.status !== 0) {
    failed += 1
    console.log(`✗ ${label} failed (exit ${run.status ?? run.signal})`)
  }
}

console.log(failed === 0 ? '\nintegration: all live checks passed' : `\nintegration: ${failed} step(s) FAILED`)
process.exit(failed === 0 ? 0 : 1)
