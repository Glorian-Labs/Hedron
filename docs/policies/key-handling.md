# Key Handling Policy

Which secrets Hedron touches, how they must be stored, and what the code does
and does not do to protect them.

> **Custodian names, approval chain, HSM/KMS vendor selection, and rotation
> cadence are placeholders for Glorian Labs to fill.** This document covers the
> technical requirements.

`SECURITY.md` is explicit that key custody is the operator's responsibility and
that issues which only manifest with a leaked operator key are out of scope for
the software. This policy is the other half of that sentence.

- **Today** — the control exists in the code at this commit.
- **Planned** — not implemented; the dependency is named.

---

## 1. Secrets inventory

| Secret | Env var | Power it grants | Blast radius |
|---|---|---|---|
| Operator private key | `HEDERA_OPERATOR_KEY` | writes the audit topic, signs payments, issues receipts | total: mint verifying receipts, spend the account |
| x402 facilitator API key | `HEDRON_X402_FACILITATOR_API_KEY` | settle through that facilitator | facilitator quota and billing; open-access testnet facilitators need none |
| EVM settlement key | `EVM_SETTLEMENT_PRIVATE_KEY` | spends on the configured EVM chain | that account's balance; EVM rail is off by default |
| LLM provider key | `HAK_LLM_API_KEY` | the HAK v4 plugin's model calls | provider billing |
| Daydreams API key | `DAYDREAMS_API_KEY` | that adapter's API access | provider account |

**The operator key is the one that matters.** It is the trust root of the whole
receipt story: whoever holds it can write arbitrary events to the audit topic
and issue receipts that pass every check a third party can run. There is no
multi-signature path, no threshold key, and no separation between the audit
submitter and the payer in v0.2 — all three roles derive from
`HEDERA_OPERATOR_KEY` via `hieroClient` (`src/hcs/hiero.ts:25-31`). Splitting
them is **planned**.

---

## 2. Storage requirements

1. **Never in the repository.** `.env` is gitignored (`.env`, `.env.*`, with
   `.env.example` the one exception). `.env.example` contains placeholders
   only — `REPLACE_ME`, `0.0.xxxxx`.
2. **`chmod 600 .env`.** Same for any key file. Nothing in Hedron checks the
   mode; enforcing it is yours.
3. **No key in a test fixture, snapshot, or evidence file.** Test data uses
   `<placeholder-*>` markers.
4. **No key in a URL, a shell argument, or a CI variable that logs.** Shell
   arguments are visible in `ps` and land in shell history.
5. **One key per environment and per operator.** Never share an operator key
   between testnet and anything else, between people, or between tenants.
6. **Prefer a secret store over a file.** Hedron reads `process.env`, so
   anything that can inject env vars works: a KMS-backed entrypoint, a
   systemd credential, a vault agent. `dotenv` is a runtime-optional dependency
   (`src/utils/env.ts`); if it is absent, env must come from the process
   environment, which is the better posture anyway.
7. **Treat a key that has ever been pasted into a chat, a ticket, an LLM
   prompt, or a screenshot as compromised.** Rotate it.

---

## 3. What the code does today

| Control | Status | Where |
|---|---|---|
| Broker holds no payer key — signing is the `signPayment` callback | today | `src/broker/index.ts`, `RunFlowInput.signPayment` |
| No `console.*` anywhere in `src/` — no path logs a key | today | verified by grep across `src/` |
| Config stores a *reference*, not the key: `operatorKeyRef: 'env:HEDERA_OPERATOR_KEY'` | today | `src/config/index.ts:92` |
| The key is read only where it is used (`hieroClient`, `X402HederaPayer`) | today | `demo/testnet.ts`, operator key read once for the client and once for `X402HederaPayer` |
| Run evidence contains ids and hashes only — no key material | today | `evidence/testnet/<run>/manifest.json` |
| `HEDERA_OPERATOR_KEY=REPLACE_ME` is rejected, not silently used | today | `demo/testnet.ts:116-118` |
| Real transactions require explicit `RUN_HEDERA_INTEGRATION=true` | today | `demo/testnet.ts:111-113` |
| `gitleaks` in CI on every push, plus full-history scan | today | `.github/workflows/ci.yml` |
| `npm run secrets:scan` for a local pre-push check | today | `package.json`; **gitleaks must be installed locally — it is not a repo dependency** |
| The operator public key must be pinned to verify a receipt (`--submit-key` is required) | today | `scripts/verify-receipt.ts`, `MirrorVerificationOptions.expectedSubmitKey` |
| The audit topic's submit key must equal the pinned key, or verification fails | today | `src/receipts/mirror.ts` |
| Live runs write the pinned verify command into the run manifest | today | `demo/testnet.ts`, `manifest.verifyCommand` |
| Automatic redaction in error messages | planned | no sanitiser exists in `src/errors` |
| HCS payload screening for key-shaped values | planned | `src/hcs/index.ts` has no payload inspection |
| Separate audit-submitter and payer keys | planned | `src/hcs/hiero.ts` derives both from `HEDERA_OPERATOR_KEY` |
| Keyset verification across a rotation | planned | `verifyReceiptOnMirror` takes one `expectedSubmitKey` |

The claim in `docs/SECURITY_MODEL.md` that "the HCS emit wrapper rejects events
whose payload size exceeds a budget or whose JSON contains banned key names"
is **not implemented** at this commit. A caller who puts a key in a payload
will publish it permanently. That is the single highest-value gap in this
policy's scope.

---

## 4. Key type and format

`HEDERA_KEY_TYPE` selects the parser: `ecdsa` (default,
`PrivateKey.fromStringECDSA`) or `ed25519` (`PrivateKey.fromStringED25519`).
Both accept raw 64-hex or DER (`302e02...`). A key parsed with the wrong type
fails at client construction, before any network call — a loud failure, which
is the right one.

The public key is **not** a secret and must be published: `--submit-key` is a
required argument, so a receipt cannot be verified at all without it. Publish
the operator public key and audit topic id together wherever you publish
receipts. A live run prints the full pinned command and writes it to the run
manifest; that command is the thing to publish.

---

## 5. Rotation

**Cadence** is a placeholder for Glorian Labs. **Triggers** are not:

- any suspicion of exposure (see §2.7)
- an operator leaving the custody group
- a host compromise
- before a testnet key is reused anywhere with real value (don't — make a new
  one)

Procedure: `docs/RUNBOOK.md` §10. The part people get wrong:

**Rotating the operator key means a new audit topic.** The topic is created
with a submit key and no admin key, so it cannot be re-keyed and cannot be
deleted. The new key cannot write to the old topic. Plan for a topic boundary,
record the last sequence number under the old key, and publish the cutover so
verifiers can pin the right key per receipt.

**Old receipts stay verifiable.** They name the old topic, which still holds
their events and its original submit key. They verify with the old public key
pinned. Keep the old public key published forever; retiring it breaks
verification of your own history.

**If the rotation follows a compromise**, old receipts verify but stop proving
authorship — the key was not exclusively yours. Receipts whose settlement
transaction is independently visible on the ledger retain that corroboration.
Follow `docs/policies/incident-response.md` §3.

---

## 6. Development discipline

- A worktree without `.env` runs the mocked demo and the full unit suite. Do
  not go looking for credentials elsewhere on the machine to "complete" a run;
  report the live step as not run.
- Review worktrees should not hold operator keys at all. Live runs belong in
  one place, with one custodian.
- Before pushing: `npm run secrets:scan` (install gitleaks first). CI runs it
  anyway, but a secret that reaches a remote is already leaked.
- Never commit `evidence/` content you have not read. Manifests hold ids and
  hashes today, but that is a property of the current writer, not a guarantee.
- If a key is committed: rotate first, rewrite history second. History rewrites
  do not un-leak anything.

---

## 7. Compromise

See `docs/policies/incident-response.md` §3. Order: drain the account, rotate
the key, create a new topic, mark the sequence boundary, publish the cutover,
re-state what old receipts prove, then find the leak path.
