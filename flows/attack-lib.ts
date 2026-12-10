import assert from "node:assert/strict"
import { ZenoWriter, type ReceiptResult } from "zeno-client"
import {
  AccountBlockTemplate,
  Address,
  Hash,
  SETTLEMENT_ADDRESS,
  SettlementContract,
  TOKEN_ADDRESS,
  TokenStandard,
  ZNN_ZTS,
  settlement,
  type AccountBlock,
  type KeyPair,
} from "znn-typescript-sdk"
import { DOMAIN_ID, FUSE_QSR, keyPair, sendAndWait } from "../src/devnet.js"
import { ATTACK_ACCEPTED, ONE_ZNN, REFUSED_ELSEWHERE, ZNN_ASSET, docker, send, serviceContainer, step, type Ctx, type PauseScopeName } from "./lib.js"

const admin = keyPair("admin")
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

// Settlement's refusal texts (go-zenon vm/constants/errors.go).
export const FORBIDDEN_PARAMETER = "forbidden parameter"
export const ADDRESS_CANNOT_CALL = "address cannot call this method"
export const SUBMIT_PAUSED = "settlement submit paused"
export const RELAY_PAUSED = "settlement relay paused"
export const OUTBOX_PROCESSED = "settlement outbox message already processed"
export const TIME_CHALLENGE_NOT_DUE = "time challenge not due"
export const NOTHING_TO_WITHDRAW = "nothing to withdraw"

// The pillar services whose producer may generate Settlement's receive.
const PILLARS = ["pillar", "pillar2", "pillar3"]
const REASON_WAIT_MS = 30_000

export interface Refusal {
  hash: Hash
  receive: AccountBlock
  checkHeight: number
}

// One log15 logfmt line as key to value: a bare token or a quoted
// string, each with log15's escapeString escapes undone. quoted holds
// the keys whose value was quoted.
function logfmt(line: string): { values: Map<string, string>; quoted: Set<string> } {
  const values = new Map<string, string>()
  const quoted = new Set<string>()
  let i = 0
  while (i < line.length) {
    while (line[i] === " ") i++
    const eq = line.indexOf("=", i)
    if (eq < 0) break
    const key = line.slice(i, eq)
    i = eq + 1
    let raw = ""
    if (line[i] === '"') {
      quoted.add(key)
      for (i++; i < line.length && line[i] !== '"'; i++) {
        if (line[i] === "\\" && i + 1 < line.length) raw += line[i++]
        raw += line[i]
      }
      i++
    } else {
      const end = line.indexOf(" ", i)
      raw = line.slice(i, end < 0 ? line.length : end)
      i = end < 0 ? line.length : end
    }
    values.set(key, unescape(raw))
  }
  return { values, quoted }
}

const ESCAPES: Record<string, string> = { "\\": "\\", '"': '"', n: "\n", r: "\r", t: "\t" }

function unescape(raw: string): string {
  return raw.replace(/\\(.)/g, (whole, c: string) => ESCAPES[c] ?? whole)
}

// The returned-error of the pillar log line for this send whose
// identifier names this receive: the error text, null for "nil", or
// undefined when no such line is in the log text. Identical values
// from several lines count once; two different values throw.
export function parseRefusalReason(log: string, sendHash: string, receiveHash: string): string | null | undefined {
  const found = new Set<string | null>()
  for (const line of log.split("\n")) {
    if (!line.includes('msg="generated embedded-block"') || !line.includes(`send-block-hash=${sendHash}`)) continue
    const { values, quoted } = logfmt(line)
    if (values.get("send-block-hash") !== sendHash) continue
    if (!(values.get("identifier") ?? "").includes(`Hash:${receiveHash} `)) continue
    const returned = values.get("returned-error")
    if (returned === undefined) continue
    found.add(returned === "nil" && !quoted.has("returned-error") ? null : returned)
  }
  if (found.size > 1) {
    throw new Error(`the pillar logs give ${found.size} reasons for receive ${receiveHash} of send ${sendHash}: ${[...found].map((r) => r ?? "nil").join(" | ")}`)
  }
  return found.size === 0 ? undefined : [...found][0]
}

// Reads the reason a pillar logged for a refused Settlement receive
// from the three pillar containers' logs, polling for up to 30 s.
export async function refusalReason(sendHash: Hash, receiveHash: Hash): Promise<string | null> {
  const containers = await Promise.all(PILLARS.map((s) => serviceContainer(s)))
  const deadline = Date.now() + REASON_WAIT_MS
  for (;;) {
    const logs: string[] = []
    for (const id of containers) {
      // grep exits 1 when no line matches, which is no error here.
      logs.push(
        await docker("exec", id, "sh", "-c", 'grep -h -F -e "$1" /root/.znn/log/zenon*.log || [ $? -eq 1 ]', "grep", sendHash.toString()),
      )
    }
    const reason = parseRefusalReason(logs.join("\n"), sendHash.toString(), receiveHash.toString())
    if (reason !== undefined) return reason
    if (Date.now() >= deadline) throw new Error(`no pillar logged the receive ${receiveHash} of send ${sendHash}`)
    await sleep(1000)
  }
}

// JSON with each bigint, hash, address and token standard as a string
// and each byte buffer as hex.
export function json(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key: string, v: unknown) {
    const original = this[key]
    if (typeof original === "bigint") return original.toString()
    if (original instanceof Hash || original instanceof Address || original instanceof TokenStandard) return original.toString()
    if (original instanceof Uint8Array) return Buffer.from(original).toString("hex")
    return v
  })
}

// The reads an accepted attack's finding carries: domain 1's info,
// ZNN's asset info and the executor set.
async function evidence(ctx: Ctx): Promise<string> {
  const api = ctx.zenon.embedded.settlement
  return json({
    domain: await api.getDomainInfo(DOMAIN_ID),
    znn: await api.getAssetInfo(DOMAIN_ID, ZNN_ASSET),
    executors: (await api.getExecutorSet()).list,
  })
}

function finding(label: string, what: string, before: string, after: string): string {
  return `${ATTACK_ACCEPTED} ${label}: ${what}; before ${before}; after ${after}`
}

// The confirmed receive of a send, read in full.
export async function receiveOf(ctx: Ctx, sendHash: Hash): Promise<AccountBlock> {
  const sent = await ctx.zenon.ledger.getAccountBlockByHash(sendHash)
  const paired = sent?.pairedAccountBlock
  if (paired === undefined) throw new Error(`send ${sendHash} has no receive`)
  const receive = await ctx.zenon.ledger.getAccountBlockByHash(paired.hash)
  if (receive === null) throw new Error(`the node holds no receive ${paired.hash} of send ${sendHash}`)
  return receive
}

// Sends the attack and requires Settlement to refuse its receive with
// exactly reason, as the producing pillar logged it, and to refund the
// sent amount, and nothing else. An accepted send is a finding unless
// legitimate, asked only then with the check height, explains it; the
// result is then null.
export async function expectRefused(
  ctx: Ctx,
  kp: KeyPair,
  tx: AccountBlockTemplate,
  reason: string,
  label: string,
  legitimate?: (checkHeight: number) => Promise<string | undefined>,
): Promise<Refusal | null> {
  return step(label, async () => {
    const before = await evidence(ctx)
    const sent = await sendAndWait(kp, tx)
    const receive = await receiveOf(ctx, sent.hash)
    const checkHeight = receive.momentumAcknowledged.height
    if (sent.accepted) {
      const explanation = legitimate === undefined ? undefined : await legitimate(checkHeight)
      if (explanation !== undefined) {
        console.log(`ok ${label}: accepted, expected: ${explanation}`)
        return null
      }
      const what = `Settlement accepted send ${sent.hash} in receive ${receive.hash} at check height ${checkHeight}`
      throw new Error(finding(label, what, before, await evidence(ctx)))
    }
    const got = await refusalReason(sent.hash, receive.hash)
    if (got !== reason) throw new Error(`${REFUSED_ELSEWHERE} ${label}: want ${reason}, got ${got ?? "nil"}`)

    const amount = BigInt((tx.amount ?? 0).toString())
    const descendants = receive.descendantBlocks ?? []
    if (amount > 0n) {
      const [refund, ...rest] = descendants
      assert.ok(refund !== undefined && rest.length === 0, `refused receive ${receive.hash} has ${descendants.length} descendants, want the refund`)
      assert.equal(refund.toAddress.toString(), kp.address.toString(), "refund recipient")
      assert.equal(refund.tokenStandard.toString(), tx.tokenStandard.toString(), "refund token")
      assert.equal(BigInt(refund.amount.toString()), amount, "refund amount")
    } else {
      assert.equal(descendants.length, 0, `refused receive ${receive.hash} of a send without value has descendants`)
    }
    console.log(`ok ${label}: refused at check height ${checkHeight} with ${reason}`)
    return { hash: sent.hash, receive, checkHeight }
  })
}

// Prepares the attack once and publishes it once, retrying only a
// failed fetch, and requires the node to refuse it with reason and to
// hold no block with its hash.
export async function publishRefused(ctx: Ctx, kp: KeyPair, tx: AccountBlockTemplate, reason: string, label: string): Promise<void> {
  await step(label, async () => {
    const before = await evidence(ctx)
    let error: unknown
    let hash: Hash | undefined
    try {
      const prepared = await ctx.zenon.prepareBlock(tx, kp)
      hash = prepared.hash
      const deadline = Date.now() + 120_000
      for (;;) {
        try {
          await ctx.zenon.ledger.publishRawTransaction(prepared)
          break
        } catch (e) {
          if (!message(e).includes("fetch failed") || Date.now() >= deadline) {
            error = e
            break
          }
          await sleep(1000)
        }
      }
    } catch (e) {
      error = e
    }
    const held = hash === undefined ? null : await ctx.zenon.ledger.getAccountBlockByHash(hash)
    if (error === undefined || held !== null) {
      throw new Error(finding(label, `the node published send ${hash}`, before, await evidence(ctx)))
    }
    if (!message(error).includes(reason)) throw new Error(`${REFUSED_ELSEWHERE} ${label}: want ${reason}, got ${message(error)}`)
    console.log(`ok ${label}: the node refused the publish with ${reason}`)
  })
}

// Throws ATTACK_ACCEPTED when the receipt's status is not the one the
// attack must end in.
export function expectAttackStatus(r: ReceiptResult, status: string, label: string): void {
  if (r.receipt.status === status) return
  throw new Error(
    `${ATTACK_ACCEPTED} ${label}: receipt of ${r.sendHash} at ${r.tag} in batch ${r.batchId} has status ${r.receipt.status}, want ${status}; receipt ${json(r)}`,
  )
}

// Fuses FUSE_QSR from admin to the address when it holds less.
export async function fuseIfLow(ctx: Ctx, address: Address, label: string): Promise<void> {
  if ((await ctx.zenon.embedded.plasma.get(address)).qsrAmount >= FUSE_QSR) return
  await send(admin, ctx.zenon.embedded.plasma.fuse(address, FUSE_QSR))
  console.log(`ok fused 10,000 QSR for ${label}`)
}

// Lifts domain 1's pause of the scope while it is in force. unsure: a
// pause send of the caller's failed, so its receive may still land;
// the lift is then sent whatever the state reads, and admin's account
// chain orders it after that send. Returns whether it sent a lift.
export async function liftDomainPause(ctx: Ctx, scope: PauseScopeName, unsure: boolean): Promise<boolean> {
  const api = ctx.zenon.embedded.settlement
  const paused = async () => {
    const d = (await api.getPauseState()).domains.find((x) => x.domainId === DOMAIN_ID)
    return (scope === "submit" ? d?.submitPaused : d?.relayPaused) ?? false
  }
  if (!(await paused()) && !unsure) return false
  await send(admin, domainPause(ctx, scope, false), unsure ? "either" : true)
  if (await paused()) throw new Error(`domain ${DOMAIN_ID}'s ${scope} pause is still in force after the lift`)
  console.log(`ok cleanup: domain ${DOMAIN_ID}'s ${scope} pause lifted`)
  return true
}

export function domainPause(ctx: Ctx, scope: PauseScopeName, active: boolean): AccountBlockTemplate {
  const s = scope === "submit" ? settlement.PauseScope.PAUSE_SUBMIT : settlement.PauseScope.PAUSE_RELAY
  return ctx.zenon.embedded.settlement.pause(DOMAIN_ID, false, s, active)
}

export interface CommitmentFields {
  domainId: number
  batchId: bigint
  firstInputSeq: bigint
  lastInputSeq: bigint
  preStateRoot: Hash
  daMode: number
  executor: Address
}

// A 263-byte protocol_version 2 commitment with these fields, zero
// post-state, receipt, outbox and DA roots, submittedAtHeight 0, an
// empty asset-flow summary, feeTotal 0 and empty proofData
// (znn-typescript-sdk src/settlement/commitment.ts).
export function batchCommitment(f: CommitmentFields): Uint8Array {
  const zero = new Uint8Array(32)
  return new ZenoWriter()
    .u16(2)
    .u16(1)
    .u16(1)
    .u32(f.domainId)
    .u64(f.batchId)
    .u64(f.firstInputSeq)
    .u64(f.lastInputSeq)
    .bytes32(f.preStateRoot.getBytes())
    .bytes32(zero)
    .bytes32(zero)
    .bytes32(zero)
    .bytes32(zero)
    .u8(f.daMode)
    .address(f.executor.getBytes())
    .u64(0n)
    .u32(0)
    .u256(0n)
    .u32(0)
    .finish()
}

// SubmitBatch with the commitment, built without an SDK builder.
export function submitBatchTx(commitment: Uint8Array): AccountBlockTemplate {
  return AccountBlockTemplate.callContract(
    SETTLEMENT_ADDRESS,
    ZNN_ZTS,
    0n,
    SettlementContract.abi.encodeFunctionData("SubmitBatch", [commitment]),
  )
}

export interface WithdrawalFields {
  sourceContract: Uint8Array
  inputIndex: bigint
  outboxIndex: number
  recipient: Address
  assetId: Hash
  amount: bigint
}

// The 133-byte kind 1 outbox message: source_contract, input_index,
// outbox_index, kind 1, recipient, asset_id, amount and an empty
// payload (go-zenon settlement.go decodeOutboxMessage).
export function withdrawalMessage(f: WithdrawalFields): Uint8Array {
  return new ZenoWriter()
    .bytes32(f.sourceContract)
    .u64(f.inputIndex)
    .u32(f.outboxIndex)
    .u8(1)
    .address(f.recipient.getBytes())
    .bytes32(f.assetId.getBytes())
    .u256(f.amount)
    .bytes(new Uint8Array())
    .finish()
}

// A proof Settlement still parses that folds to another root: the first
// sibling's last byte flipped, or one appended step (side 0, zero
// sibling) when the proof has none.
export function corruptProof(proof: Uint8Array): Uint8Array {
  const out = Buffer.from(proof)
  const count = out.readUInt32BE(0)
  if (count > 0) {
    out[4 + 32] ^= 0xff
    return out
  }
  const grown = Buffer.concat([out, Buffer.alloc(33)])
  grown.writeUInt32BE(1, 0)
  return grown
}

// The asset's entry of a batch's asset-flow summary (u32 count, then
// asset(32) || depositCredit(u256) || withdrawalDebit(u256)), zeros
// when the asset has none.
export function assetFlow(summary: Uint8Array, asset: Hash): { depositCredit: bigint; withdrawalDebit: bigint } {
  const b = Buffer.from(summary)
  const count = b.readUInt32BE(0)
  const want = Buffer.from(asset.getBytes())
  for (let i = 0; i < count; i++) {
    const at = 4 + 96 * i
    if (!b.subarray(at, at + 32).equals(want)) continue
    const u256 = (from: number) => BigInt(`0x${b.subarray(from, from + 32).toString("hex")}`)
    return { depositCredit: u256(at + 32), withdrawalDebit: u256(at + 64) }
  }
  return { depositCredit: 0n, withdrawalDebit: 0n }
}

// A CallL2 of 1 ZNN at input gas maxInputGas, the limit, with a payload
// one byte over maxCallPayload, so only the payload exceeds a limit.
export function payloadOverLimitCall(target: Hash, maxInputGas: bigint, maxCallPayload: number): AccountBlockTemplate {
  const data = SettlementContract.abi.encodeFunctionData("CallL2", [DOMAIN_ID, target.getBytes(), maxInputGas, new Uint8Array(maxCallPayload + 1)])
  return AccountBlockTemplate.callContract(SETTLEMENT_ADDRESS, ZNN_ZTS, ONE_ZNN, data)
}

export interface SettlementSend {
  toAddress: { toString(): string }
  tokenStandard: { toString(): string }
  amount: bigint | { toString(): string }
  data?: Uint8Array | null
}

// Checks Settlement's sends in a window that released count withdrawals
// of amount ZNN to recipient: exactly count sends to recipient, each
// that amount of ZNN with no data, and every other send a fee burn to
// the Token contract. One message per difference.
export function releaseSendFailures(sends: SettlementSend[], recipient: Address, amount: bigint, count: number): string[] {
  const failures: string[] = []
  const releases = sends.filter((s) => s.toAddress.toString() === recipient.toString())
  if (releases.length !== count) failures.push(`Settlement sent ${releases.length} releases to the recipient, want ${count}`)
  for (const s of releases) {
    const value = BigInt(s.amount.toString())
    const bytes = (s.data ?? new Uint8Array()).length
    if (s.tokenStandard.toString() !== ZNN_ZTS.toString() || value !== amount || bytes !== 0) {
      failures.push(`Settlement's release to the recipient is ${value} ${s.tokenStandard} with ${bytes} data bytes, want ${amount} ${ZNN_ZTS} with none`)
    }
  }
  for (const s of sends) {
    const to = s.toAddress.toString()
    if (to === recipient.toString() || to === TOKEN_ADDRESS.toString()) continue
    failures.push(`Settlement sent ${BigInt(s.amount.toString())} ${s.tokenStandard} to ${to}, neither a release to the recipient nor a fee burn`)
  }
  return failures
}

// Runs body, a send from a replacement executor's account, only while
// that executor's container is stopped, so the two cannot collide on
// the account chain.
export async function whileStopped<T>(service: string, running: (service: string) => Promise<boolean>, body: () => Promise<T>): Promise<T> {
  if (await running(service)) throw new Error(`${service} is running; this flow sends from its account only while it is stopped`)
  return body()
}
