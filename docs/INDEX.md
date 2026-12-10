# Hedron Documentation Index

Hedron is a Hedera-native agentic commerce SDK and Router/Broker runtime. These docs describe the runtime contracts, schemas, and integration surfaces. README has the project overview.

## Start here

- [`QUICKSTART.md`](QUICKSTART.md) — get the mocked demo running in two minutes
- [`ARCHITECTURE.md`](ARCHITECTURE.md) — components, data flow, lifecycle
- [`ROUTER_BROKER.md`](ROUTER_BROKER.md) — the canonical commerce loop
- [`SECURITY_MODEL.md`](SECURITY_MODEL.md) — threats, invariants, default-deny posture

## Operating Hedron

- [`RUNBOOK.md`](RUNBOOK.md) — provision an operator and audit topic, run the loop, verify a receipt, read a manifest, recover from failures, rotate a key
- [`policies/privacy.md`](policies/privacy.md) — what Hedron writes on-ledger and stores off it
- [`policies/acceptable-use.md`](policies/acceptable-use.md) — permitted use, operator obligations, what the code enforces today
- [`policies/incident-response.md`](policies/incident-response.md) — severities and first moves, including operator-key compromise
- [`policies/key-handling.md`](policies/key-handling.md) — secrets inventory, storage, rotation

## Schemas and proofs

- [`HCS_RECEIPTS.md`](HCS_RECEIPTS.md) — HCS event taxonomy + verifiable receipt schema
- [`POLICY_ENGINE.md`](POLICY_ENGINE.md) — rules, context, auditable decisions

## Adapters

- [`DAYDREAMS_ADAPTER.md`](DAYDREAMS_ADAPTER.md)
- [`HEDERA_AGENT_KIT_PLUGIN.md`](HEDERA_AGENT_KIT_PLUGIN.md)
- [`X402_ADAPTER.md`](X402_ADAPTER.md)

## Planning

- [`ROADMAP.md`](ROADMAP.md) — versioned milestones
- [`DEPENDENCY_HARDENING.md`](DEPENDENCY_HARDENING.md) — current dependency picture + reduction plan
