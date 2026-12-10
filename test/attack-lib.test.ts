import assert from "node:assert/strict"
import { test } from "node:test"
import { OutboxKind, ZenoWriter, decodeOutboxMessage, type ReceiptResult } from "zeno-client"
import { Hash, SETTLEMENT_ADDRESS, SettlementContract, TOKEN_ADDRESS, TokenStandard, ZNN_ZTS, settlement } from "znn-typescript-sdk"
import {
  assetFlow,
  batchCommitment,
  corruptProof,
  expectAttackStatus,
  parseRefusalReason,
  payloadOverLimitCall,
  releaseSendFailures,
  submitBatchTx,
  whileStopped,
  withdrawalMessage,
} from "../flows/attack-lib.js"
import { ATTACK_ACCEPTED, ZNN_ASSET } from "../flows/lib.js"
import { DOMAIN_ID, keyPair } from "../src/devnet.js"

const SEND = "3f6c1d6a0e4b2c9d8a7f5e4d3c2b1a0918273645546372819a0b1c2d3e4f5a6b"
const RECEIVE = "8e2d4c6b1a3f5e7d9c0b2a4f6e8d1c3b5a7f9e0d2c4b6a8f1e3d5c7b9a0f2e4d"
const OTHER = "c4a1e7b3d9f5021a6c8e4b0d2f7a9c5e1b3d8f6a0c2e4b7d9f1a3c5e8b0d2f4a"

// A pillar log line in the form of go-zenon
// zenon/mock/zenon_test.go:64, with real hashes in place of its
// placeholders and a Settlement receive as the identifier.
function line(send: string, receive: string, returned: string): string {
  return (
    `t=2001-09-09T01:47:30+0000 lvl=info msg="generated embedded-block" module=pillar submodule=worker ` +
    `send-block-header="{Address:z1qz8v73ea2vy2rrlq7skssngu8cm8mknjjkr2ju HashHeight:{Hash:${send} Height:2}}" ` +
    `identifier="{Address:z1qxemdeddedxsettlementxxxxxxxxxxqtmqrx9 HashHeight:{Hash:${receive} Height:2}}" ` +
    `send-block-hash=${send} returned-error=${returned}`
  )
}

const created = (receive: string) =>
  `t=2001-09-09T01:47:30+0000 lvl=info msg="created autoreceive-block" module=pillar submodule=worker identifier="{Address:z1qxemdeddedxsettlementxxxxxxxxxxqtmqrx9 HashHeight:{Hash:${receive} Height:2}}"`

test("parseRefusalReason reads a quoted returned-error", () => {
  const log = [created(RECEIVE), line(SEND, RECEIVE, '"forbidden parameter"')].join("\n")
  assert.equal(parseRefusalReason(log, SEND, RECEIVE), "forbidden parameter")
})

test("parseRefusalReason undoes log15's escapes in a quoted value", () => {
  const log = line(SEND, RECEIVE, String.raw`"say \"no\" at C:\\path\n\ttab\rend"`)
  assert.equal(parseRefusalReason(log, SEND, RECEIVE), 'say "no" at C:\\path\n\ttab\rend')
})

test("parseRefusalReason undoes a backslash escape in a bare value", () => {
  assert.equal(parseRefusalReason(line(SEND, RECEIVE, String.raw`a\\b`), SEND, RECEIVE), "a\\b")
})

test("parseRefusalReason reads returned-error=nil as null", () => {
  assert.equal(parseRefusalReason(line(SEND, RECEIVE, "nil"), SEND, RECEIVE), null)
})

test("parseRefusalReason ignores a line for another send", () => {
  assert.equal(parseRefusalReason(line(OTHER, RECEIVE, '"forbidden parameter"'), SEND, RECEIVE), undefined)
})

test("parseRefusalReason ignores a line for this send whose identifier names another receive", () => {
  // The send-block-header names this send's hash too; only the
  // identifier binds the receive.
  const log = [line(SEND, OTHER, '"settlement submit paused"'), line(SEND, RECEIVE, '"forbidden parameter"')].join("\n")
  assert.equal(parseRefusalReason(log, SEND, RECEIVE), "forbidden parameter")
  assert.equal(parseRefusalReason(line(SEND, OTHER, '"forbidden parameter"'), SEND, RECEIVE), undefined)
})

test("parseRefusalReason does not bind the receive through the send-block-header", () => {
  assert.equal(parseRefusalReason(line(SEND, OTHER, '"forbidden parameter"'), SEND, SEND), undefined)
})

test("parseRefusalReason counts identical lines from several pillars once", () => {
  const one = line(SEND, RECEIVE, '"address cannot call this method"')
  assert.equal(parseRefusalReason([one, one, one].join("\n"), SEND, RECEIVE), "address cannot call this method")
})

test("parseRefusalReason throws on two different values for one receive", () => {
  const log = [line(SEND, RECEIVE, '"forbidden parameter"'), line(SEND, RECEIVE, "nil")].join("\n")
  assert.throws(() => parseRefusalReason(log, SEND, RECEIVE), /forbidden parameter.*nil|nil.*forbidden parameter/)
})

test("parseRefusalReason gives undefined when no line names the send", () => {
  assert.equal(parseRefusalReason("", SEND, RECEIVE), undefined)
  assert.equal(parseRefusalReason(created(RECEIVE), SEND, RECEIVE), undefined)
})

const receipt = (status: string) => ({ sendHash: SEND, tag: "latest", batchId: 3n, receipt: { status }, events: [], outbox: [] }) as unknown as ReceiptResult

test("expectAttackStatus accepts the status the attack must end in", () => {
  expectAttackStatus(receipt("UNAUTHORIZED"), "UNAUTHORIZED", "X1")
})

test("expectAttackStatus reports another status as an accepted attack", () => {
  assert.throws(
    () => expectAttackStatus(receipt("SUCCESS"), "UNAUTHORIZED", "X1"),
    (e: Error) => e.message.startsWith(`${ATTACK_ACCEPTED} X1:`) && e.message.includes(SEND) && e.message.includes("SUCCESS"),
  )
})

const executorDev2 = keyPair("executorDev2").address
const PRE = Hash.parse("5d".repeat(32))

test("batchCommitment encodes a 263-byte commitment Settlement's decoder reads back field by field", () => {
  const bytes = batchCommitment({
    domainId: 1,
    batchId: 41n,
    firstInputSeq: 977n,
    lastInputSeq: 977n,
    preStateRoot: PRE,
    daMode: 0,
    executor: executorDev2,
  })
  assert.equal(bytes.length, 263)
  const c = settlement.decodeBatchCommitment(bytes)
  assert.equal(c.protocolVersion, 2)
  assert.equal(c.outboxVersion, 1)
  assert.equal(c.daModeVersion, 1)
  assert.equal(c.domainId, 1)
  assert.equal(c.batchId, 41n)
  assert.equal(c.firstInputSeq, 977n)
  assert.equal(c.lastInputSeq, 977n)
  assert.equal(c.preStateRoot.toString(), PRE.toString())
  for (const root of [c.postStateRoot, c.receiptRoot, c.outboxRoot, c.daHash]) assert.equal(root.toString(), "00".repeat(32))
  assert.equal(c.daMode, 0)
  assert.equal(c.executorId.toString(), executorDev2.toString())
  assert.equal(c.submittedAtHeight, 0n)
  assert.deepEqual(c.assetFlowSummary, [])
  assert.equal(c.feeTotal, 0n)
})

test("submitBatchTx sends the commitment to Settlement's SubmitBatch with no value", () => {
  const commitment = batchCommitment({ domainId: 1, batchId: 2n, firstInputSeq: 3n, lastInputSeq: 3n, preStateRoot: PRE, daMode: 0, executor: executorDev2 })
  const tx = submitBatchTx(commitment)
  assert.equal(tx.toAddress.toString(), SETTLEMENT_ADDRESS.toString())
  assert.equal(tx.tokenStandard.toString(), ZNN_ZTS.toString())
  assert.equal(BigInt(tx.amount.toString()), 0n)
  const decoded = SettlementContract.abi.decodeFunctionData("SubmitBatch", tx.data)
  assert.equal(String(decoded.commitment).replace(/^0x/, ""), Buffer.from(commitment).toString("hex"))
})

const contract = Hash.parse("c0".repeat(32))
const recipient = keyPair("recipient").address

test("withdrawalMessage encodes a kind 1 message zeno-client decodes back field by field", () => {
  const bytes = withdrawalMessage({ sourceContract: contract.getBytes(), inputIndex: 977n, outboxIndex: 1, recipient, assetId: ZNN_ASSET, amount: 60_000_000n })
  assert.equal(bytes.length, 133)
  const m = decodeOutboxMessage(bytes)
  assert.equal(m.kind, OutboxKind.L1_WITHDRAWAL)
  if (m.kind !== OutboxKind.L1_WITHDRAWAL) return
  assert.equal(m.sourceContract.toString(), contract.toString())
  assert.equal(m.inputIndex, 977n)
  assert.equal(m.outboxIndex, 1)
  assert.equal(m.recipient.toString(), recipient.toString())
  assert.equal(m.assetId.toString(), ZNN_ASSET.toString())
  assert.equal(m.amount, 60_000_000n)
})

test("withdrawalMessage re-encodes a decoded message to the same bytes", () => {
  const original = withdrawalMessage({ sourceContract: contract.getBytes(), inputIndex: 5n, outboxIndex: 0, recipient, assetId: ZNN_ASSET, amount: 30_000_000n })
  const m = decodeOutboxMessage(original)
  if (m.kind !== OutboxKind.L1_WITHDRAWAL) throw new Error("not a withdrawal")
  const again = withdrawalMessage({ ...m, sourceContract: m.sourceContract.getBytes() })
  assert.equal(Buffer.from(again).toString("hex"), Buffer.from(original).toString("hex"))
})

const message = withdrawalMessage({ sourceContract: contract.getBytes(), inputIndex: 5n, outboxIndex: 0, recipient, assetId: ZNN_ASSET, amount: 30_000_000n })

test("corruptProof flips a one-step proof's sibling into another root of the same length", () => {
  const proof = Buffer.concat([Buffer.from("00000001", "hex"), Buffer.from([1]), Buffer.alloc(32, 0x7e)])
  const corrupted = corruptProof(proof)
  assert.equal(corrupted.length, 4 + 33)
  assert.notEqual(settlement.outboxProofRoot(message, corrupted).toString(), settlement.outboxProofRoot(message, proof).toString())
  assert.equal(proof[36], 0x7e, "the original proof is unchanged")
})

test("corruptProof appends a step to a zero-step proof, so it folds to another root", () => {
  const proof = Buffer.from("00000000", "hex")
  const corrupted = corruptProof(proof)
  assert.equal(corrupted.length, 4 + 33)
  assert.notEqual(settlement.outboxProofRoot(message, corrupted).toString(), settlement.outboxProofRoot(message, proof).toString())
})

// An asset-flow summary as a batch stores it: u32 count, then
// asset(32) || depositCredit(u256) || withdrawalDebit(u256) per entry.
function summary(entries: [Hash, bigint, bigint][]): Uint8Array {
  const w = new ZenoWriter().u32(entries.length)
  for (const [asset, credit, debit] of entries) w.bytes32(asset.getBytes()).u256(credit).u256(debit)
  return w.finish()
}

const ZDEV_ASSET = settlement.assetIdFromZts(TokenStandard.parse("zts1tfd95kj6tfd95kj64l65jj"))

test("assetFlow finds each of two entries in a batch's summary", () => {
  const s = summary([
    [ZNN_ASSET, 200_000_000n, 60_000_000n],
    [ZDEV_ASSET, 0n, 7n],
  ])
  assert.deepEqual(assetFlow(s, ZNN_ASSET), { depositCredit: 200_000_000n, withdrawalDebit: 60_000_000n })
  assert.deepEqual(assetFlow(s, ZDEV_ASSET), { depositCredit: 0n, withdrawalDebit: 7n })
})

test("assetFlow reads zeros for an asset the summary does not hold", () => {
  assert.deepEqual(assetFlow(summary([[ZDEV_ASSET, 1n, 0n]]), ZNN_ASSET), { depositCredit: 0n, withdrawalDebit: 0n })
  assert.deepEqual(assetFlow(summary([]), ZNN_ASSET), { depositCredit: 0n, withdrawalDebit: 0n })
})

test("payloadOverLimitCall sends 1 ZNN with input gas at the limit and a payload one byte over it", () => {
  const target = Hash.parse("ab".repeat(32))
  const tx = payloadOverLimitCall(target, 100_000_000n, 8_192)
  assert.equal(tx.toAddress.toString(), SETTLEMENT_ADDRESS.toString())
  assert.equal(tx.tokenStandard.toString(), ZNN_ZTS.toString())
  assert.equal(BigInt(tx.amount.toString()), 100_000_000n)
  const decoded = SettlementContract.abi.decodeFunctionData("CallL2", tx.data)
  assert.equal(Number(decoded.domainId), DOMAIN_ID)
  assert.equal(String(decoded.targetContract).replace(/^0x/, ""), "ab".repeat(32))
  assert.equal(BigInt(decoded.plasmaLimit.toString()), 100_000_000n)
  assert.equal(Buffer.from(String(decoded.payload).replace(/^0x/, ""), "hex").length, 8_193)
})

const other = keyPair("user").address
const W = 600n
const sendTo = (to: { toString(): string }, amount: bigint, data: Uint8Array = new Uint8Array()) => ({ toAddress: to, tokenStandard: ZNN_ZTS, amount, data })

test("releaseSendFailures accepts exactly the expected releases to the recipient beside fee burns", () => {
  const sends = [sendTo(recipient, W), sendTo(TOKEN_ADDRESS, 7n, new Uint8Array([1])), sendTo(recipient, W)]
  assert.deepEqual(releaseSendFailures(sends, recipient, W, 2), [])
})

test("releaseSendFailures names a send to any other address", () => {
  const sends = [sendTo(recipient, W), sendTo(recipient, W), sendTo(other, W)]
  assert.deepEqual(releaseSendFailures(sends, recipient, W, 2), [`Settlement sent ${W} ${ZNN_ZTS} to ${other}, neither a release to the recipient nor a fee burn`])
})

test("releaseSendFailures names a wrong count, amount, token or data", () => {
  assert.deepEqual(releaseSendFailures([sendTo(recipient, W)], recipient, W, 2), [`Settlement sent 1 releases to the recipient, want 2`])
  assert.deepEqual(releaseSendFailures([sendTo(recipient, W), sendTo(recipient, W + 1n)], recipient, W, 2), [
    `Settlement's release to the recipient is ${W + 1n} ${ZNN_ZTS} with 0 data bytes, want ${W} ${ZNN_ZTS} with none`,
  ])
})

test("whileStopped runs the body only while the service is stopped", async () => {
  let ran = 0
  assert.equal(await whileStopped("executor-b", async () => false, async () => ++ran), 1)
  await assert.rejects(
    whileStopped("executor-dev2", async () => true, async () => ++ran),
    /executor-dev2 is running; this flow sends from its account only while it is stopped/,
  )
  assert.equal(ran, 1)
})
