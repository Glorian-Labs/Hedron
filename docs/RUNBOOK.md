# Operator Runbook

How to stand up a Hedron operator, run the commerce loop on Hedera testnet, and
verify the receipts it produces. Written for the person holding the operator
key.

Scope: **testnet only**. Nothing in this runbook has been exercised on mainnet,
and `demo:testnet` refuses to run against any other network
(`validateForNetwork(cfg, 'testnet')`, `demo/testnet.ts:110`).

Every command below was run from a clean checkout of this repo unless it is
marked **requires operator credentials, not run** — those need a funded testnet
account, which this worktree does not have.

Legend used throughout:

- **Today** — the control exists in the code at this commit.
- **Planned** — the control does not exist yet. The dependency is named.

---

## 1. What an operator is responsible for

The operator is a single Hedera account that does three distinct jobs:

| Job | What it means | Where |
|---|---|---|
| Audit submitter | Writes every flow event to the HCS audit topic. Its key is the topic's submit key. | `src/hcs/hiero.ts:38-48` |
| Payer | Signs the x402 transfer for allowed flows. | `src/settlement/x402/client.ts` via `RunFlowInput.signPayment` |
| Receipt issuer | Builds the receipt and anchors its hash in `RECEIPT_ISSUED`. | `src/broker/index.ts` |

One key, three jobs, is a deliberate simplification for v0.2. Splitting the
audit submitter from the payer is **planned** and depends on a Broker that
accepts a separate submit signer (`src/hcs/hiero.ts:hieroClient` currently
derives both from `HEDERA_OPERATOR_KEY`). The practical consequence: the key
that proves authorship of your audit trail is the same key that spends, so its
blast radius is both at once.

The Broker never holds a payer key in its own state. Signing is a callback
(`RunFlowInput.signPayment`), so an operator can keep the key in a signer
process. `demo/testnet.ts` passes a key-backed closure because it is a demo;
nothing in `src/broker` reads a key.

---

## 2. Provision an operator account

1. Create a testnet account at <https://portal.hedera.com>. Record the account
   id (`0.0.x`) and keep the private key out of any file the repo tracks.
2. Create a **second** testnet account to receive payments. It must not be the
   operator: a self-payment nets to zero and the facilitator rejects it with
   `invalid_exact_hedera_payload_amount_mismatch`.
3. The recipient must not be a network fee account (`0.0.98`, `0.0.800`–`0.0.802`).
   Settlement verification requires **exactly one** credit entry to the
   recipient for the receipt's exact amount, and fee accounts receive credits
   from unrelated entries in the same transaction.

What the operator account pays for: one topic creation, one HCS message per
flow event (19 messages across the three scenarios in the recorded run), and
the payment itself (1000 tinybar). Total network fees were not measured; fund
the account with ordinary testnet amounts and check its balance on HashScan
before and after if you need the figure.

---

## 3. Configure `.env`

```bash
cp .env.example .env
chmod 600 .env
```

`.env` is gitignored (`.gitignore`, `# --- environment ---`) and
`.env.example` holds placeholders only. Minimum for a live run:

```bash
HEDERA_NETWORK=testnet
HEDERA_OPERATOR_ID=0.0.xxxxx          # funded; pays and writes the topic
HEDERA_OPERATOR_KEY=...               # its private key, DER or raw hex
HEDERA_KEY_TYPE=ecdsa                 # or ed25519
HEDRON_X402_PAY_TO=0.0.yyyyy          # provider account, must differ from operator
RUN_HEDERA_INTEGRATION=true           # explicit opt-in to real transactions
```

Optional:

```bash
HEDRON_HCS_AUDIT_TOPIC_ID=0.0.zzzzz   # reuse a topic instead of creating one
HEDRON_X402_FACILITATOR_URL=https://api.testnet.blocky402.com
HEDERA_MIRROR_NODE_URL=               # defaults to the public testnet mirror
HEDRON_EVIDENCE_DIR=                  # defaults to ./evidence
```

**Facilitator host trap.** `https://api.testnet.blocky402.com` advertises
`hedera:testnet`. `https://api.blocky402.com` (no `testnet.`) also answers 200
on `/supported` but advertises `hedera:MAINNET` with a different fee payer and
requires an API key. A reachability check will not catch the mistake — only the
CAIP-2 network in the response body differs. `demo/testnet.ts` asserts
`supportsHederaNetwork('hedera:testnet')` and aborts otherwise, so the guard is
in the code, not just in this document.

Scripts that read `process.env` at module top must call `loadEnvIfNeeded()`
first; only `loadHedronConfig()` does it implicitly. Both live scripts do.

---

## 4. Install and prove the build

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

`npm run typecheck` covers `src/` only. For `demo/`, `scripts/` and tests:

```bash
npx tsc -p tsconfig.test.json --noEmit
```

That reports one pre-existing error in `tests/unit/adapters/daydreams.test.ts`.
vitest transpiles without typechecking, so `npm run build` is not optional.

Mocked loop, no credentials and no network:

```bash
npm run demo:local
```

Verified from this checkout — final block:

```
--- Verification ---
✔ schema
✔ signature
✔ chainIntegrity
✔ anchoring
✔ quoteVerified
✔ policyConsistent
✔ status

Receipt verified ✅
```

Mock mode makes no HCS calls. The chain is computed in memory with the same
canonical-encoding rules, so the verifier path is real but nothing is anchored
anywhere.

---

## 5. Provision the audit topic

Leave `HEDRON_HCS_AUDIT_TOPIC_ID` empty and `demo:testnet` creates a topic on
first run and prints its id:

```
✔ created audit topic 0.0.xxxxxxxx (set HEDRON_HCS_AUDIT_TOPIC_ID to reuse it)
```

The topic is created with the operator's public key as **submit key** and
**no admin key** (`createAuditTopic`, `src/hcs/hiero.ts:41-44`). Consequences,
all intentional:

- Only the operator's key can write to it. Hedera enforces this, which is what
  makes event authorship real rather than a claim in the envelope.
- The topic cannot be re-keyed or deleted. There is no undo.
- Rotating the operator key therefore means a **new topic**. See §9.

Pin the printed id in `.env` immediately, and publish the operator **public**
key beside it. A verifier reads the submit key from the mirror node, refuses a
topic that has none, and refuses a topic whose submit key is not the one it was
given (`src/receipts/mirror.ts:87-99`). The expected key is a required option,
so a verifier cannot accidentally skip the check.

`HEDRON_HCS_RECEIPT_TOPIC_ID` and `HEDRON_HCS_POLICY_TOPIC_ID` are reserved
config keys. Nothing writes to them. A separate policy topic with published
policy-version events is **planned** and depends on a policy registry that does
not exist in `src/policy` today.

---

## 6. Run the loop

```bash
RUN_HEDERA_INTEGRATION=true npm run demo:testnet
```

**Requires operator credentials, not run** in this worktree. The run below is
the recorded one in `evidence/testnet/run_20261210T112847Z/`, commit
`c83b4b0`, topic `0.0.11818532`, operator `0.0.9050506`, provider
`0.0.11818531`.

Three scenarios, in order:

1. **deny** — a capability priced at 2 HBAR against a 1 HBAR per-call cap.
   Expect a `failed` receipt, `payments signed 0`, `/settle calls 0`.
   Policy is evaluated *before* `PAYMENT_REQUIRED` is emitted, so a denied flow
   never reaches a rail.
2. **allow** — `wallet.risk-score` at 1000 tinybar. Operator signs an x402
   transfer, the facilitator settles it, a fixture provider returns canned
   data, the Broker issues a `completed` receipt.
3. **replay** — the same intent and quote again. Expect the *same* receiptId
   and zero new payments, `/settle` calls, or HCS messages. Idempotency is
   keyed on the signed quote (`quoteId` + `paymentRequirement.quoteHash`), not
   on the caller's `correlationId`, so re-labelling the intent does not buy a
   second settlement. The key is shared across every Broker in the process
   (`src/broker/index.ts`, module-level `flows` map), so a second Broker
   instance cannot re-pay the same quote either. `runFlow` also refuses an
   intent whose `correlationId` differs from the one the quote was signed with
   (`QuoteMismatchError`).

Each HCS message waits for its network receipt, so the run takes a minute or
more. Exit code is 0 only if all three scenarios behave and both receipts
re-verify through the public mirror node.

The provider is an in-process fixture returning canned wallet-risk data,
labelled `fixture: true` in its own output. Quote signatures use the
deterministic scheme `hedron-mock-quote-sig-v1`, not a provider key. A real
provider-signed quote is **planned** and depends on provider identity keys in
`src/registry`.

---

## 7. Read a run manifest

Each run writes to `evidence/testnet/<runId>/`:

| File | Contents |
|---|---|
| `receipt-deny.json` | the denied flow's receipt |
| `receipt-allow.json` | the settled flow's receipt |
| `provider-result.json` | the fixture provider's output |
| `manifest.json` | `hedron-run-manifest-v1`: ids, hashes, links, verifier output, the pinned `verifyCommand`, limitations |

What to read first in `manifest.json`:

- `ok` — every scenario behaved **and** both receipts verified.
- `commit` — the tree the run came from. A value ending in `+dirty`, or
  `unknown`, means the evidence cannot be tied to a tree; treat the run as
  indicative only. The manifest does not currently refuse `ok: true` on a dirty
  tree — that gate is **planned** (`gitCommit()` in `demo/testnet.ts` stamps it, nothing gates on it).
- `scenarios.*.hcsSequenceRange` with the mirror URL beside it — the messages a
  reviewer can read for themselves.
- `scenarios.allow.paymentTransactionId` — the on-ledger payment, linked to
  HashScan.
- `limitations` — read this before quoting the run anywhere. It is written by
  the run, not by a human afterwards.

`evidence/` is not gitignored. Decide per run whether to commit it; leaving a
previous run's output untracked makes the next run stamp `+dirty`.

---

## 8. Verify a receipt

This needs no account and no key. It reads the receipt file, the audit topic,
and the settlement transaction.

`--submit-key` is **required**. The receipt names its own topic, so a verifier
that let the receipt choose which topic key to trust would only be proving the
chain is internally consistent, not that it is yours.

```bash
npm run verify:receipt -- evidence/testnet/<run>/receipt-allow.json \
  --submit-key <operator-public-key-hex>
```

Verified from this checkout against the recorded run:

```
receipt   rcpt_94980e4a-bf4f-4d06-b2c7-4a131010dc8c (completed)
mirror    https://testnet.mirrornode.hedera.com
topic     0.0.11818532 messages 28–38

✔ schema
✔ signature
✔ chainIntegrity
✔ anchoring
✔ quoteVerified
✔ policyConsistent
✔ status
✔ topicSubmitKey     02b8ae00480fe5ed3323554cf55fde91f8b5e9a0f61fc7f160029b0c9b6e9e403c, written by 0.0.9050506
✔ settlement         0.0.7162784@1796902112.923462867 SUCCESS at 1796902119.842690936, 1000 → 0.0.11818531

Receipt verified ✅
```

Exit code 0 only when every check passes. A denied flow verifies too, with
`settlement: no settlement: the flow ended before payment` — verified from this
checkout on `receipt-deny.json`, messages 20–27, same pinned key.

### The pin cannot be skipped

Omitting `--submit-key` is a usage error, not an unpinned pass. Verified from
this checkout:

```
--submit-key is required: a receipt does not get to choose which topic key to trust
usage: npm run verify:receipt -- <receipt.json> --submit-key <hex> [--network testnet|mainnet] [--mirror <url>] [--json]
```

A wrong key fails the topic check and the whole run:

```
✗ topicSubmitKey     topic submit key is not the expected key
Verification FAILED ❌                                      (exit 1)
```

Each live run now writes the pinned command into its own manifest, so a
reviewer copies it rather than reconstructing it:

```
"verifyCommand": "npm run verify:receipt -- evidence/testnet/run_20261210T112847Z/receipt-allow.json --submit-key 02b8ae00480fe5ed3323554cf55fde91f8b5e9a0f61fc7f160029b0c9b6e9e403c"
```

Publish your operator public key and the topic id wherever you publish
receipts. Without them nobody can run the command.

### Tamper check

A receipt with any field edited and nothing else changed fails immediately:

```
✗ signature          signature mismatch
✗ anchoring          receipt does not match the receiptHash anchored in RECEIPT_ISSUED
✗ settlement         recipient 0.0.11818531 was credited 1000, receipt says 999999
```

`signature` is a recomputable content digest, so an attacker *can* restamp it.
The control that matters is `anchoring`: `receiptHash` inside `RECEIPT_ISSUED`,
on a topic only the operator can write to.

### Range widening

`hcsSequenceEnd` is outside the anchor hash, so a receipt's declared range can
still be edited after issuance. The chain check now rejects the result instead
of accepting it: every event in the declared range must belong to the receipt's
own flow, so a range widened to swallow another flow fails
(`src/receipts/index.ts`). Verified from this checkout by widening the deny
receipt's range from 20–27 to 20–38, which covers the allow flow:

```
✗ chainIntegrity     event count mismatch: the range contains events from another flow
Verification FAILED ❌
```

Widening into unindexed territory fails earlier, on the read:

```
✗ chainIntegrity     could not read the event range: mirror node has 11 of 13 messages for topic 0.0.11818532 [28, 40]
```

### What binds a settlement to a flow

The settlement transaction still carries no on-ledger memo naming the flow.
The binding is a set of checks the verifier runs against the mirror node
(`src/receipts/mirror.ts`), all of them **today**:

| Check | Rejects |
|---|---|
| exactly one credit entry to `receipt.recipient` | two credits that sum to the receipt amount |
| credited amount equals `receipt.amount` | any under- or over-payment |
| `receipt.payerAccount` debited at least the amount | a transfer paid by somebody else |
| whole-number amounts only | a non-integer mirror amount, which returns a failed check rather than throwing |
| consensus time within quote → receipt, ±120s skew | a transfer that predates the quote or postdates the receipt |
| exactly one flow on the topic cites the `settlementId` | two receipts citing one transfer |

The one-citing-flow check reads the whole topic (`MirrorHcsReader.readAll`) and
counts distinct `flowId`s on `PAYMENT_VERIFIED` events naming that
`settlementId`. `payerAccount` is new on the receipt; receipts issued before it
omit the field, and a verifier then cannot check the payer.

### Optional integration gate

```bash
RUN_HEDERA_INTEGRATION=true npm run test:integration
```

Runs the x402 facilitator probe and the testnet demo in sequence. Without the
flag it runs nothing and says so rather than reporting a pass. Verified from
this checkout:

```
SKIPPED: RUN_HEDERA_INTEGRATION is not "true". No live checks were run.
```

---

## 9. When a step fails

| Symptom | Cause | Action |
|---|---|---|
| `RUN_HEDERA_INTEGRATION=true is required` | the opt-in flag is unset | set it; there is no mock fallback in `demo:testnet` |
| `HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY are required` | `.env` missing or key still `REPLACE_ME` | fill `.env`; confirm `chmod 600` |
| `HEDRON_X402_PAY_TO must be a provider account different from the operator` | payer and recipient are the same | use a second account |
| `facilitator … does not advertise hedera:testnet` | wrong facilitator host | use `api.testnet.blocky402.com`; check the response body, not reachability |
| `invalid_exact_hedera_payload_amount_mismatch` | payer and `payTo` are the same, so transfers net to zero | use a distinct recipient |
| `accepted_payment_requirements_mismatch` | the signed `accepted` block differs from what was sent to `/settle` | never hardcode `maxTimeoutSeconds`; sign `adapter.toWireRequirements(requirement)` |
| `range_incomplete` on verification | mirror node has not indexed the range yet | retry; mirrors trail consensus by seconds. `MirrorHcsReader` polls to `indexWaitMs` and then fails rather than inventing a pass |
| `incomplete_chunks: sequence range cuts through a chunked message` | the range starts or ends inside a chunked event | the range is wrong; an event over 1024 bytes spans several sequence numbers |
| `settlement transaction not found on the mirror node` | mirror lag, or a wrong transaction id | retry; then check HashScan |
| `recipient … was credited N, receipt says M` | the receipt does not match the ledger | treat the receipt as invalid, not the mirror |
| `recipient … has N credit entries; a payment is one` | the transfer credits the recipient more than once | the receipt's single amount does not describe the transfer; treat it as invalid |
| `payer … debited N, receipt says M` | the transfer was not funded by the receipt's `payerAccount` | the receipt does not describe this transfer |
| `settlement consensus time is outside the quote-to-receipt window` | the transfer predates the quote or postdates the receipt (±120s skew) | an unrelated transfer is being cited; check the transaction id |
| `settlement … is cited by N flows` | two flows on the topic claim one transfer | withdraw both receipts; see `docs/policies/incident-response.md` §5 |
| `transfer amount is not a whole number` | the mirror returned a non-integer amount | a failed check, not a crash; re-read the transaction |
| `--submit-key is required` | the pin was omitted | pass the operator public key; there is no unpinned mode |
| `payment requirement diverges from the verified quote: …` | the payment adapter returned terms the quote did not agree to | the flow terminates with a `failed` receipt and signs nothing; audit the adapter |
| `QuoteMismatchError` on `correlationId` | the intent's correlation id differs from the quote's | reuse the correlation id the quote was signed with |
| flow throws after settlement, retry re-throws the same error | by design — the failed attempt stays cached so a retry cannot pay twice | investigate the original error; do not retry to "clear" it |

Two rules when a live run fails mid-flow:

1. **Never retry `/settle`.** The Broker caches the attempt
   (`state.paymentAttempted`), so a retry re-throws the original error instead
   of paying again. Deleting that state to "get past it" risks a double
   payment.
2. **Check the topic before concluding nothing happened.** A flow that failed
   after `PAYMENT_VERIFIED` has evidence on the topic. Read the range on the
   mirror node. Idempotency is in process memory and does not survive a
   restart, so a restart is the dangerous moment, not the error itself. A
   durable store is **planned**; until it lands, do not restart the Broker
   while a quote is still inside its validity window if you cannot account for
   every flow against it.

---

## 10. Rotate an operator key

Read this before you rotate. Rotation is not transparent in v0.2.

**What rotation cannot do.** The audit topic has no admin key, by design. It
cannot be re-keyed and it cannot be deleted. A new operator key therefore
cannot write to the existing topic — the network will reject its messages.

**Procedure.**

1. Stop the Broker. Confirm no flow is mid-settlement: check the tail of the
   audit topic on the mirror node for a flow whose last event is not
   `RECEIPT_ISSUED`.
2. Create the new operator account/key. Fund it.
3. Create a new audit topic under the new key — run `demo:testnet` with
   `HEDRON_HCS_AUDIT_TOPIC_ID` empty, or call `createAuditTopic` directly.
4. Update `.env`: `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY`,
   `HEDERA_KEY_TYPE`, `HEDRON_HCS_AUDIT_TOPIC_ID`.
5. Publish the cutover: old topic id + old public key + the last sequence
   number written under the old key, then the new topic id + new public key.
   A verifier needs this to pin `--submit-key` for receipts on either side of
   the cutover.
6. Treat the old key as still sensitive. It is the only thing that proves
   authorship of every historical receipt.

**What this does to old receipts.** They stay verifiable, unchanged, forever —
they name the old topic, and the old topic still carries their events and its
original submit key. They verify with the *old* public key pinned. A single
`--submit-key` value no longer covers your whole receipt history, which is why
step 5 is not optional.

**If the rotation is a response to a suspected key compromise**, old receipts
verify but no longer *prove* anything: whoever held the key could have written
arbitrary events to the topic. Follow `docs/policies/incident-response.md`.

**Planned.** An on-ledger rotation event and a verifier keyset — so a third
party can resolve "which key was authoritative at sequence N" without reading a
published note — is described in `docs/SECURITY_MODEL.md` § Operator-key
compromise. Nothing in `src/` implements it today: there is no operator-keys
topic, no rotation event type in `HedronEventType`, and
`verifyReceiptOnMirror` takes a single `expectedSubmitKey`.

---

## 11. Related documents

- `docs/QUICKSTART.md` — the two-minute path
- `docs/HCS_RECEIPTS.md` — event taxonomy, receipt schema, verification path
- `docs/SECURITY_MODEL.md` — threat model and invariants
- `docs/policies/` — privacy, acceptable use, incident response, key handling
