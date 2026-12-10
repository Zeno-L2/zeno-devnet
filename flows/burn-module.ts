import { ZenoWriter } from "zeno-client"
import { ZNN_ZTS, settlement } from "znn-typescript-sdk"

export const BURN_DEPOSIT = 300n // ZNN base units the call attaches and the module claims
export const BURN_AMOUNT = 200n // ZNN base units the module burns
// Where the input frame holds contract_id and input_index.
export const FRAME_CONTRACT_ID_OFFSET = 66
export const FRAME_INPUT_INDEX_OFFSET = 178
// Where the module's data segment places the effects blob.
export const BLOB_OFFSET = 1024

// Appends v as unsigned LEB128.
function appendU32(b: number[], v: number): number[] {
  for (;;) {
    const c = v & 0x7f
    v >>>= 7
    if (v === 0) return [...b, c]
    b = [...b, c | 0x80]
  }
}

// Appends v as signed LEB128.
function appendS64(b: number[], v: bigint): number[] {
  for (;;) {
    const c = Number(v & 0x7fn)
    v >>= 7n
    if ((v === 0n && (c & 0x40) === 0) || (v === -1n && (c & 0x40) !== 0)) return [...b, c]
    b = [...b, c | 0x80]
  }
}

function wasmSection(id: number, body: number[]): number[] {
  return [id, ...appendU32([], body.length), ...body]
}

function wasmName(b: number[], name: string): number[] {
  return [...appendU32(b, name.length), ...Buffer.from(name)]
}

// The contract effects of one burn: version 1, global input index 0,
// no state diff or events, one L1_BURN of BURN_AMOUNT ZNN from the
// zero contract, empty return data and BURN_DEPOSIT claimed.
function burnEffects(): Uint8Array {
  return new ZenoWriter()
    .u16(1)
    .u64(0n)
    .u32(0)
    .u32(0)
    .u32(1)
    .bytes32(new Uint8Array(32))
    .u64(0n)
    .u32(0)
    .u8(2)
    .bytes32(settlement.assetIdFromZts(ZNN_ZTS).getBytes())
    .u256(BURN_AMOUNT)
    .u32(0)
    .bytes(new Uint8Array(0))
    .u256(BURN_DEPOSIT)
    .finish()
}

// A one-page WASM module with no imports whose run(i32, i32) -> i64
// claims BURN_DEPOSIT and emits one L1_BURN of BURN_AMOUNT ZNN. It
// copies the input frame's contract_id into the message's
// source_contract and the frame's input_index into the blob and the
// message, then returns BLOB_OFFSET << 32 | the blob's length.
export function burnModule(): Uint8Array {
  // The blob holds globalInputIndex at bytes 2 to 9, the message's
  // source_contract at 22 to 53 and its input_index at 54 to 61.
  const copies: [number, number][] = [[2, FRAME_INPUT_INDEX_OFFSET]]
  for (let i = 0; i < 4; i++) copies.push([22 + 8 * i, FRAME_CONTRACT_ID_OFFSET + 8 * i])
  copies.push([54, FRAME_INPUT_INDEX_OFFSET])
  return effectsModule(burnEffects(), copies)
}

// The contract effects of one write: version 1, global input index 0,
// one state diff entry setting local key 00 04 to 32 bytes of 0x11, no
// events or outbox, empty return data and nothing claimed.
function reservedKeyEffects(): Uint8Array {
  return new ZenoWriter()
    .u16(1)
    .u64(0n)
    .u32(1)
    .bytes(Uint8Array.from([0x00, 0x04]))
    .bytes(new Uint8Array(32).fill(0x11))
    .u32(0)
    .u32(0)
    .bytes(new Uint8Array(0))
    .u256(0n)
    .finish()
}

// A one-page WASM module with no imports whose run(i32, i32) -> i64
// returns effects whose state diff writes 32 bytes of 0x11 to local key
// 00 04. It copies the frame's input_index into the blob's bytes 2 to
// 9.
export function reservedKeyModule(): Uint8Array {
  return effectsModule(reservedKeyEffects(), [[2, FRAME_INPUT_INDEX_OFFSET]])
}

// A one-page WASM module with no imports whose run(i32, i32) -> i64
// copies each 8-byte word [blob offset, frame offset] from the input
// frame into the blob at BLOB_OFFSET, then returns BLOB_OFFSET << 32 |
// the blob's length.
function effectsModule(blob: Uint8Array, copies: [number, number][]): Uint8Array {
  // Each copy is i32.const dst; i32.const src; i64.load; i64.store.
  let body = [0x00]
  for (const [dst, src] of copies) {
    body = appendS64([...body, 0x41], BigInt(BLOB_OFFSET + dst))
    body = appendS64([...body, 0x41], BigInt(src))
    body = [...body, 0x29, 0x00, 0x00, 0x37, 0x00, 0x00]
  }
  body = appendS64([...body, 0x42], (BigInt(BLOB_OFFSET) << 32n) | BigInt(blob.length))
  body = [...body, 0x0b]

  let exports = wasmName([0x02], "memory")
  exports = wasmName([...exports, 0x02, 0x00], "run")
  exports = [...exports, 0x00, 0x00]
  const code = [...appendU32([0x01], body.length), ...body]
  let data = appendS64([0x01, 0x00, 0x41], BigInt(BLOB_OFFSET))
  data = appendU32([...data, 0x0b], blob.length)

  return Uint8Array.from([
    ...[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    ...wasmSection(1, [0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7e]),
    ...wasmSection(3, [0x01, 0x00]),
    ...wasmSection(5, [0x01, 0x00, 0x01]),
    ...wasmSection(7, exports),
    ...wasmSection(10, code),
    ...wasmSection(11, [...data, ...blob]),
  ])
}
