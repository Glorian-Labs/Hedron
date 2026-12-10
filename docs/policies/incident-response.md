# Incident Response Policy

What counts as an incident for a Hedron operator, who does what, and the first
moves for each class. Written to be followed under pressure.

> **Legal entity, on-call rota, named roles, escalation phone numbers,
> regulatory-notification obligations, and statutory deadlines are placeholders
> for Glorian Labs to fill.** This document covers the technical response.

Security reports from outside come to **security@glorianlabs.dev**
(`SECURITY.md`): no public issue, triage target 72 hours, escalation by
re-sending with `[URGENT]`.

- **Today** — the capability exists in the code at this commit.
- **Planned** — not implemented; the dependency is named.

---

## 1. Severity

| Level | Definition | Examples |
|---|---|---|
| **P0** | The operator key is or may be compromised, or value moved that policy should have stopped | key leaked; a settlement with no matching flow; a payment above the configured cap |
| **P1** | The audit trail is wrong, unverifiable, or carries data it must not | a published receipt fails verification; personal data or a secret written to a topic; two receipts citing one transaction |
| **P2** | The loop is unavailable or degraded, with no value or evidence loss | facilitator down; mirror node lagging past `indexWaitMs`; flows failing before payment |
| **P3** | Defect with a workaround and no value or evidence at risk | a doc contradicts the code; a flow fails on a transient mirror read |

Severity is set on first evidence and only ever revised upward during
response. An unexplained overspend starts at **P0**, not P2. The Broker now
refuses a payment requirement that diverges from the verified quote and keys
idempotency on the signed quote, so an overspend that happened anyway means
either a key incident or a control that did not behave as documented — both P0.

---

## 2. First five minutes, any severity

1. **Stop new flows.** Hedron is a library: stop the process that calls
   `Broker.runFlow`. There is no kill switch inside the SDK and no admin
   endpoint — a circuit breaker is **planned** and depends on a Broker service
   that does not exist yet.
2. **Do not retry anything.** Never re-run a failed `/settle`. A failed payment
   attempt stays cached in the Broker (`state.paymentAttempted`) precisely so a
   retry re-throws instead of paying again. Clearing that state can double-pay.
3. **Capture before you change.** Record: operator account id, audit topic id,
   the affected `correlationId`/`flowId`/`quoteId`, any `settlementId`, and the
   commit the process was running. Save the mirror range URL for the flow.
4. **Snapshot the evidence off the box.** Copy the relevant
   `evidence/testnet/<run>/` directory. The audit topic is immutable and cannot
   be lost, but in-memory flow state dies the moment you restart.
5. **Never paste a key.** Not into a ticket, a chat, a log, or a
   reproduction. Refer to it as `HEDERA_OPERATOR_KEY`. If a key is already in a
   channel, that channel is now part of the incident.

---

## 3. P0 — operator key compromised

The operator key is the trust root: it writes the audit topic, signs payments,
and issues receipts. A holder of that key can mint receipts that verify.

1. **Drain exposure.** Move funds out of the operator account to an account
   whose key is unaffected. Hedron cannot do this; use a wallet or the SDK
   directly.
2. **Rotate.** Follow `docs/RUNBOOK.md` §10. Rotation means a **new audit
   topic**: the existing topic has no admin key, so it cannot be re-keyed, and
   the new key cannot write to it.
3. **Mark the boundary.** Record the last sequence number written under the old
   key and the consensus timestamp. Everything at or before it is in the
   disputed window.
4. **Publish the cutover** — old topic id, old public key, last sequence, new
   topic id, new public key. Without it, nobody can pin `--submit-key`
   correctly for receipts on either side.
5. **Re-state what old receipts prove.** They still *verify* — the events and
   the submit key are on an immutable topic — but they no longer *prove*
   authorship, because the key that signed them was not exclusively yours.
   Receipts whose settlement transaction predates the compromise window are
   still corroborated by the ledger: the transfer, its payer, its amount, and
   its consensus timestamp are independent of the key. Lead with that
   distinction rather than a blanket "all receipts are void".
6. **Re-anchor anything that matters.** For receipts you need to keep relying
   on, publish a new attestation on the new topic referencing the old receipt
   id and hash. There is no re-anchoring helper in `src/` — **planned**, and it
   depends on the rotation/keyset work described in `docs/SECURITY_MODEL.md`
   § Operator-key compromise.
7. **Find the leak path** before resuming: `.env` permissions, shell history,
   CI logs, a backup, a screenshot, a pasted snippet. Run
   `npm run secrets:scan` (gitleaks) over the repo and over any artefact you
   published. Note that `gitleaks` is not installed by default on a dev box —
   CI installs it per run — so install it before relying on that command.

Do not resume flows until the new key is in place and a `verify:receipt` run
against a freshly issued receipt passes with the new key pinned.

---

## 4. P0 — unexpected value movement

A settlement that policy should have stopped, an amount above the cap, or a
transfer with no matching flow.

1. Stop the process. Do not restart it — a restart clears in-memory idempotency
   and makes a repeat payment possible.
2. Pull the transaction from the mirror node: payer, recipient, amount,
   consensus timestamp, result.
3. Read the flow's full range on the audit topic. Compare, in this order:
   the quote's `paymentRequirement` (amount, asset, recipient), the
   `POLICY_EVALUATED` decision, the `PAYMENT_REQUIRED` requirement, the
   `PAYMENT_VERIFIED` settlement, and the receipt. The Broker refuses a
   requirement that diverges from the verified quote on rail, amount,
   recipient, `actionHash`, `correlationId`, `quoteHash` or asset, so a
   divergence that reached the rail is a control failure, not a known gap.
4. Check for a repeat settlement on one quote. Idempotency is keyed on
   `quoteId` + `paymentRequirement.quoteHash`, not on `correlationId`, and the
   map is shared across Brokers in a process — so the same quote settled twice
   means the process restarted inside the quote's validity window. That is the
   remaining gap: idempotency is in memory, and a durable store is **planned**.
5. Identify the payment adapter in use and whether it was yours. The adapter
   may add rail metadata only; anything that changes what is paid, to whom, or
   for which quote terminates the flow with a `failed` receipt.
6. If the transfer has no corresponding `PAYMENT_VERIFIED` event on your topic,
   treat it as a P0 key incident (§3), not an adapter bug.

---

## 5. P1 — audit trail integrity

**A published receipt fails verification.** Re-run with the topic pinned:
`npm run verify:receipt -- <file> --submit-key <hex>`. Then isolate:

- `✗ signature` only → the file was edited; the receipt on the topic is intact.
  Re-issue the file from the topic.
- `✗ anchoring` → the receipt does not match `receiptHash` in
  `RECEIPT_ISSUED`. The published artefact is not the issued receipt. P1.
- `✗ chainIntegrity` → the range is wrong or an event is missing. Check whether
  the range cuts a chunked event (`incomplete_chunks`) before concluding
  tampering. `event count mismatch: the range contains events from another
  flow` means the declared range was widened past the receipt's own flow —
  `hcsSequenceEnd` is outside the anchor hash, so the file can say anything,
  but the chain check refuses it.
- `✗ topicSubmitKey` → the receipt names a topic whose submit key is not the
  one you pinned. Treat as forgery, not error. P1 escalating to P0 if your key
  could have produced it.
- `✗ settlement` with a credit mismatch → the receipt disagrees with the
  ledger. The ledger is right.
- `✗ settlement … is cited by N flows` → two flows on the topic claim one
  transfer. See the double-claim entry below. P1.
- `✗ settlement consensus time is outside the quote-to-receipt window` → the
  receipt names a transfer that predates its quote or postdates its issuance
  (±120s skew). The receipt does not describe that transfer.
- `✗ settlement payer … debited N` → the transfer was not funded by the
  receipt's `payerAccount`.
- `range_incomplete` → mirror lag. Retry before escalating; this is usually P2.

**Personal data or a secret reached a topic.** It is permanent — no delete, no
edit. Do not attempt mitigation theatre.

1. Record the topic id, exact sequence numbers, and what was written.
2. If it was a credential, rotate it immediately and treat as P0.
3. If it was personal data, follow `docs/policies/privacy.md` §7: disclose what
   was written, where, and when. Erasure is not available.
4. Fix the caller that passed it, and stop that capability until fixed. The
   payload guard that would have blocked it is **planned**
   (`docs/policies/privacy.md` §3).

**Two receipts citing one transaction.** Both now **fail** verification:
`settlement <id> is cited by N flows`. The verifier reads the whole topic and
counts the distinct flows whose `PAYMENT_VERIFIED` events name that
`settlementId`. Treat the failure as the alarm it is — withdraw both receipts,
identify which flow actually paid using the consensus timestamp against each
quote's validity window, and re-issue only that one. Two citing flows on your
own topic means your own process paid once and claimed twice; find out how.

Note the scope: this check works because both claims sit on the same audit
topic. A single receipt in isolation still cannot be checked against claims on
*other* topics; that needs a `transactionId → receiptId` index the verifier
does not have (§8).

---

## 6. P2 — availability

| Symptom | Check | Action |
|---|---|---|
| Flows fail at the rail | facilitator `GET /supported` | confirm it advertises `hedera:testnet`, not `hedera:MAINNET`; the mainnet host answers 200 too |
| `range_incomplete` on every verification | mirror node directly | wait, raise `indexWaitMs`, or point `HEDERA_MIRROR_NODE_URL` at another mirror |
| Topic writes fail | operator balance; topic id | fund the account; confirm `HEDRON_HCS_AUDIT_TOPIC_ID` matches a topic your key can write to |
| Flows fail before payment | `POLICY_EVALUATED` reasons on the topic | a policy change, not an outage |

A flow that fails before `PAYMENT_REQUIRED` cost nothing and still produced a
verifiable failed receipt. That is working as designed, not an incident.

---

## 7. After any P0 or P1

1. Write it up: timeline in UTC, the ids involved, root cause, what the code
   did and did not prevent, and the fix.
2. Add a failing test that reproduces it before the fix lands, and keep it
   after. `tests/unit/receipt-binding.test.ts` is the model: each case drives
   one attack — a divergent requirement, a fresh correlation id on a paid
   quote, a second Broker, two flows on one transfer, a transfer predating the
   quote, verification without the submit key, a widened range, a non-integer
   amount, two credits to the recipient — and asserts the refusal.
3. Append a one-line lesson to `AGENTS.md` § Learned if it is the kind of thing
   that would otherwise be relearned.
4. Update the affected policy or runbook section in the same change. A document
   that disagrees with the code is a finding of its own.
5. If an external reporter found it, credit them in `CHANGELOG.md` unless they
   decline; a 90-day embargo is available for critical issues
   (`SECURITY.md` § Coordinated disclosure).

---

## 8. What we cannot do

Stated plainly, because a reviewer will ask:

- **Delete anything from HCS.** Not the operator, not Glorian Labs, nobody.
- **Re-key or delete an audit topic.** No admin key, by design.
- **Revoke a receipt.** A superseding attestation is the only mechanism, and it
  is **planned**.
- **Reverse a Hedera transfer.** Settlement is final.
- **Detect a double-claimed transaction across separate audit topics.** Within
  one topic the verifier catches it; a claim on somebody else's topic needs a
  `transactionId → receiptId` index the verifier does not have. **Planned**
  with the durable store.
- **Stop a running Broker from the outside.** No admin surface exists; stop the
  host process.
