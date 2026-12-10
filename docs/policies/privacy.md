# Privacy Policy — data Hedron writes and stores

This describes what the Hedron **software** records, where it records it, and
what cannot be undone. It is a technical data-handling statement for operators
and integrators, not a consumer privacy notice.

> **Legal entity, controller identity, jurisdiction, contact address, and any
> statutory rights statement (GDPR/CCPA) are placeholders for Glorian Labs to
> fill.** This document does not assert them.

Status: **testnet only**. Hedron has not processed production data.

- **Today** — the control exists in the code at this commit.
- **Planned** — not implemented; the dependency is named.

---

## 1. The irreversible part, first

Hedron's audit trail is Hedera Consensus Service. **Anything written to an HCS
topic is public, immutable, and permanent.** There is no delete, no edit, and
no access control on reading. The audit topics Hedron creates have a submit key
but no admin key (`src/hcs/hiero.ts:41-44`), so they cannot even be deleted by
their creator.

Treat every HCS write as publication. Right-to-erasure cannot apply to it. The
only workable posture is to never put personal data on the topic in the first
place, which is why §3 exists.

---

## 2. What goes on-ledger

Each flow writes an ordered set of events to the audit topic. The envelope
(`HcsAuditEvent`, `docs/HCS_RECEIPTS.md`) carries:

- `correlationId`, `flowId`, and optional `agentId`, `capabilityId`, `quoteId`,
  `paymentId` — identifiers generated per flow
- `timestamp` (ISO-8601 UTC)
- `prevEventHash` — the per-flow chain link
- `signature` — a sha256 digest of the operator id plus the envelope
- `payload` — event-specific

Payloads contain, by event type: the intent and its action descriptor,
candidate agent ids, quotes and their pricing, the quote-verification outcome,
the policy decision and its reason string, the payment requirement, the
settlement id and hash, the execution result **hash**, and the receipt.

The receipt itself (`VerifiableReceipt`) carries the topic id, sequence range,
four content hashes, the rail, the asset, the amount, the recipient account,
the **payer account**, the status, and a failure reason when it failed. The
payer account is new: it is what lets a verifier check that the named transfer
was funded by the account the receipt claims, and it means the payer is
disclosed in the receipt file as well as on the ledger.

Beyond the topic, every HCS message also publishes, through Hedera itself:

- the **payer account** of each message — visible on the mirror node and
  reported by the verifier as the topic's submitters (`src/receipts/mirror.ts`)
- consensus timestamps
- the settlement transaction: payer account, recipient account, amount, and
  result

So the operator account id, the provider account id, amounts, and timing are
public for every flow. That is the point of a verifiable receipt; it is also
a disclosure. Account ids are pseudonymous, not anonymous: anyone who can tie
an account to a person can read that account's whole commerce history.

---

## 3. What must never go on-ledger

Forbidden in any payload, per `docs/HCS_RECEIPTS.md` § Forbidden payload
content and invariant I-6 in `docs/SECURITY_MODEL.md`:

- private keys, mnemonics, operator credentials
- raw prompts or private agent memory
- confidential business context
- personal data of any kind
- secrets in error messages

If a flow needs to reference private content, the payload carries
`contentHash: sha256(content)`, `contentHashAlgorithm: 'sha-256'`, and
`contentLocation: 'off-chain'`. The execution result is already handled this
way: the receipt anchors `resultHash`, not the result.

A bare `sha256` of a low-entropy value is reversible by brute force. Hash with
a salt the operator keeps off-ledger when the input is enumerable (an email
address, a phone number, an account id from a small set).

**Today, this is a contract on the caller, not an enforced control.** The
emitter does not inspect payloads: there is no banned-key-name check, no
payload size budget, and no PII scan anywhere in `src/hcs/`. The guard
described in `docs/SECURITY_MODEL.md` § Sensitive-data leakage on HCS — "the
HCS emit wrapper rejects events whose payload size exceeds a budget or whose
JSON contains banned key names" — is **planned**; it does not exist in
`src/hcs/index.ts` at this commit. Until it lands, an integrator who passes
personal data into an action descriptor will publish it permanently, and
nothing will stop them.

Integrators should assume payload contents are reviewed by a human before a
new capability goes live.

---

## 4. What stays off-ledger

| Data | Where it lives | Lifetime |
|---|---|---|
| Operator private key | `.env`, operator's own secret store | until rotated |
| Facilitator API key | `.env` | until rotated |
| Agent cards and capabilities | process memory (`src/registry`) | process lifetime |
| Flow idempotency state, keyed on the signed quote | process memory (module-level `flows` map, `src/broker/index.ts`) | process lifetime |
| Settlement idempotency cache | process memory (`src/settlement/index.ts`, `idempotencyCache`) | process lifetime |
| Execution results (full, not hashed) | returned to the caller; Hedron does not persist them | caller's choice |
| Run evidence (`receipt-*.json`, `manifest.json`) | `evidence/testnet/<run>/` on the operator's disk | until deleted |

Hedron has **no database**. There are no `writeFileSync`/`readFileSync` calls
anywhere in `src/` — the only writer is `demo/testnet.ts`, which writes run
evidence. Everything else is in-memory and dies with the process. A durable
store is **planned**; when it arrives, this table and the retention section
below need rewriting, because the first persistent copy of flow data will be
the first thing a retention policy can actually govern.

Hedron performs **no telemetry and no analytics**. There are no `console.*`
calls in `src/` and no outbound network calls other than: the Hedera network,
the configured mirror node, and the configured x402 facilitator. Those three
third parties see what §2 describes.

---

## 5. Third parties

| Party | What it sees | Chosen by |
|---|---|---|
| Hedera network | every message, every transaction | the protocol |
| Mirror node (default `testnet.mirrornode.hedera.com`) | your read queries: topic ids, sequence ranges, transaction ids | operator, `HEDERA_MIRROR_NODE_URL` |
| x402 facilitator (default `api.testnet.blocky402.com`) | the signed payment payload, payer, recipient, amount | operator, `HEDRON_X402_FACILITATOR_URL` |
| Provider agents | the action descriptor you send them | the caller's intent |

The mirror node also learns which receipts you are interested in, since
verification reads are unauthenticated GETs. Verifying a settled receipt reads
the **whole** audit topic, not just the receipt's range: the check that one
settlement transaction is cited by only one flow has to see every
`PAYMENT_VERIFIED` event on the topic. An operator who cares can run their own
mirror node and set `HEDERA_MIRROR_NODE_URL`.

Receipts carry `verification.mirrorHints`, but a verifier must choose its own
mirror rather than trust the receipt's — that is why `mirrorNodeUrl` is a
required option on `verifyReceiptOnMirror` and is never read from the receipt.

---

## 6. Retention and deletion

- **On-ledger: permanent.** No deletion. No exceptions. See §1.
- **Off-ledger: operator-controlled.** Delete `evidence/` directories when a
  run is no longer needed; nothing in Hedron depends on them. In-memory state
  needs no retention policy because it does not survive the process.
- `HEDRON_IDEMPOTENCY_TTL_SECONDS` (default 900) bounds the replay-protection
  window, not data retention.

A documented retention schedule for a persistent Broker store is **planned**
and blocked on that store existing.

---

## 7. Requests about personal data

If personal data reached an HCS topic, say so plainly: it cannot be removed.
The honest response is disclosure of what was written, where, and when, plus
rotation of anything that was a secret. Follow
`docs/policies/incident-response.md`, which classifies this as a P1.

Off-ledger copies (`evidence/`, operator logs, caller-side result storage) can
be deleted on request. Hedron holds no other copy.

---

## 8. Changes

Material changes to what Hedron writes on-ledger are breaking changes to the
receipt schema and bump `schemaVersion`, currently `'1'`. This document is
versioned with the repository; check it against the code at the commit you are
running, which is what a reviewer will do.
