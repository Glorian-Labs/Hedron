# Acceptable Use Policy

What Hedron may be used for, what it must not be used for, and which of those
limits the software actually enforces today.

> **Legal entity, governing law, termination rights, and any contractual
> remedy are placeholders for Glorian Labs to fill.** This document describes
> technical limits and operator obligations; it is not a licence or a contract.

Hedron is licensed software you run yourself. There is no Hedron-operated
service, so there is nothing for us to suspend. Enforcement is the operator's,
and the honest framing is: these are the rules an operator should enforce, plus
a list of which ones the code helps with.

- **Today** — enforced or structurally prevented by the code at this commit.
- **Planned** — not implemented; the dependency is named.

---

## 1. Network scope

**Testnet only.** v0.2.0-alpha is for Hedera testnet. `demo:testnet` refuses
any other network (`validateForNetwork(cfg, 'testnet')`). Mainnet config paths
exist (`HEDERA_NETWORK=mainnet`, `validateForNetwork` enforces that mainnet
requires real credentials and rejects `DEMO_MODE=mock`) but no part of Hedron
has been exercised on mainnet.

Do not describe a testnet run as production. Before placing real value behind
the Broker, read §5 and satisfy yourself about the **planned** rows: durable
idempotency across a restart, HCS payload screening, a separate audit-submitter
key, rate limiting, and a signed HTTP boundary. None of those exist yet.

The Solidity in `contracts/` is unaudited reference material for example
agents. It is not in the commerce trust path and receipts do not depend on it.
Do not deploy it with value at stake.

---

## 2. What Hedron is for

- Autonomous agents discovering, pricing, paying for, and consuming
  machine-callable capabilities on Hedera.
- Producing receipts a third party can verify without credentials.
- Operators enforcing spend policy on agents acting on their behalf.

---

## 3. Prohibited uses

**Payments and value.** Do not use Hedron to move the proceeds of crime, evade
sanctions, launder funds, or structure payments to defeat the audit trail it
produces. Do not use it where a payment service or money-transmission licence
is required and the operator does not hold one.

**The audit trail.** Do not fabricate, backdate, or selectively publish
receipts. Three of these are now refused by the verifier rather than left to
operator honesty:

- citing one settlement transaction in more than one receipt — the verifier
  counts the flows on the topic that cite a `settlementId` and fails when there
  is more than one (**today**)
- publishing a receipt whose declared sequence range is wider than its flow —
  the chain check requires every event in the range to belong to the receipt's
  flow (**today**)
- verifying a receipt without pinning the topic submit key — `--submit-key` is
  required and the run aborts without it (**today**)

Still an operator obligation, because no code can enforce it:

- publishing receipts without also publishing the topic id and operator public
  key a third party needs to run the pinned command. A receipt nobody can pin
  is not evidence. Each run's manifest carries the exact `verifyCommand`;
  publish it.
- presenting a single verified receipt as proof of a broader claim than it
  makes. A receipt proves one flow.

**Self-approval.** Do not route approval back through the model that requested
the spend. Approval is a Broker gate (`RunFlowInput.approver`), and no tool
surface may let an agent approve its own payment. The structural control holds
**today** — policy runs inside the Broker, not at adapter edges (invariant
I-7), and `src/adapters/` has no path to `provider.execute` that skips it — but
nothing prevents an operator from wiring `approver` to an LLM. Don't.

**Capabilities.** Do not register a capability that is illegal to sell, that
delivers malware, that performs unauthorised access or scanning, that
generates CSAM or other illegal content, or that is fraudulent about what it
delivers. Do not use Hedron to pay for or deliver mass surveillance,
non-consensual tracking, or biometric identification of private individuals.

**Data.** Do not pass personal data, secrets, prompts, or confidential context
into anything that reaches an HCS payload. See `docs/policies/privacy.md` §3 —
HCS writes are permanent and public, and the payload guard is **planned**, not
implemented.

**Infrastructure.** Do not use someone else's facilitator, mirror node, or
provider agent in a way that abuses it: no flooding, no deliberate replay
against another operator's idempotency state, no exhausting a shared fee
payer. The default testnet facilitator is open access; treat that as a
courtesy, not an entitlement.

**Keys.** Do not share an operator key between environments, people, or
tenants. See `docs/policies/key-handling.md`.

---

## 4. Operator obligations

1. **Hold your own policy.** Hedron's engine is default-deny
   (`policy.denyByDefault`, `HEDRON_POLICY_DEFAULT=deny`) and composes rules:
   `allowedRails`, `allowedCapabilities`, `allowedAgents`, `denylist`,
   `maxPricePerCall`, `maxDailySpend`, `approvalThreshold`, `humanInTheLoop`.
   Configure them to your actual risk tolerance. A composed rule set ending in
   `policy.allow(...)` — as `demo/testnet.ts` does — is a demo posture, not an
   operating one.
2. **Understand what makes a price cap binding.** `maxPricePerCall` and
   `maxDailySpend` read the *quote's* price. That cap now carries through to
   the rail: the Broker compares the adapter's payment requirement against the
   verified quote on rail, amount, recipient, `actionHash`, `correlationId`,
   `quoteHash` and asset, and terminates the flow with a `failed` receipt if
   any of them diverge. An adapter can add rail metadata and nothing that
   changes what is paid, to whom, or for which quote.
3. **Fund deliberately.** The operator account is the payer. Keep its balance
   proportionate to the spend you are willing to lose. Idempotency is keyed on
   the signed quote and shared across Brokers in the process, but it lives in
   memory: a restart forgets it, and a quote still inside its validity window
   becomes payable again.
4. **Publish verification inputs** with any receipt you present as evidence:
   topic id, operator public key, and the exact `verify:receipt` command
   including `--submit-key`.
5. **State limitations when quoting a run.** Every manifest carries a
   `limitations` array written by the run itself. Quote it with the result.
6. **Do not weaken the verifier.** Changing `verifyReceipt` to make a test or
   a demo pass is prohibited; the invariants in
   `docs/SECURITY_MODEL.md` exist because receipts are the product.

---

## 5. What the code enforces today

Useful to separate, because a reviewer will diff this list against `src/`.

| Control | Status |
|---|---|
| Default-deny policy, evaluated before `PAYMENT_REQUIRED` | today |
| Quote gate is mandatory — `BrokerDeps.quoteVerifier` is required | today |
| Policy runs in the Broker; adapters cannot bypass it | today |
| Broker holds no payer key; signing is a callback | today |
| No automatic retry of `/settle`; a failed attempt stays cached | today |
| Concurrent identical flows collapse to one settlement | today |
| Denied flow signs nothing and calls no rail | today |
| Audit topic requires a submit key; verifier rejects an open topic | today |
| Verification requires the expected submit key; `--submit-key` is mandatory | today |
| Settlement terms bound to the verified quote; a divergent requirement is refused | today |
| Idempotency keyed on the signed quote, shared across Brokers in one process | today |
| A new `correlationId` does not buy a second settlement on one quote | today |
| Exactly one credit to the recipient, for the receipt's exact amount | today |
| Payer account on the receipt checked against the transfer | today |
| Settlement consensus time checked against the quote-to-receipt window | today |
| One settlement transaction may be cited by one flow only | today |
| A widened sequence range that swallows another flow fails the chain check | today |
| Non-integer mirror amounts return a failed check, not an exception | today |
| Receipt tamper-evidence via `receiptHash` in `RECEIPT_ISSUED` | today |
| `RUN_HEDERA_INTEGRATION` opt-in before any real transaction | today |
| Testnet assertion in the live demo | today |
| HCS payload content screening (banned keys, size budget) | planned — `src/hcs/index.ts` has no payload inspection |
| Durable idempotency surviving a Broker restart | planned — the `flows` map in `src/broker/index.ts` is in memory |
| Separate audit-submitter and payer keys | planned — `src/hcs/hiero.ts` derives both from `HEDERA_OPERATOR_KEY` |
| Per-tenant isolation or rate limiting | planned — no multi-tenant surface exists |
| Signed inbound HTTP requests to the Broker (invariant I-8) | planned — there is no HTTP server in `src/`; `HEDRON_ROUTER_HTTP_PORT` and `HEDRON_BROKER_HTTP_PORT` are config keys nothing binds |

That last row matters: `docs/SECURITY_MODEL.md` invariant I-8 describes request
signing on a broker HTTP boundary. No such boundary exists at this commit.
Hedron is a library you call in-process. Treat I-8 as a requirement on the
service that will wrap it.

---

## 6. Reporting abuse or a vulnerability

Vulnerabilities: `SECURITY.md` — **security@glorianlabs.dev**, no public issue,
triage target 72 hours.

Abuse of a Hedron deployment is the operator's to handle; Glorian Labs runs no
Hedron service and can only act on the software. Issues that only manifest with
a leaked operator key are out of scope for the software (`SECURITY.md` §Scope)
and belong in `docs/policies/incident-response.md`.
