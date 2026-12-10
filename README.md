# Hedron

> **Hedron is a Hedera-native agentic commerce SDK and Router/Broker runtime for autonomous agents.** It lets agents and apps discover capabilities, request quotes, enforce policy, settle payments, execute workflows, and produce verifiable HCS-backed receipts.

[![CI](https://github.com/Glorian-Labs/Hedron/actions/workflows/ci.yml/badge.svg)](https://github.com/Glorian-Labs/Hedron/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Hedera](https://img.shields.io/badge/Hedera-testnet--first-2acac0.svg)](https://hedera.com)
[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](https://opensource.org/licenses/ISC)

---

## Origins

Hedron began as a Glorian Labs project exploring autonomous-agent coordination on Hedera. It was recognized with **3rd place in the AI & DePIN track at the Hedera Africa Hackathon** (a **$30,000 prize**), alongside 1,300+ submissions and 13,000+ participants.

- DoraHacks winners page: <https://dorahacks.io/hackathon/hederahackafrica/winner>
- The Hashgraph Association announcement: <https://www.hashgraph.swiss/news-all/2025-hedera-africa-hackathon-announces-winners-officially-becomes-the-largest-web3-hackathon-globally>

The v0.2 branch is a deliberate productionization pass: it keeps the protocol foundations (A2A, AP2, HCS-10, x402) and rebuilds the runtime around an explicit Router/Broker contract with HCS-anchored receipts. Hackathon-era materials are preserved in private project notes outside the public repo.

---

## Status

Hedron is **v0.2 in progress**. Public APIs may change until `v0.2.0` is tagged. Work is **testnet-first**; mainnet is not implied.

What is proven today:

- **Local loop.** `npm run demo:local` runs discover → quote → policy → pay → execute → receipt against in-memory mocks. Receipt verification is real; HCS and settlement are mocked.
- **Quote trust boundary + HAK v4 plugin.** Quote signature, expiry, and `requirementConsistent` checks are required on `Broker.runFlow`. The Hedera Agent Kit plugin exercises that loop offline (`npm run example:hak`).
- **x402 exact HBAR rail.** `npm run e2e:x402:testnet` settles a real `TransferTransaction` through a Hedera facilitator on testnet. That probe covers the rail alone.
- **Mirror-node read path.** `MirrorHcsReader` and the settlement check in `verifyReceiptOnMirror` have been run against the public testnet mirror node. No credentials are involved.
- **Full loop on testnet.** `npm run demo:testnet` ran a policy deny, an allowed paid call, and a replay through `Broker.runFlow` on a real HCS topic with x402 settlement, then verified both receipts from the public mirror node. The run is recorded in [`evidence/testnet/run_20261210T112847Z/manifest.json`](evidence/testnet/run_20261210T112847Z/manifest.json): topic `0.0.11818532`, sequence ranges 20–27 (deny) and 28–38 (allow), payment `0.0.7162784@1796902112.923462867` crediting 1000 tinybar to the provider account. It is one run, HBAR only, with a fixture provider; the manifest lists its limitations.
- **Credential-free verification.** `npm run verify:receipt -- evidence/testnet/run_20261210T112847Z/receipt-allow.json --submit-key 02b8ae00480fe5ed3323554cf55fde91f8b5e9a0f61fc7f160029b0c9b6e9e403c` re-checks that receipt against the mirror node from a clean clone. The submit key is the topic's public key, taken from the run manifest. The check covers the event chain, the anchored receipt hash, that key, and the settlement transaction's result, amount, recipient, payer, and time.

Not implemented:

- Provider quote signatures with real keys. Quotes use the deterministic `hedron-mock-quote-sig-v1` scheme.
- Durable idempotency. Replay protection is per process and in memory.
- Direct HBAR / HTS settlement without x402 (`src/settlement/hedera` is a type surface), and a live HTS run on the x402 rail.
- MCP server, hosted Router/Broker, mainnet.

Do not treat logs, CI, or a passing rail probe as a completed commerce flow. A flow without a `RECEIPT_ISSUED` event on a public HCS topic did not succeed.

For versioned milestones see [`docs/ROADMAP.md`](docs/ROADMAP.md).

---

## What Hedron is

Hedron is the **commerce and proof layer** for agents on Hedera. Two surfaces:

1. **A Router/Broker runtime** that coordinates the canonical agent commerce loop:

   `discover agent → request quote → approve/pay → execute → log/attest → verify receipt`

2. **A TypeScript SDK** that lets external agent runtimes (Daydreams, Hedera Agent Kit v4 plugins, custom A2A/MCP agents) and applications participate in that loop with a small, deterministic surface.

Hedron makes the **proof** first-class: every step produces a structured HCS event, every flow ends with a verifiable receipt that anchors the result hash, payment id, policy decision hash, and HCS sequence range.

## Why Hedera

- **HCS** gives ordered, low-cost, queryable audit trails. Hedron commerce events live on a dedicated HCS topic, not in app logs.
- **HBAR / HTS** settlement is fast and deterministic — receipts are usable as the source of truth instead of an off-chain database.
- **x402 on Hedera** (exact payment scheme) lets HTTP-native agent calls pay per request with HBAR or HTS tokens directly, without a separate billing stack.
- **Hedera Agent Kit v4** ships first-class policies/hooks and modular plugins — Hedron exposes its commerce actions as a plugin so HAK agents inherit the policy surface for free.

## Architecture (high level)

```mermaid
flowchart LR
  User[User / App / Agent] -->|IntentRequest| Router
  Router -->|discover| Registry[(Agent Registry)]
  Router -->|QuoteRequest| Broker
  Broker -->|policy check| Policy[Policy Engine]
  Policy -->|allow/deny/approve| Broker
  Broker -->|settle| Settlement[Settlement Adapter]
  Settlement -->|HBAR/HTS/x402| Rails[(Payment Rails)]
  Broker -->|execute| Agent[Provider Agent]
  Broker -->|emit| HCS[(HCS Audit Topic)]
  Broker -->|issue| Receipt[VerifiableReceipt]
  Receipt -->|anchored on| HCS
```

For the detailed component breakdown see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).
For the canonical event schema see [`docs/HCS_RECEIPTS.md`](docs/HCS_RECEIPTS.md).
For the Router/Broker contract see [`docs/ROUTER_BROKER.md`](docs/ROUTER_BROKER.md).

## Quickstart

> Requires Node 20+ and npm 10+.

```bash
git clone https://github.com/Glorian-Labs/Hedron.git
cd Hedron
npm install
cp .env.example .env   # placeholders are enough for the mocked demo
```

### Mocked local demo (no credentials needed)

```bash
npm run demo:local
```

Walks through the full discover → quote → approve → pay → execute → receipt loop against in-memory mocks. The receipt verifier runs at the end and prints the verification path.

### Optional x402 testnet probe

Without credentials, `npm run e2e:x402:testnet` runs facilitator `/supported` and `/verify` only. With `HEDERA_OPERATOR_ID` / `HEDERA_OPERATOR_KEY` it also settles 100 tinybar on-chain. Set `HEDRON_E2E_PAY_TO` to a **different** account than the operator — same-account transfers net to zero and fail settlement. See [`docs/X402_ADAPTER.md`](docs/X402_ADAPTER.md).

```bash
npm run e2e:x402:testnet
```

### Live loop on testnet

`npm run demo:testnet` submits real transactions: it writes the audit trail to an HCS topic, settles 1000 tinybar over x402, and verifies the receipts through the mirror node. It needs a funded testnet operator, a separate provider account in `HEDRON_X402_PAY_TO`, and `RUN_HEDERA_INTEGRATION=true`. There is no mock fallback: without credentials it exits non-zero. Output goes to `evidence/testnet/<run>/`. See [`docs/QUICKSTART.md`](docs/QUICKSTART.md).

```bash
npm run demo:testnet
npm run verify:receipt -- evidence/testnet/<run>/receipt-allow.json --submit-key <topic submit key>
```

## Repository layout

```
.
├── .env.example               # Canonical environment template (placeholders only)
├── README.md
├── SECURITY.md
├── CONTRIBUTING.md
├── CHANGELOG.md
├── RELEASE_CHECKLIST.md
├── contracts/                 # Solidity, experimental, unaudited
├── deployments/testnet/       # Public testnet contract ids only
├── demo/
│   ├── local.ts               # canonical mocked end-to-end flow
│   └── testnet.ts             # live loop: HCS topic + x402 + mirror verification
├── docs/
│   ├── INDEX.md · ARCHITECTURE.md · ROUTER_BROKER.md
│   ├── HCS_RECEIPTS.md · POLICY_ENGINE.md · SECURITY_MODEL.md
│   ├── QUICKSTART.md · ROADMAP.md
│   ├── DAYDREAMS_ADAPTER.md · X402_ADAPTER.md · HEDERA_AGENT_KIT_PLUGIN.md
│   └── DEPENDENCY_HARDENING.md
├── scripts/                   # x402 probe, verify-receipt, integration runner
├── tests/unit/                # vitest; network stubbed at the HTTP boundary
└── src/
    ├── router/                # discovery, capability index, quote dispatch
    ├── broker/                # intent → quote → policy → settle → execute → receipt
    ├── registry/              # AgentIdentity / AgentCard / capability registry
    ├── policy/                # rules, context, decision, auditable events
    ├── settlement/            # hedera/, x402/, evm/
    ├── receipts/              # Receipt + VerifiableReceipt + verifier
    ├── hcs/                   # topic management, signed event envelopes
    ├── adapters/              # daydreams/, hedera-agent-kit/, mcp/
    ├── types/                 # shared, type-only public surface
    ├── errors/                # typed errors
    └── utils/
```

## Security warnings

- **Never commit `.env`.** Only `.env.example` (placeholders) is tracked.
- **Receipts > logs.** A flow without a `RECEIPT_ISSUED` event on HCS did not succeed, regardless of what the app says.
- **Default deny.** The policy engine denies unless an explicit rule allows. High-value actions require approval.
- **Replay protection is mandatory** for any payment integration. See [`docs/SECURITY_MODEL.md`](docs/SECURITY_MODEL.md) for the threat model.
- **Smart contracts are unaudited.** They are reference implementations of the supply-chain example agent, not production money paths.

## Adapters and integrations

Hedron is built so other agent runtimes plug in without forking:

| Adapter | Status | Doc |
| --- | --- | --- |
| Daydreams runtime | interface defined, skeleton | [`docs/DAYDREAMS_ADAPTER.md`](docs/DAYDREAMS_ADAPTER.md) |
| Hedera Agent Kit v4 plugin | six `BaseTool`s + policy bridge; offline example | [`docs/HEDERA_AGENT_KIT_PLUGIN.md`](docs/HEDERA_AGENT_KIT_PLUGIN.md) |
| MCP server | planned (v0.3) | — |
| x402 (Hedera exact, HBAR) | settles through Broker + HCS on testnet (one recorded run, see Status); HTS not run live | [`docs/X402_ADAPTER.md`](docs/X402_ADAPTER.md) |
| Hedera HBAR / HTS native | type surface only | [`docs/ROUTER_BROKER.md`](docs/ROUTER_BROKER.md) |

## Roadmap

See [`docs/ROADMAP.md`](docs/ROADMAP.md) for versioned milestones (v0.2.0-alpha → v0.5+).

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). Small reviewable PRs preferred. Adapter contributions must include a manifest, an interface conformance test, and a mock-mode end-to-end test.

## License

ISC — see [`LICENSE`](LICENSE).

---

Built by **[Glorian Labs](https://github.com/Glorian-Labs)** — agentic intelligence for the next economy.

**Hedron** — verifiable commerce for autonomous agents on Hedera.
