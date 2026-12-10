# Hedron

> **Hedron is a Hedera-native agentic commerce SDK and Router/Broker runtime.** Agents discover a capability, accept a quote, pass policy, pay, execute, and receive a receipt anchored on Hedera Consensus Service.

[![CI](https://github.com/Glorian-Labs/Hedron/actions/workflows/ci.yml/badge.svg)](https://github.com/Glorian-Labs/Hedron/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Hedera](https://img.shields.io/badge/Hedera-testnet--first-2acac0.svg)](https://hedera.com)
[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](https://opensource.org/licenses/ISC)

Testnet. Public APIs may change until `v0.2.0` is tagged.

## The loop

`discover → quote → policy → pay → execute → receipt`

1. **Router/Broker runtime.** `Broker.runFlow` runs the loop and writes one HCS event per step.
2. **TypeScript SDK.** Daydreams, a Hedera Agent Kit v4 plugin, and your own agent call the same surface.

A flow is complete when `RECEIPT_ISSUED` is on the audit topic. The receipt anchors the result hash, the payment, the policy decision, and the HCS sequence range.

## Verify a receipt

This command re-checks the recorded testnet receipt against the public mirror node. It needs no operator key.

```bash
npm install
npm run verify:receipt -- evidence/testnet/run_20261210T112847Z/receipt-allow.json --submit-key 02b8ae00480fe5ed3323554cf55fde91f8b5e9a0f61fc7f160029b0c9b6e9e403c
```

Topic `0.0.11818532`, messages 28–38. Payment `0.0.7162784@1796902112.923462867` credits 1000 tinybar. The submit key is the topic's public key. The check covers the event chain, the anchored receipt hash, that key, and the settlement's result, amount, recipient, payer, and time. The run is recorded in [`evidence/testnet/run_20261210T112847Z/manifest.json`](evidence/testnet/run_20261210T112847Z/manifest.json).

## Run it

Node 20+ and npm 10+.

```bash
git clone https://github.com/Glorian-Labs/Hedron.git
cd Hedron
npm install
cp .env.example .env
npm run demo:local
```

`demo:local` runs the full loop against in-memory mocks and verifies the receipt. Placeholders in `.env` are enough.

`demo:testnet` writes a real HCS topic, settles 1000 tinybar over x402, and verifies both receipts. It needs a funded testnet operator, a different account in `HEDRON_X402_PAY_TO`, and `RUN_HEDERA_INTEGRATION=true`. Without those it exits non-zero. Output goes to `evidence/testnet/<run>/`. See [`docs/QUICKSTART.md`](docs/QUICKSTART.md).

```bash
npm run demo:testnet
npm run verify:receipt -- evidence/testnet/<run>/receipt-allow.json --submit-key <topic submit key>
```

`npm run e2e:x402:testnet` checks the x402 facilitator. With operator credentials it also settles 100 tinybar. `HEDRON_E2E_PAY_TO` must be a different account from the operator. See [`docs/X402_ADAPTER.md`](docs/X402_ADAPTER.md).

## Integrate

| Surface | What it does | Doc |
| --- | --- | --- |
| Daydreams | adapter interface for the loop | [`docs/DAYDREAMS_ADAPTER.md`](docs/DAYDREAMS_ADAPTER.md) |
| Hedera Agent Kit v4 | six tools and a policy bridge; `npm run example:hak` | [`docs/HEDERA_AGENT_KIT_PLUGIN.md`](docs/HEDERA_AGENT_KIT_PLUGIN.md) |
| x402 on Hedera | exact HBAR settlement through the Broker onto HCS | [`docs/X402_ADAPTER.md`](docs/X402_ADAPTER.md) |
| Your own agent | call `Broker.runFlow` | [`docs/ROUTER_BROKER.md`](docs/ROUTER_BROKER.md) |

## Guarantees

The Broker pays the verified quote. Verification requires the topic submit key and a settlement that matches the receipt: one credit, the payer, the time window, and a single citing flow. Policy is default deny. Replay protection for a signed quote lasts for the life of the process. Quotes use the `hedron-mock-quote-sig-v1` scheme. The recorded rail is HBAR on testnet. The Solidity contracts are unaudited reference code.

Details: [`docs/SECURITY_MODEL.md`](docs/SECURITY_MODEL.md) and [`docs/HCS_RECEIPTS.md`](docs/HCS_RECEIPTS.md). Milestones: [`docs/ROADMAP.md`](docs/ROADMAP.md).

## Architecture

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

Component breakdown: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Why Hedera

- **HCS** is the ordered audit trail. Commerce events live on a topic, and the receipt points at the sequence range.
- **HBAR and HTS** settle fast enough that the receipt can name the transaction that moved the funds.
- **x402 on Hedera** pays an HTTP-native agent call with an exact HBAR transfer.
- **Hedera Agent Kit v4** policies and hooks wrap the same commerce actions, so a Kit agent inherits the spend cap.

## Repository layout

```
.
├── .env.example               # environment template, placeholders only
├── README.md
├── SECURITY.md
├── CONTRIBUTING.md
├── CHANGELOG.md
├── contracts/                 # Solidity reference code, unaudited
├── demo/
│   ├── local.ts               # mocked end-to-end flow
│   └── testnet.ts             # live loop: HCS topic + x402 + mirror verification
├── docs/
│   ├── ARCHITECTURE.md · ROUTER_BROKER.md · HCS_RECEIPTS.md
│   ├── QUICKSTART.md · SECURITY_MODEL.md · ROADMAP.md
│   └── X402_ADAPTER.md · HEDERA_AGENT_KIT_PLUGIN.md · DAYDREAMS_ADAPTER.md
├── evidence/testnet/          # recorded runs and their receipts
├── scripts/                   # verify-receipt, x402 probe, integration runner
├── tests/unit/
└── src/
    ├── router/ · broker/ · policy/ · settlement/ · receipts/ · hcs/
    └── adapters/              # daydreams, hedera-agent-kit
```

## Security

- **Never commit `.env`.** Only `.env.example` is tracked.
- **The receipt is the success signal.** A flow without `RECEIPT_ISSUED` on the audit topic did not succeed.
- **Default deny.** The policy engine denies unless an explicit rule allows.
- **The topic submit key is part of verification.** Pass the public key from the run manifest.
- **Smart contracts are unaudited.** They are reference code, separate from the HBAR path above.

## Origins

Hedron is built by [Glorian Labs](https://github.com/Glorian-Labs). An earlier version placed 3rd in the AI & DePIN track at the Hedera Africa Hackathon.

- <https://dorahacks.io/hackathon/hederahackafrica/winner>
- <https://www.hashgraph.swiss/news-all/2025-hedera-africa-hackathon-announces-winners-officially-becomes-the-largest-web3-hackathon-globally>

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). Adapter contributions include a manifest, an interface test, and a mock-mode end-to-end test.

## License

ISC — see [`LICENSE`](LICENSE).
