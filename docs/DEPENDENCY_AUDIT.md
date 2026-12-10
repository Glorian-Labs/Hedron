# Dependency audit status

Last reviewed **2026-12-10** against full-tree `npm audit` (dev + peer installs) on `0.2.0-alpha.0`, branch `chore/deps-hak-4.2`.

## Current state

**6 advisories: 0 critical, 3 high, 3 moderate.** Down from 32 (2 critical, 16 high, 14 moderate) on the same day before the alignment. `npm audit --omit=dev` reports 0 before and after.

Installed (one copy each; `npm ls` exits 0, no `overrides` block):

| Package | Before | Now |
|---|---|---|
| `@hashgraph/hedera-agent-kit` | 4.0.0 | 4.2.0 |
| `@x402/hedera`, `@x402/core` | 2.20.0 | 2.33.0 |
| `@hiero-ledger/sdk` | 2.86.2 + 2.85.0 (two copies) | 2.90.1 (exact pin of `@x402/hedera@2.33.0`) |
| `zod` | 3.25.76 | 4.6.7 (exact pin of HAK 4.2.0) |
| `vitest`, `@vitest/coverage-v8` | 4.1.10 | 4.1.12 |
| `rimraf` | ^6.0.1 | ^6.1.4 (pulls `glob` 14.0.9) |

## What was fixed

| Action | Effect |
|---|---|
| HAK 4.2.0, `@x402/*` 2.33.0, SDK 2.90.1, zod 4.6.7 | 32 → 25. Removed the second SDK copy and the `react-native` chain under `@hiero-ledger/sdk@2.85.0`, and with it one `cross-spawn` and the `shell-quote` critical. Cleared the HAK ≤4.1.1, `@x402/*` ≤2.28.0 and zod <4.6.6 highs. |
| Lockfile refresh of in-range transitives | 25 → 11. `cross-spawn` 7.1.2 (last critical), `brace-expansion`, `js-yaml`, `nanoid`, `source-map-js`, the vitest bundler. |
| `vitest` 4.1.12 | 11 → 8. `@vitest/mocker` path-traversal / mock-injection moderates. |
| `rimraf` 6.1.4 | 8 → 6. `glob` ≤14.0.5 and its `minimatch`. |

npm 10.9.9's resolver crashes on this tree (`Cannot read properties of null (reading 'edgesOut')` in `#loadPeerSet`, under the vitest peer set) for `npm audit fix`, `npm update` and a clean `npm install`. The lockfile changes were made with npm 11.21.3 (`npx npm@11 ...`). The resulting lockfile is v3, and `npm ci` on npm 10 installs it cleanly.

## Remaining 6 — why they stay

All six are one chain: `ws` → `ethers` → `@hiero-ledger/sdk` / HAK. None can be fixed by a version bump, and overrides are off the table (`AGENTS.md`).

| Advisory | Sev | Reaches us via | Why it stays |
|---|---|---|---|
| `ws` 8.0.0–8.22.2 | high | `ethers@6.16.0` (SDK), `ethers@6.17.0` (HAK) | `ethers` exact-pins `ws` (8.17.1 / 8.21.0). `ethers` 6.17.0 is the latest and still pins 8.21.0; the fix is `ws` ≥8.23. |
| `ethers` | high | `@hiero-ledger/sdk`, HAK | Flagged only for `ws`. SDK 2.91.0 (latest) still pins `ethers@6.16.0`. |
| `@hashgraph/hedera-agent-kit` | high | direct (optional peer) | Flagged only for `ethers` + SDK. 4.2.0 is latest. |
| `protobufjs` 8.0.0–8.7.2 | moderate | `@hiero-ledger/sdk`, `@hiero-ledger/proto` | SDK exact-pins `protobufjs@8.6.6` (2.90.1 and 2.91.0). |
| `@hiero-ledger/sdk` | moderate | direct | Flagged for `ethers` + `protobufjs`. `@x402/hedera@2.33.0` exact-pins 2.90.1, so moving to 2.91.0 would bring back two copies and still not clear it. |
| `@x402/hedera` | moderate | direct | Flagged only for the SDK it pins. 2.33.0 is latest. npm's suggested "fix" is a downgrade to 2.17.0 (semver-major, pre-dates the scheme we use). |

What clears them: an `ethers` release that moves `ws` to ≥8.23, then SDK and HAK releases that take it, and an SDK release on `protobufjs` ≥8.7.3. Re-run `npm audit` when `@hiero-ledger/sdk` or `ethers` publish.

### Exposure assessment

Worth being precise rather than alarmist:

- The three `protobufjs` advisories (GHSA-vr58-973w-rrxh unbounded recursion in `Any.fromObject`, GHSA-85hq-9rm8-3w8q decoding across field and message boundaries on malformed input, GHSA-v773-3wx6-qc35 DoS from oversized integer literals in ProtoJSON and Text Format) are reached by feeding **attacker-controlled protobuf or ProtoJSON input to a decoder**. Hedron parses no untrusted schemas and decodes only Hedera consensus/mirror responses from the endpoints it dialled.
- `ws` and `ethers` arrive through the Hedera SDK's and HAK's WebSocket/EVM paths. The three `ws` advisories (GHSA-58qx-3vcg-4xpx, GHSA-96hv-2xvq-fx4p, GHSA-37g9-w4hg-h9qr) are memory disclosure and memory-exhaustion DoS on an open WebSocket. Hedron's x402 rail uses HTTPS to a facilitator and REST to a mirror node — it opens no WebSocket.
- `@hashgraph/hedera-agent-kit` is an **optional peer dependency**; consumers who never load the HAK adapter never install it.

None of these are reachable from Hedron's own code paths in a way an external caller controls. They are real advisories in the dependency tree and should not be dismissed, but they do not currently represent an exploitable path in this SDK.

`npm audit` in CI is intentionally **warn-only** for exactly this reason: the remaining set cannot be actioned by us, and failing the build on them would train people to ignore the signal.

## When to revisit

- When `ethers` publishes with `ws` ≥8.23 — that alone clears the three highs once the SDK and HAK take it.
- When `@hiero-ledger/sdk` ships `protobufjs` ≥8.7.3, and `@x402/hedera` re-pins to that SDK (keep exactly one SDK copy).
- Before any mainnet deployment, re-run this audit and re-assess exposure with real value at risk. The reasoning above is scoped to a testnet-only SDK.

## Reproducing

```bash
npm audit                 # summary
npm audit --json          # full advisory detail
npm ls protobufjs         # show duplicate/conflicting resolutions
```
