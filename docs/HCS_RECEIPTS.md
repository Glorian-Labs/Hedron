# HCS Receipts and Audit Trail

Hedron treats the HCS audit trail as the source of truth. Every commerce flow is a sequence of structured events on a dedicated HCS topic, terminated by a verifiable receipt that anchors content hashes and HCS sequence numbers.

## Event taxonomy

Every flow emits the following ordered events. Some are conditional (approval, failure).

| # | Event | Required keys | When |
| --- | --- | --- | --- |
| 1 | `INTENT_CREATED` | `intent`, `correlationId` | on accepting an intent |
| 2 | `AGENTS_DISCOVERED` | `candidates: AgentId[]` | after router discovery |
| 3 | `QUOTE_REQUESTED` | `quoteRequestId`, `targetAgentId` | per candidate |
| 4 | `QUOTE_RECEIVED` | `quote` | per candidate that replied |
| 4b | `QUOTE_VERIFIED` | `ok`, `checks`, `quoteVerificationHash` | after the quote gate; emitted on failure too |
| 5 | `POLICY_EVALUATED` | `policyDecisionHash`, `decision`, `reason` | after policy evaluation |
| 6a | `APPROVAL_REQUIRED` | `approverScope` | when policy demands HITL |
| 6b | `APPROVAL_GRANTED` | `approvalId`, `approverId` | when a human approves |
| 7 | `PAYMENT_REQUIRED` | `paymentRequirement` | broker dispatches to rail |
| 8 | `PAYMENT_VERIFIED` | `settlementId`, `settlementHash`, `rail` | rail confirms settlement |
| 9 | `EXECUTION_STARTED` | `executionId` | provider agent dispatched |
| 10 | `EXECUTION_COMPLETED` \| `EXECUTION_FAILED` | `resultHash` or `failureReason` | provider finished |
| 11 | `RECEIPT_ISSUED` | `receiptId`, `receiptHash`, anchor hashes | end of flow |

A flow that ends before payment (policy deny, or a payment payload rejected before settlement) skips 7–9 as applicable and ends with `EXECUTION_FAILED` then `RECEIPT_ISSUED`. A denied flow still gets a receipt, and that receipt verifies.

## Event envelope

Every HCS message uses one envelope:

```ts
interface HcsAuditEvent<T = unknown> {
  schemaVersion: '1'
  eventType: HedronEventType
  correlationId: string
  flowId: string
  agentId?: string
  capabilityId?: string
  quoteId?: string
  paymentId?: string
  timestamp: string        // ISO-8601 UTC
  prevEventHash?: string   // sha256 of canonical-encoded previous event
  payload: T
  signature: string        // digest of operator id + envelope; see "Authorship" below
}
```

**Hashing rules**

- Canonical encoding: JSON with sorted keys, UTF-8, no insignificant whitespace.
- `prevEventHash`: sha256 hex of the canonical encoding of the previous event in the same flow (omit on event #1).
- `signature`: `sha256(canonical({ operatorId, event }))`. It is a digest, not a key signature.

This gives a per-flow hash chain even when HCS sequence numbers are not adjacent (events from multiple flows interleave on a shared topic).

**Authorship.** Event authorship comes from Hedera, not from the envelope. The audit topic is created with a submit key (`createAuditTopic` uses the operator's key and sets no admin key), so the network rejects any message not signed by that key, and the topic cannot be re-keyed or deleted. A verifier reads the submit key and each message's payer account from the mirror node. A topic without a submit key fails verification.

**Message size.** An HCS message carries at most 1024 bytes. Larger events are split into chunks by the SDK and take several consecutive sequence numbers; `MirrorHcsReader` reassembles them. A receipt's sequence range therefore counts topic messages, not events.

## Forbidden payload content

- No private keys, mnemonics, or operator credentials.
- No raw prompts or private agent memory.
- No confidential business context. Hash and reference, do not embed.
- No PII. If a flow involves PII, only the salted hash + retention policy reference goes on HCS.
- No secrets of any kind. Even error messages must be sanitized.

If a payload needs to reference something private, it carries:
- `contentHash: sha256(content)`
- `contentHashAlgorithm: 'sha-256'`
- `contentLocation: 'off-chain'` (with a non-identifying pointer if needed)

## Receipt schema

```ts
interface VerifiableReceipt {
  receiptId: string                    // uuidv4
  schemaVersion: '1'
  flowId: string
  intentId: string
  correlationId: string
  quoteId: string
  paymentId: string
  executionId: string
  hcsTopicId: string                   // e.g. 0.0.xxxxx
  hcsSequenceStart: number             // first topic message of INTENT_CREATED
  hcsSequenceEnd: number               // last topic message of RECEIPT_ISSUED
  resultHash: string                   // sha256 hex of canonical execution result
  policyDecisionHash: string           // sha256 hex of canonical policy decision
  quoteVerificationHash: string        // sha256 hex of the QUOTE_VERIFIED outcome
  settlementHash: string               // sha256 hex of the settlement record, or 'no-settlement'
  settlementId?: string                // rail reference; on Hedera rails the transaction id
  rail: PaymentRail
  asset: { kind: 'hbar' } | { kind: 'hts', tokenId: string } | { kind: 'evm-erc20', chainId: number, contract: string }
  amount: string                       // smallest unit, base10 string
  recipient: string
  status: 'completed' | 'failed'
  failureReason?: string
  issuedAt: string                     // ISO-8601 UTC
  verification: {
    method: 'hcs-mirror'
    mirrorHints: string[]              // mirror URLs for the topic and the settlement transaction
    chainAlgorithm: 'sha-256-prevhash'
  }
  signature: string                    // sha256 hex of the canonical receipt without this field
}
```

`signature` is a content digest. It catches corruption, not forgery: anyone can recompute it. What makes a receipt tamper-evident is `receiptHash` in the `RECEIPT_ISSUED` event — `sha256` over every receipt field except `signature` and `hcsSequenceEnd` — sitting on a topic only the operator can write to. Change any field of an issued receipt and it no longer matches the topic.

`mirrorHints` are a convenience. A verifier chooses which mirror node to trust and must not take that from the receipt.

## Verification path

`verifyReceipt(receipt, reader)` in `src/receipts/index.ts` reads the events in the receipt's sequence range and runs seven checks:

1. **schema** — receipt has the v1 shape.
2. **signature** — the content digest matches.
3. **chainIntegrity** — the range was read completely, the flow's first event has no `prevEventHash`, and every later event links to the one before it. A range that skips or drops an event of the flow fails here.
4. **anchoring** — the flow's last event is `RECEIPT_ISSUED`, with this `receiptId` and a `receiptHash` equal to the hash of this receipt.
5. **quoteVerified** — `QUOTE_VERIFIED` succeeded, sits between `QUOTE_RECEIVED` and `POLICY_EVALUATED`, and its hash matches the receipt.
6. **policyConsistent** — `policyDecisionHash`, `settlementHash` and `settlementId` match `POLICY_EVALUATED` and `PAYMENT_VERIFIED`. A receipt with `settlementHash: 'no-settlement'` must have no `PAYMENT_VERIFIED` event.
7. **status** — receipt status matches the terminal `EXECUTION_*` event.

`reader` is anything with `readSequenceRange`. In mock mode it is the in-memory emitter. On a network it is `MirrorHcsReader`, which uses the public mirror REST API and needs no account or key. It rejects a range the mirror has not fully indexed, a range that cuts a chunked event, and any message that is not a Hedron event.

`verifyReceiptOnMirror(receipt, { mirrorNodeUrl })` in `src/receipts/mirror.ts` runs those seven checks from mirror reads and adds two that only the network can answer:

- **topic** — the topic exists, is not deleted, and has a submit key (optionally a specific expected key).
- **settlement** — the transaction named by `settlementId` has result `SUCCESS` and credits `recipient` exactly `amount` of the receipt's asset. A flow with no settlement passes trivially.

From a shell, with nothing but the receipt file:

```bash
npm run verify:receipt -- receipt.json --submit-key <topic submit key> --network testnet
```

What this does not prove: the settlement transaction itself carries no reference to the flow. The link between payment and flow is the operator's `PAYMENT_VERIFIED` event. An operator could cite one transaction in two receipts; a verifier holding both would see it, a verifier holding one would not.

## Topics

The Broker writes every event of a flow to one topic, `HEDRON_HCS_AUDIT_TOPIC_ID`. `demo:testnet` creates a topic when the variable is unset and prints its id so it can be pinned. `HEDRON_HCS_RECEIPT_TOPIC_ID` and `HEDRON_HCS_POLICY_TOPIC_ID` are reserved config keys; nothing writes to them yet.

## Versioning

`schemaVersion: '1'` is the only valid value until v0.2.0 is tagged. Breaking schema changes bump the major and ship a side-by-side migration verifier.
