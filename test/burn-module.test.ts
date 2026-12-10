import assert from "node:assert/strict"
import { test } from "node:test"
import { MaxChunkData, OutboxKind, ZenoReader, ZenoWriter, decodeOutboxMessage, encodeDeployCall, sha3 } from "zeno-client"
import { BLOB_OFFSET, FRAME_CONTRACT_ID_OFFSET, FRAME_INPUT_INDEX_OFFSET, burnModule, reservedKeyModule } from "../flows/burn-module.js"
import { IMMUTABLE_METADATA, ZNN_ASSET } from "../flows/lib.js"

const contract = Buffer.alloc(32)
for (let i = 0; i < 32; i++) contract[i] = 0xc0 + (i % 16)

// Runs the module's run export over a frame that holds the contract id
// and input index 7, and returns the effects slice it points at.
function runBurn(): { ptr: number; effects: Buffer } {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(burnModule() as BufferSource))
  const memory = instance.exports.memory as WebAssembly.Memory
  const run = instance.exports.run as (frame: number, length: number) => bigint
  const bytes = Buffer.from(memory.buffer)
  contract.copy(bytes, FRAME_CONTRACT_ID_OFFSET)
  bytes.writeBigUInt64BE(7n, FRAME_INPUT_INDEX_OFFSET)
  const out = BigInt.asUintN(64, run(0, 256))
  const ptr = Number(out >> 32n)
  const length = Number(out & 0xffff_ffffn)
  return { ptr, effects: Buffer.from(memory.buffer, ptr, length) }
}

test("burnModule returns effects that claim 300 and emit one L1_BURN of 200 ZNN from the frame's contract", () => {
  const { ptr, effects } = runBurn()
  assert.equal(ptr, BLOB_OFFSET)
  assert.equal(effects.length, 171)

  const r = new ZenoReader(effects)
  assert.equal(r.u16(), 1, "effects version")
  assert.equal(r.u64(), 7n, "global input index")
  assert.deepEqual([r.u32(), r.u32(), r.u32()], [0, 0, 1], "state diff, event and outbox counts")

  const message = decodeOutboxMessage(effects.subarray(22, 135))
  assert.equal(message.kind, OutboxKind.L1_BURN)
  if (message.kind !== OutboxKind.L1_BURN) return
  assert.equal(message.sourceContract.toString(), contract.toString("hex"))
  assert.equal(message.inputIndex, 7n)
  assert.equal(message.outboxIndex, 0)
  assert.equal(message.assetId.toString(), ZNN_ASSET.toString())
  assert.equal(message.amount, 200n)
  assert.equal(message.payload.length, 0)

  const rest = new ZenoReader(effects.subarray(135))
  assert.equal(rest.bytes().length, 0, "return data")
  assert.equal(rest.u256(), 300n, "claimed deposit")
  rest.end()
})

test("burnModule's deploy payload fits one chunk", () => {
  assert.ok(encodeDeployCall(IMMUTABLE_METADATA, burnModule()).length <= MaxChunkData)
})

// burnModule's SHA3 before the module builder was shared.
const BURN_MODULE_SHA3 = "836a94686dc60e1444bc3bf612e3ab614f778d486560644d5319239058630124"

test("burnModule's bytes are unchanged by the shared module builder", () => {
  assert.equal(Buffer.from(sha3(burnModule())).toString("hex"), BURN_MODULE_SHA3)
})

test("reservedKeyModule returns effects that write 32 bytes of 0x11 to local key 00 04", () => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(reservedKeyModule() as BufferSource))
  const memory = instance.exports.memory as WebAssembly.Memory
  const run = instance.exports.run as (frame: number, length: number) => bigint
  Buffer.from(memory.buffer).writeBigUInt64BE(7n, FRAME_INPUT_INDEX_OFFSET)
  const out = BigInt.asUintN(64, run(0, 256))
  const ptr = Number(out >> 32n)
  const effects = Buffer.from(memory.buffer, ptr, Number(out & 0xffff_ffffn))
  assert.equal(ptr, BLOB_OFFSET)
  const want = new ZenoWriter()
    .u16(1)
    .u64(7n)
    .u32(1)
    .bytes(Uint8Array.from([0x00, 0x04]))
    .bytes(new Uint8Array(32).fill(0x11))
    .u32(0)
    .u32(0)
    .bytes(new Uint8Array())
    .u256(0n)
    .finish()
  assert.equal(want.length, 100)
  assert.equal(effects.toString("hex"), Buffer.from(want).toString("hex"))
  assert.equal(effects.readBigUInt64BE(2), 7n, "global input index at bytes 2 to 9")
})

test("reservedKeyModule's deploy payload fits one chunk", () => {
  assert.ok(encodeDeployCall(IMMUTABLE_METADATA, reservedKeyModule()).length <= MaxChunkData)
})
