# Quickstart

> Estimated time: 2 minutes for the mocked demo, 10 minutes for the testnet demo.

## Requirements

- Node.js 20+
- npm 10+
- (Testnet demo only) A Hedera testnet account from <https://portal.hedera.com>

## Install

```bash
git clone https://github.com/Glorian-Labs/Hedron.git
cd Hedron
npm install
cp .env.example .env
```

`.env.example` has placeholders for every variable Hedron understands. The mocked demo works without filling any in.

## Mocked local demo

```bash
npm run demo:local
```

What it does:

1. Boots an in-memory registry with three example agents.
2. Sends an `IntentRequest` through the Router.
3. Collects mocked `QuoteResponse`s.
4. Runs the policy engine — the demo policy denies any quote > 5 HBAR and requires approval > 2 HBAR.
5. Approves the chosen quote (auto-approved in mock mode).
6. Runs a mocked HBAR settlement.
7. Executes the provider agent (returns a deterministic stub result).
8. Issues a `VerifiableReceipt` and prints its `verifyReceipt(...)` result.

You should see, near the end:

```
✔ schema           ok
✔ signature        ok
✔ chainIntegrity   ok
✔ anchoring        ok
✔ policyConsistent ok
✔ status           ok
Receipt verified: receiptId=…
```

No HCS calls are made in mock mode. The chain is computed locally with the same canonical-encoding rules as `docs/HCS_RECEIPTS.md` so the verifier path is real.

## Optional Hedera testnet

`npm run demo:testnet` runs the loop on Hedera testnet with real transactions. It has no mock fallback and exits non-zero if anything is missing or unverified.

Set in `.env`:

```bash
HEDERA_NETWORK=testnet
HEDERA_OPERATOR_ID=0.0.xxxxx        # funded testnet account: pays and writes the audit topic
HEDERA_OPERATOR_KEY=...             # its private key
HEDERA_KEY_TYPE=ecdsa               # or ed25519
HEDRON_X402_PAY_TO=0.0.yyyyy        # provider account; must differ from the operator
RUN_HEDERA_INTEGRATION=true
```

It then:

1. Creates an audit topic with the operator's key as submit key, unless `HEDRON_HCS_AUDIT_TOPIC_ID` is set.
2. **Deny:** requests a capability priced over the policy cap. The Broker issues a failed receipt; nothing is signed or settled.
3. **Allow:** requests `wallet.risk-score` for 1000 tinybar. The operator signs an x402 transfer, the facilitator settles it, a fixture provider returns canned data, and the Broker issues a receipt.
4. **Replay:** runs the allowed flow again and gets the same receipt with no new payment or HCS message.
5. Verifies both receipts through the public mirror node and writes `receipt-*.json` and `manifest.json` to `evidence/testnet/<run>/`.

Each HCS message waits for its network receipt, so expect the run to take a minute or more. It spends a small amount of testnet HBAR on topic and message fees plus the 1000-tinybar payment.

Anyone can then check a receipt without credentials:

```bash
npm run verify:receipt -- evidence/testnet/<run>/receipt-allow.json --submit-key <topic submit key>
```

`RUN_HEDERA_INTEGRATION=true npm run test:integration` runs the x402 probe and this demo together. Without the flag it prints `SKIPPED` and runs nothing.

The live path that exists today is the x402 exact HBAR probe (`npm run e2e:x402:testnet`). See [`X402_ADAPTER.md`](X402_ADAPTER.md). Operator credentials stay in `.env`; never commit them.

## Running the test suite

```bash
npm run typecheck
npm run lint
npm run test           # = test:unit
npm run test:contracts # Hardhat
```

`npm run test:integration` is opt-in:

```bash
RUN_HEDERA_INTEGRATION=true npm run test:integration
```

CI runs the unit, lint, typecheck, and contract paths only. Integration tests never run in CI by default.

## Next steps

- [`RUNBOOK.md`](RUNBOOK.md) — operating Hedron: provisioning, failure recovery, key rotation
- [`ARCHITECTURE.md`](ARCHITECTURE.md) — components and lifecycle
- [`ROUTER_BROKER.md`](ROUTER_BROKER.md) — the commerce loop in detail
- [`HEDERA_AGENT_KIT_PLUGIN.md`](HEDERA_AGENT_KIT_PLUGIN.md) — plug Hedron commerce into a HAK v4 agent
- [`DAYDREAMS_ADAPTER.md`](DAYDREAMS_ADAPTER.md) — wire Hedron into a Daydreams agent
