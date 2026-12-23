import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import { GatewayClient, GatewayVerificationError, l1Caller, parseInterface, type ReadAnswer, type ReceiptResult, type RootChecked, type SettlementSource } from "zeno-client"
import { Address, BlockTypeEnum, Hash, SettlementContract, TOKEN_ADDRESS, TokenStandard, Zenon, ZNN_ZTS, settlement, type AccountBlockTemplate, type Client, type KeyPair } from "znn-typescript-sdk"
import { CONFIRMATION_DEPTH } from "../src/devnet.js"
import {
  ATTACK_ACCEPTED,
  REFUSED_ELSEWHERE,
  ZNN_ASSET,
  assertNoRestart,
  isAttackAccepted,
  batchNumber,
  containerLog,
  executorMark,
  expectDeposited,
  liftSubmitPause,
  otherPillars,
  pairInOneMomentum,
  pauseSettableAt,
  proposerPrimary,
  registerRelay,
  relay,
  relayTemplate,
  release,
  sendInOrder,
  startExecutor,
  supervisorLog,
  track,
  verified,
  waitPauseSettable,
  user,
  waitRound,
  type Ctx,
  type Member,
  type Vault,
  submitsAbove,
  confirmedBlock,
  sendsAbove,
  updateAt,
  unreceivedFrom,
  waitConfirmed,
  confirmHeld,
} from "../flows/lib.js"

const id = "11".repeat(32)
const ctx = {
  zenon: {
    embedded: {
      settlement: {
        isOutboxProcessed: async () => true,
        getReleaseQueue: async () => ({ list: [] }),
        getAssetInfo: async () => ({ totalReleased: 1_009n }),
      },
    },
  } as unknown as Zenon,
} as Ctx

test("release rejects when totalReleased grew by less than the payout", async () => {
  await assert.rejects(release(ctx, "w", id, 10n, 1_000n), /totalReleased grew by less than 10/)
})

test("relay rejects a withdrawal released before the baseline was read", async () => {
  await assert.rejects(relay(ctx, "w", id), /released before the flow read totalReleased/)
})

test("track rejects a bundle field that is not a hex string", async () => {
  const receipts = [
    { tag: "pending", verified: false, batchId: 7n, receipt: { status: "ok" } },
    { tag: "latest", verified: true, batchId: 7n, receipt: { status: "ok" } },
  ]
  const trackCtx = {
    zenon: {
      embedded: { settlement: { getBatch: async () => ({ daHash: "ab".repeat(32) }) } },
    },
    gateway: {
      verifyReceipt: async () => true,
      getReceipt: async () => ({ unverified: receipts.shift() ?? receipts[0] }),
      getBundle: async () => ({ bundle: { length: 1e12 } }),
    },
  } as unknown as Ctx
  const tracked = track(trackCtx, "send", "cd".repeat(32) as unknown as Parameters<typeof track>[2], () => {})
  await tracked.at("pending")
  await assert.rejects(tracked.at("latest"), /bundle is not hex/)
})

test("batchNumber passes a safe batch id and refuses a larger one", () => {
  assert.equal(batchNumber(7n), 7)
  assert.equal(batchNumber(BigInt(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER)
  assert.throws(() => batchNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n), /node's RPC cannot read/)
})

const answer = { domainId: 1, batchId: 4n, postStateRoot: "cc".repeat(32), view: "storage", unproven: null }

test("verified returns the result of a read proven against Settlement's root", () => {
  const read: RootChecked<ReadAnswer<{ present: boolean }>> = {
    ...answer,
    result: { present: true },
    check: { proofs: 1, pathsChecked: true, rootChecked: true },
  }
  assert.deepEqual(verified(read, 1), { present: true })
})

test("verified refuses a read whose root is the gateway's", () => {
  const read: RootChecked<ReadAnswer<{ present: boolean }>> = {
    unverified: { ...answer, result: { present: true } },
    check: { proofs: 1, pathsChecked: true, rootChecked: false },
  }
  assert.throws(() => verified(read, 1), /read not verified/)
})

test("verified refuses a proven read with another proof count", () => {
  const read: RootChecked<ReadAnswer<{ present: boolean }>> = {
    ...answer,
    result: { present: true },
    check: { proofs: 2, pathsChecked: true, rootChecked: true },
  }
  assert.throws(() => verified(read, 1), /proofs 2 \(want 1\)/)
})

test("relayTemplate refuses an outbox proof not checked against Settlement's root", async () => {
  const proofCtx = {
    gateway: {
      getOutboxProof: async () => ({
        outboxId: id,
        unverified: { domainId: 1, batchId: 5n, outboxRoot: "", message: "", inclusionProof: "", decoded: {} },
        check: { rootChecked: false },
      }),
    },
  } as unknown as Ctx
  await assert.rejects(relayTemplate(proofCtx, id), /not checked against Settlement's root/)
})

// A kind 1 outbox withdrawal message in the layout
// settlement.decodeOutboxWithdrawal reads, with outbox index 0.
function withdrawalMessage(inputIndex: bigint): Buffer {
  const m = Buffer.alloc(133)
  m.fill(0xaa, 0, 32) // source contract
  m.writeBigUInt64BE(inputIndex, 32)
  m.writeUInt32BE(0, 40) // outbox index
  m[44] = 1 // kind: withdrawal
  m.fill(0x00, 45, 65) // recipient, a user address
  Buffer.from(ZNN_ASSET.getBytes()).copy(m, 65)
  m.writeBigUInt64BE(10n, 121) // the low bytes of the 32-byte amount
  m.writeUInt32BE(0, 129) // payload length
  return m
}

const ZERO_STEP_PROOF = "00000000"
const BATCH = 5n
const idA = settlement.outboxId(1, BATCH, 0n, 0).toString()
const idB = settlement.outboxId(1, BATCH, 1n, 0).toString()
const messageB = withdrawalMessage(1n)
const rootB = settlement.outboxProofRoot(messageB, Buffer.from(ZERO_STEP_PROOF, "hex")).toString()

// A ctx whose node holds root (rootB unless given) as batch 5's outbox
// root, and whose relayMessage returns its arguments.
function relayCtx(gateway: unknown, root = rootB): Ctx {
  return {
    gateway,
    zenon: {
      embedded: {
        settlement: {
          getBatch: async () => ({ outboxRoot: Hash.parse(root) }),
          relayMessage: (...args: unknown[]) => ({ relayMessage: args }),
        },
      },
    },
  } as unknown as Ctx
}

// A gateway whose checked outbox proof carries message B and a decoded
// copy that names message A (input index 0).
const provenB = relayCtx({
  getOutboxProof: async (outboxId: string) => ({
    domainId: 1,
    batchId: BATCH,
    outboxId,
    outboxRoot: rootB,
    message: messageB.toString("hex"),
    inclusionProof: ZERO_STEP_PROOF,
    decoded: { outboxId: idA, inputIndex: 0n, outboxIndex: 0, kind: "L1_WITHDRAWAL" },
    finalized: true,
    processedOutbox: false,
    check: { rootChecked: true },
  }),
})

test("relayTemplate rejects a proven message whose id is not the one asked for", async () => {
  await assert.rejects(relayTemplate(provenB, idA), /outbox id rebuilt from the proven message/)
})

test("relayTemplate returns the relay for the proven message", async () => {
  const { tx, batchId } = await relayTemplate(provenB, idB)
  assert.equal(batchId, BATCH)
  assert.deepEqual(tx, { relayMessage: [1, BATCH, messageB, Buffer.from(ZERO_STEP_PROOF, "hex")] })
})

// A kind 2 outbox burn message of 200 ZNN from a contract, with
// outbox index 0.
function burnMessage(inputIndex: bigint): Buffer {
  const m = Buffer.alloc(113)
  m.fill(0xbb, 0, 32) // source contract
  m.writeBigUInt64BE(inputIndex, 32)
  m.writeUInt32BE(0, 40) // outbox index
  m[44] = 2 // kind: burn
  Buffer.from(ZNN_ASSET.getBytes()).copy(m, 45)
  m.writeBigUInt64BE(200n, 101) // the low bytes of the 32-byte amount
  m.writeUInt32BE(0, 109) // payload length
  return m
}

test("relayTemplate returns the relay for a proven burn message", async () => {
  const message = burnMessage(3n)
  const id = settlement.outboxId(1, BATCH, 3n, 0).toString()
  const root = settlement.outboxProofRoot(message, Buffer.from(ZERO_STEP_PROOF, "hex")).toString()
  const proven = relayCtx(
    {
      getOutboxProof: async (outboxId: string) => ({
        domainId: 1,
        batchId: BATCH,
        outboxId,
        outboxRoot: root,
        message: message.toString("hex"),
        inclusionProof: ZERO_STEP_PROOF,
        decoded: { outboxId: id, inputIndex: 3n, outboxIndex: 0, kind: "L1_BURN" },
        finalized: true,
        processedOutbox: false,
        check: { rootChecked: true },
      }),
    },
    root,
  )
  const { tx, batchId } = await relayTemplate(proven, id)
  assert.equal(batchId, BATCH)
  assert.deepEqual(tx, { relayMessage: [1, BATCH, message, Buffer.from(ZERO_STEP_PROOF, "hex")] })
})

test("relayTemplate refuses a proven burn message that carries a payload", async () => {
  const message = Buffer.concat([burnMessage(3n).subarray(0, 109), Buffer.from("0000000101", "hex")])
  const id = settlement.outboxId(1, BATCH, 3n, 0).toString()
  const root = settlement.outboxProofRoot(message, Buffer.from(ZERO_STEP_PROOF, "hex")).toString()
  const proven = relayCtx(
    {
      getOutboxProof: async (outboxId: string) => ({
        domainId: 1,
        batchId: BATCH,
        outboxId,
        outboxRoot: root,
        message: message.toString("hex"),
        inclusionProof: ZERO_STEP_PROOF,
        decoded: {},
        finalized: true,
        processedOutbox: false,
        check: { rootChecked: true },
      }),
    },
    root,
  )
  await assert.rejects(relayTemplate(proven, id), /an L1 burn must carry an empty payload/)
})

test("relay names the outbox id it rebuilds from the proven message", async () => {
  const flowCtx = {
    ...provenB,
    zenon: {
      embedded: {
        settlement: {
          ...(provenB.zenon.embedded.settlement as object),
          getAssetInfo: async () => ({ totalReleased: 0n }),
          isOutboxProcessed: async () => false,
        },
      },
    },
  } as unknown as Ctx
  await assert.rejects(relay(flowCtx, "w", idA), (e: unknown) => {
    assert.ok(e instanceof Error)
    assert.ok(e.message.startsWith(`w: outbox ${idA} rebuilt from the proven message and its root matches Settlement's: `), e.message)
    return true
  })
})

test("relayTemplate rejects a proof whose message does not fold to Settlement's outbox root", async () => {
  const other = relayCtx({
    getOutboxProof: async (outboxId: string) => ({
      domainId: 1,
      batchId: BATCH,
      outboxId,
      outboxRoot: "ee".repeat(32),
      message: messageB.toString("hex"),
      inclusionProof: ZERO_STEP_PROOF,
      decoded: {},
      finalized: true,
      processedOutbox: false,
      check: { rootChecked: true },
    }),
  })
  await assert.rejects(relayTemplate(other, idB), /outbox root rebuilt from the proof/)
})

test("relayTemplate fails against a gateway that serves another message for the id", async () => {
  const fakeRpc = {
    sendRequest: async (method: string, params: unknown[]) => {
      assert.equal(method, "zeno_getOutboxProof")
      assert.deepEqual(params, [idA])
      return {
        domainId: 1,
        batchId: "5",
        outboxRoot: rootB,
        message: messageB.toString("hex"),
        inclusionProof: ZERO_STEP_PROOF,
        decoded: {
          outboxId: idB,
          sourceContract: "aa".repeat(32),
          inputIndex: "1",
          outboxIndex: 0,
          kind: "L1_WITHDRAWAL",
          targetContract: null,
          recipient: "z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
          assetId: ZNN_ASSET.toString(),
          amount: "10",
          payload: "",
        },
      }
    },
  } as unknown as Client
  const unread = async (): Promise<never> => {
    throw new Error("the settlement source is not read")
  }
  const fakeSource: SettlementSource = {
    height: unread,
    batch: unread,
    nextBatchId: unread,
    runtimeKind: unread,
    processedOutbox: unread,
  }
  const gateway = new GatewayClient(fakeRpc, { settlement: fakeSource })
  await assert.rejects(relayTemplate(relayCtx(gateway), idA), (e: unknown) => {
    assert.ok(e instanceof GatewayVerificationError, String(e))
    assert.equal(e.check, "outbox id")
    return true
  })
})

// Mocks the node behind sendAndWait: the send is published, received
// and confirmed with the given result.
function nodeSends(t: TestContext, accepted: boolean): void {
  const sendHash = Hash.parse("aa".repeat(32))
  const receiveHash = Hash.parse("bb".repeat(32))
  const data = Buffer.alloc(8)
  data.writeBigUInt64BE(accepted ? 1n : 2n)
  const zenon = {
    prepareBlock: async () => ({ hash: sendHash }),
    ledger: {
      publishRawTransaction: async () => {},
      getAccountBlockByHash: async (hash: Hash) =>
        hash.toString() === sendHash.toString()
          ? { pairedAccountBlock: { hash: receiveHash } }
          : { confirmationDetail: { momentumHeight: 7 }, data },
    },
  }
  t.mock.method(Zenon, "getInstance", () => zenon)
}

function outboxCtx(processed: () => boolean): Ctx {
  return {
    zenon: { embedded: { settlement: { isOutboxProcessed: async () => processed() } } },
  } as unknown as Ctx
}

const relayTx = {} as AccountBlockTemplate

test("relay fails when its accepted relay left the outbox unprocessed", async (t) => {
  nodeSends(t, true)
  await assert.rejects(
    registerRelay(outboxCtx(() => false), "w", idB, relayTx),
    new RegExp(`RelayMessage was accepted but the outbox ${idB} is not processed`),
  )
})

test("relay passes when its accepted relay left the outbox processed", async (t) => {
  nodeSends(t, true)
  let reads = 0
  await registerRelay(outboxCtx(() => reads++ > 0), "w", idB, relayTx)
  assert.equal(reads, 2)
})

test("relay passes when another sender's relay beat its refused one", async (t) => {
  nodeSends(t, false)
  let reads = 0
  await registerRelay(outboxCtx(() => reads++ > 0), "w", idB, relayTx)
})

test("relay fails when its relay was refused and the outbox is unprocessed", async (t) => {
  nodeSends(t, false)
  await assert.rejects(registerRelay(outboxCtx(() => false), "w", idB, relayTx), /RelayMessage was rejected/)
})

// Runs pairInOneMomentum over sends whose confirmation heights come
// from the given list, two per pair.
async function pairsAt(heights: number[]) {
  let next = 0
  const sendPair = async (): Promise<[number, number]> => [next++, next++]
  return pairInOneMomentum(sendPair, async (sent) => heights[sent])
}

test("pairInOneMomentum stops at the first pair in one momentum", async () => {
  const { sent, pair } = await pairsAt([10, 11, 12, 12, 13, 13])
  assert.deepEqual(sent, [0, 1, 2, 3])
  assert.deepEqual(pair, [2, 3])
})

test("pairInOneMomentum fails after three split pairs", async () => {
  await assert.rejects(
    pairsAt([10, 11, 12, 13, 14, 15, 16, 16]),
    { message: "no pair landed in one momentum in 3 attempts; the tie-break was not exercised" },
  )
})

// Runs startExecutor against a docker stub on PATH whose logs print the
// given enforcement line and one started worker.
async function startWith(enforcement: string): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "devnet-lib-"))
  const docker = path.join(dir, "docker")
  writeFileSync(
    docker,
    `#!/bin/sh
case "$1" in
  inspect) echo 2026-01-01T00:00:00Z ;;
  logs)
    echo "supervisor: enforcement: ${enforcement}" >&2
    echo "supervisor: domain 1 worker started: pid 42, uid 1001, limits on" >&2 ;;
esac
`,
  )
  chmodSync(docker, 0o755)
  const was = process.env.PATH
  process.env.PATH = `${dir}${path.delimiter}${was}`
  try {
    await startExecutor("exec-1")
  } finally {
    process.env.PATH = was
    rmSync(dir, { recursive: true, force: true })
  }
}

test("startExecutor accepts full isolation with network namespaces", async () => {
  await startWith("limits on, uids on, netns on")
})

test("startExecutor refuses an executor without network namespaces", async () => {
  await assert.rejects(startWith("limits on, uids on, netns off"), /want limits on, uids on, netns on/)
})

// Runs fn with a docker stub on PATH whose logs print the given lines
// to stderr, as the executor's supervisor writes them.
async function withDockerLogs<T>(lines: string[], fn: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "devnet-lib-"))
  const docker = path.join(dir, "docker")
  writeFileSync(docker, `#!/bin/sh
case "$1" in
  inspect) echo 2026-01-01T00:00:00Z ;;
  logs) cat >&2 <<'LOG'
${lines.join("\n")}
LOG
  ;;
esac
`)
  chmodSync(docker, 0o755)
  const was = process.env.PATH
  process.env.PATH = `${dir}${path.delimiter}${was}`
  try {
    return await fn()
  } finally {
    process.env.PATH = was
    rmSync(dir, { recursive: true, force: true })
  }
}

const enforcementLine = "2026/12/17 12:00:00 supervisor: enforcement: limits on, uids on, netns on"
const startedLine = (pid: number) => `2026/12/17 12:00:01 supervisor: domain 1 worker started: pid ${pid}, uid 10001, limits on`

test("supervisorLog reads a killed worker's restart as two runs", async () => {
  const log = await withDockerLogs(
    [
      enforcementLine,
      startedLine(42),
      "2026/12/17 12:01:00 supervisor: domain 1 attempt ended (signal killed); restarting in 1s",
      startedLine(57),
    ],
    () => supervisorLog("exec-1"),
  )
  assert.deepEqual(log, {
    enforcement: "limits on, uids on, netns on",
    runs: [
      { pid: 42, started: "pid 42, uid 10001, limits on", ended: "attempt ended (signal killed); restarting in 1s" },
      { pid: 57, started: "pid 57, uid 10001, limits on", ended: undefined },
    ],
  })
})

test("supervisorLog reads a worker waiting in restart backoff as ended", async () => {
  const log = await withDockerLogs(
    [enforcementLine, startedLine(42), "2026/12/17 12:01:00 supervisor: domain 1 attempt ended (exit status 2); restarting in 4s"],
    () => supervisorLog("exec-1"),
  )
  assert.equal(log.runs.length, 1)
  assert.equal(log.runs[0].ended, "attempt ended (exit status 2); restarting in 4s")
})

test("supervisorLog ends a run at a HALTED or CONFIG_ERROR line", async () => {
  const log = await withDockerLogs(
    [
      startedLine(42),
      "2026/12/17 12:01:00 supervisor: domain 1 HALTED: crash loop after 5 failures without progress (last: signal killed)",
      startedLine(57),
      "2026/12/17 12:02:00 supervisor: domain 1 CONFIG_ERROR: configuration rejected (exit status 78)",
    ],
    () => supervisorLog("exec-1"),
  )
  assert.deepEqual(
    log.runs.map((r) => r.ended),
    ["HALTED: crash loop after 5 failures without progress (last: signal killed)", "CONFIG_ERROR: configuration rejected (exit status 78)"],
  )
})

test("supervisorLog ignores another domain's lines and an end before any start", async () => {
  const log = await withDockerLogs(
    [
      "2026/12/17 12:00:00 supervisor: domain 1 attempt ended (signal killed); restarting in 1s",
      startedLine(42),
      "2026/12/17 12:01:00 supervisor: domain 2 attempt ended (signal killed); restarting in 1s",
    ],
    () => supervisorLog("exec-1"),
  )
  assert.deepEqual(log.runs, [{ pid: 42, started: "pid 42, uid 10001, limits on", ended: undefined }])
})

// A docker stub on PATH whose inspect prints the container's start time
// and whose logs print the supervisor lines, both read from files the
// test rewrites between calls.
function mutableDocker(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "devnet-lib-"))
  const docker = path.join(dir, "docker")
  writeFileSync(docker, `#!/bin/sh
case "$1" in
  inspect) cat "${dir}/startedAt" ;;
  logs) cat "${dir}/log" >&2 ;;
esac
`)
  chmodSync(docker, 0o755)
  const set = (startedAt: string, lines: string[]) => {
    writeFileSync(path.join(dir, "startedAt"), `${startedAt}\n`)
    writeFileSync(path.join(dir, "log"), `${lines.join("\n")}\n`)
  }
  const was = process.env.PATH
  process.env.PATH = `${dir}${path.delimiter}${was}`
  t.after(() => {
    process.env.PATH = was
    rmSync(dir, { recursive: true, force: true })
  })
  return set
}

const T0 = "2026-12-17T12:00:00Z"

test("assertNoRestart passes while the same worker runs in the same container", async (t) => {
  const set = mutableDocker(t)
  set(T0, [enforcementLine, startedLine(42)])
  const mark = await executorMark("exec-1")
  assert.deepEqual(mark, { startedAt: T0, runs: 1 })
  set(T0, [enforcementLine, startedLine(42), "2026/12/17 12:05:00 supervisor: domain 1 submitted batch 7"])
  await assertNoRestart("exec-1", mark, "after the raise")
})

test("assertNoRestart fails when the container restarted", async (t) => {
  const set = mutableDocker(t)
  set(T0, [enforcementLine, startedLine(42)])
  const mark = await executorMark("exec-1")
  set("2026-12-17T12:10:00Z", [enforcementLine, startedLine(42)])
  await assert.rejects(assertNoRestart("exec-1", mark, "after the raise"), /after the raise: the executor container restarted/)
})

test("assertNoRestart fails when a worker attempt ended and waits in backoff", async (t) => {
  const set = mutableDocker(t)
  set(T0, [enforcementLine, startedLine(42)])
  const mark = await executorMark("exec-1")
  set(T0, [enforcementLine, startedLine(42), "2026/12/17 12:01:00 supervisor: domain 1 attempt ended (exit status 2); restarting in 4s"])
  await assert.rejects(assertNoRestart("exec-1", mark, "after the raise"), /attempt ended \(exit status 2\); restarting in 4s/)
})

test("assertNoRestart fails when a new worker started", async (t) => {
  const set = mutableDocker(t)
  set(T0, [enforcementLine, startedLine(42)])
  const mark = await executorMark("exec-1")
  set(T0, [
    enforcementLine,
    startedLine(42),
    "2026/12/17 12:01:00 supervisor: domain 1 attempt ended (signal killed); restarting in 1s",
    startedLine(57),
  ])
  await assert.rejects(assertNoRestart("exec-1", mark, "after the raise"), /worker runs since the mark: 1, want 0/)
})

test("assertNoRestart fails when the supervisor halted the domain", async (t) => {
  const set = mutableDocker(t)
  set(T0, [enforcementLine, startedLine(42)])
  const mark = await executorMark("exec-1")
  set(T0, [enforcementLine, startedLine(42), "2026/12/17 12:01:00 supervisor: domain 1 HALTED: crash loop after 5 failures without progress"])
  await assert.rejects(assertNoRestart("exec-1", mark, "after the raise"), /HALTED: crash loop/)
})

test("assertNoRestart fails when no worker ran since the container started", async (t) => {
  const set = mutableDocker(t)
  set(T0, [enforcementLine])
  const mark = await executorMark("exec-1")
  await assert.rejects(assertNoRestart("exec-1", mark, "after the raise"), /after the raise: no worker ran/)
})

test("pauseSettableAt is null while a covering state is in force", () => {
  assert.equal(pauseSettableAt([{ paused: true, endHeight: 920 }]), null)
  assert.equal(pauseSettableAt([{ paused: false, endHeight: 0 }, { paused: true, endHeight: 920 }]), null)
})

test("pauseSettableAt counts the cooldown from a lift", () => {
  assert.equal(pauseSettableAt([{ paused: false, endHeight: 1_000 }]), 1_060)
})

test("pauseSettableAt is 0 for states never set", () => {
  assert.equal(pauseSettableAt([{ paused: false, endHeight: 0 }]), 0)
  assert.equal(pauseSettableAt([{ paused: false, endHeight: 0 }, { paused: false, endHeight: 0 }]), 0)
  assert.equal(pauseSettableAt([]), 0)
})

test("pauseSettableAt takes the later end over the global and domain states", () => {
  assert.equal(pauseSettableAt([{ paused: false, endHeight: 1_000 }, { paused: false, endHeight: 1_200 }]), 1_260)
  assert.equal(pauseSettableAt([{ paused: false, endHeight: 1_200 }, { paused: false, endHeight: 0 }]), 1_260)
})

test("pauseSettableAt counts a lapsed pause's cooldown from its set height plus 420", () => {
  const set = 500
  assert.equal(pauseSettableAt([{ paused: false, endHeight: set + 420 }]), set + 420 + 60)
})

// A context whose node reports the given pause state and frontier.
function pauseCtx(
  global: { relayPaused: boolean; relayEndHeight: number },
  domain: { relayPaused: boolean; relayEndHeight: number },
  frontier: number,
): Ctx {
  const scope = (s: { relayPaused: boolean; relayEndHeight: number }) => ({ submitPaused: false, submitEndHeight: 0, ...s })
  return {
    zenon: {
      embedded: {
        settlement: { getPauseState: async () => ({ global: scope(global), domains: [{ domainId: 1, ...scope(domain) }] }) },
      },
      ledger: { getFrontierMomentum: async () => ({ height: frontier }) },
    },
  } as unknown as Ctx
}

test("waitPauseSettable refuses a domain set while the global pause is in force", async () => {
  const ctx = pauseCtx({ relayPaused: true, relayEndHeight: 920 }, { relayPaused: false, relayEndHeight: 0 }, 600)
  await assert.rejects(waitPauseSettable(ctx, false, "relay"), { message: "the relay pause is already in force" })
})

test("waitPauseSettable reads only the global state for a global set", async () => {
  const ctx = pauseCtx({ relayPaused: false, relayEndHeight: 0 }, { relayPaused: true, relayEndHeight: 920 }, 600)
  await waitPauseSettable(ctx, true, "relay")
})

test("waitPauseSettable waits for the momentum the cooldown ends at", async (t) => {
  const ctx = pauseCtx({ relayPaused: false, relayEndHeight: 0 }, { relayPaused: false, relayEndHeight: 1_000 }, 1_010)
  const heights: number[] = []
  t.mock.method(Zenon, "getInstance", () => ({
    ledger: {
      getFrontierMomentum: async () => {
        const height = heights.length === 0 ? 1_010 : 1_060
        heights.push(height)
        return { height }
      },
    },
  }))
  const logs: string[] = []
  t.mock.method(console, "log", (line: string) => logs.push(line))
  await waitPauseSettable(ctx, false, "relay")
  assert.deepEqual(logs, ["ok waiting out the relay pause cooldown until momentum 1060"])
  assert.equal(heights.at(-1), 1_060)
})

const ACTIVE = settlement.ExecutorStatus.ACTIVE
const member = (pillarName: string, more: Partial<Member> = {}): Member => ({
  pillarName,
  status: ACTIVE,
  timedOut: false,
  timedOutEpoch: 0,
  ...more,
})

test("proposerPrimary alternates two members by epoch for domain 1", () => {
  const set = [member("dev1"), member("dev2")]
  // eligible[(epoch + 1) % 2] over [dev1, dev2]
  assert.deepEqual(
    [10, 11, 12, 13].map((epoch) => proposerPrimary(set, 1, epoch)),
    ["dev2", "dev1", "dev2", "dev1"],
  )
})

test("proposerPrimary skips a member timed out at M through M + 1 and counts it again at M + 2", () => {
  const set = [member("dev1"), member("dev2", { timedOut: true, timedOutEpoch: 20 })]
  // Without the mark, dev2 is the primary at 20 and 22.
  assert.equal(proposerPrimary(set, 1, 20), "dev1")
  assert.equal(proposerPrimary(set, 1, 21), "dev1")
  assert.equal(proposerPrimary(set, 1, 22), "dev2")
  assert.equal(proposerPrimary(set, 1, 23), "dev1")
})

test("proposerPrimary counts every ACTIVE member when all are timed out", () => {
  const set = [member("dev1", { timedOut: true, timedOutEpoch: 30 }), member("dev2", { timedOut: true, timedOutEpoch: 30 })]
  assert.equal(proposerPrimary(set, 1, 30), "dev2")
  assert.equal(proposerPrimary(set, 1, 31), "dev1")
})

test("proposerPrimary skips a member that is not ACTIVE", () => {
  const set = [member("dev1"), member("dev2", { status: ACTIVE + 1 })]
  assert.deepEqual([10, 11].map((epoch) => proposerPrimary(set, 1, epoch)), ["dev1", "dev1"])
  assert.equal(proposerPrimary([member("dev2", { status: ACTIVE + 1 })], 1, 10), undefined)
})

test("proposerPrimary orders the members by pillar name whatever the input order", () => {
  const sorted = [member("dev1"), member("dev2"), member("dev3")]
  const shuffled = [sorted[2], sorted[0], sorted[1]]
  for (const epoch of [7, 8, 9]) assert.equal(proposerPrimary(shuffled, 1, epoch), proposerPrimary(sorted, 1, epoch))
  assert.equal(proposerPrimary(shuffled, 1, 8), "dev1")
})

test("otherPillars lists dev2's ACTIVE member and ignores dev1's and a member not ACTIVE", () => {
  assert.deepEqual(otherPillars([member("dev1"), member("dev2"), member("dev3", { status: ACTIVE + 1 })]), ["dev2"])
  assert.deepEqual(otherPillars([member("dev1")]), [])
})

test("waitRound returns the first height inside the offset whose primary is the wanted pillar", async (t) => {
  const heights = [70, 150, 245]
  const ctx = {
    zenon: {
      ledger: { getFrontierMomentum: async () => ({ height: heights.length > 1 ? heights.shift() : heights[0] }) },
      embedded: { settlement: { getExecutorSet: async () => ({ list: [member("dev2"), member("dev1")] }) } },
    },
  } as unknown as Ctx
  // 70: epoch 1, dev1; 150: epoch 2, dev2 but 30 into the epoch.
  assert.deepEqual(await driven(t, () => waitRound(ctx, 20, "dev2")), { epoch: 4, height: 245, primary: "dev2" })
})

test("containerLog returns the container's stderr since its start", async () => {
  const log = await withDockerLogs(["first line", "runtime: domain 1: second line"], () => containerLog("exec-2"))
  assert.equal(log.trim(), "first line\nruntime: domain 1: second line")
})

// Runs a promise whose waits use mocked timers to completion.
async function driven<T>(t: TestContext, run: () => Promise<T>): Promise<T> {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  let settled = false
  const done = run().finally(() => {
    settled = true
  })
  done.catch(() => {})
  while (!settled) {
    t.mock.timers.tick(1000)
    await new Promise(setImmediate)
  }
  return done
}

// A node on which a published send reaches a momentum two reads of it
// later and its receive two reads after that. Each read of a send
// advances the clock, and the events log when each send was
// published, reached a momentum and was received.
function orderedNode(t: TestContext, failPublish?: string) {
  let clock = 0
  const events: string[] = []
  const published = new Map<string, { name: string; at: number }>()
  const hashOf = (name: string) => Hash.parse((name === "first" ? "a1" : "b2").repeat(32)).toString()
  const accepted = Buffer.alloc(8)
  accepted.writeBigUInt64BE(1n)
  const zenon = {
    prepareBlock: async (tx: { name: string }) => ({ hash: Hash.parse(hashOf(tx.name)), name: tx.name }),
    ledger: {
      publishRawTransaction: async (prepared: { name: string; hash: Hash }) => {
        if (prepared.name === failPublish) throw new Error(`${prepared.name} refused by the node`)
        published.set(prepared.hash.toString(), { name: prepared.name, at: clock })
        events.push(`published ${prepared.name}`)
      },
      getAccountBlockByHash: async (hash: Hash) => {
        const send = published.get(hash.toString())
        if (send === undefined) {
          if (hash.toString().startsWith("ee")) return { confirmationDetail: { momentumHeight: 9 }, data: accepted }
          return null
        }
        clock++
        const age = clock - send.at
        const inMomentum = age >= 2
        const received = age >= 4
        if (inMomentum && !events.includes(`${send.name} in a momentum`)) events.push(`${send.name} in a momentum`)
        if (received && !events.includes(`${send.name} received`)) events.push(`${send.name} received`)
        return {
          confirmationDetail: inMomentum ? { momentumHeight: 8 } : undefined,
          pairedAccountBlock: received ? { hash: Hash.parse("ee".repeat(32)) } : undefined,
        }
      },
    },
  }
  t.mock.method(Zenon, "getInstance", () => zenon)
  return events
}

const named = (name: string) => [{} as KeyPair, { name } as unknown as AccountBlockTemplate] as const

test("sendInOrder publishes the second send once the first is in a momentum, before its receive", async (t) => {
  const events = orderedNode(t)
  const [a, b] = await driven(t, () => sendInOrder(named("first"), named("second")))
  assert.equal(a.accepted, true)
  assert.equal(b.accepted, true)
  const at = (e: string) => events.indexOf(e)
  assert.ok(at("first in a momentum") >= 0 && at("first in a momentum") < at("published second"), events.join(", "))
  assert.ok(at("published second") < at("first received"), `the second send waited for the first's receive: ${events.join(", ")}`)
})

test("sendInOrder publishes nothing more when the first send fails", async (t) => {
  const events = orderedNode(t, "first")
  await assert.rejects(driven(t, () => sendInOrder(named("first"), named("second"))), /first refused by the node/)
  assert.deepEqual(events, [])
})

// A context whose node reports the submit pause states in turn, the
// last one for every later read, and records each pause call.
function submitPauseCtx(states: { global: boolean; domain: boolean }[]) {
  const calls: unknown[][] = []
  const ctx = {
    zenon: {
      embedded: {
        settlement: {
          getPauseState: async () => {
            const s = states.length > 1 ? states.shift()! : states[0]
            const scope = (paused: boolean) => ({ submitPaused: paused, relayPaused: false, submitEndHeight: 0, relayEndHeight: 0 })
            return { global: scope(s.global), domains: [{ domainId: 1, ...scope(s.domain) }] }
          },
          pause: (...args: unknown[]) => {
            calls.push(args)
            return {} as AccountBlockTemplate
          },
        },
      },
    },
  } as unknown as Ctx
  return { ctx, calls }
}

const admin = {} as KeyPair
const SUBMIT = settlement.PauseScope.PAUSE_SUBMIT

test("liftSubmitPause lifts a domain submit pause in force", async (t) => {
  nodeSends(t, true)
  const { ctx, calls } = submitPauseCtx([{ global: false, domain: true }, { global: false, domain: false }])
  assert.equal(await liftSubmitPause(ctx, admin, false, false), true)
  assert.deepEqual(calls, [[1, false, SUBMIT, false]])
})

test("liftSubmitPause lifts a global submit pause in force", async (t) => {
  nodeSends(t, true)
  const { ctx, calls } = submitPauseCtx([{ global: true, domain: false }, { global: false, domain: false }])
  assert.equal(await liftSubmitPause(ctx, admin, true, false), true)
  assert.deepEqual(calls, [[0, true, SUBMIT, false]])
})

test("liftSubmitPause sends nothing for a pause no longer in force", async (t) => {
  nodeSends(t, true)
  const { ctx, calls } = submitPauseCtx([{ global: false, domain: false }])
  assert.equal(await liftSubmitPause(ctx, admin, false, false), false)
  assert.deepEqual(calls, [])
})

test("liftSubmitPause lifts without reading the state after a set whose send failed", async (t) => {
  nodeSends(t, false)
  const { ctx, calls } = submitPauseCtx([{ global: false, domain: false }])
  assert.equal(await liftSubmitPause(ctx, admin, false, true), true)
  assert.deepEqual(calls, [[1, false, SUBMIT, false]])
})

test("liftSubmitPause fails when the pause is still in force after the lift", async (t) => {
  nodeSends(t, true)
  const { ctx } = submitPauseCtx([{ global: false, domain: true }])
  await assert.rejects(liftSubmitPause(ctx, admin, false, false), { message: "the domain submit pause is still in force after the lift" })
})

// A vault interface whose Deposited event types its asset as the given
// type: the pinned vault build says bytes32, newer builds say assetId.
function depositedVault(assetType: string): Vault {
  const iface = parseInterface({
    interface_version: 1,
    encoding: "zeno-selector-v1",
    code_hash: "00".repeat(32),
    methods: [],
    on_deposit: null,
    events: [
      {
        name: "Deposited",
        topic: "c051ad8548248b8eb443710f48ac39cd1fa8bc890227edc63abb664fe1ddb6f9",
        fields: [
          { name: "account", type: "hash", indexed: true },
          { name: "asset", type: assetType, indexed: true },
          { name: "amount", type: "u256", indexed: false },
        ],
      },
    ],
    errors: [],
    storage: [],
  })
  return { iface, codeHash: "00".repeat(32), contractId: Hash.parse(id), deployFee: 0n }
}

function depositedReceipt(asset: Hash, amount: bigint): ReceiptResult {
  const data = Buffer.from(amount.toString(16).padStart(64, "0"), "hex").toString("hex")
  return {
    sendHash: id,
    receipt: { status: "SUCCESS" },
    events: [
      {
        topics: [
          "c051ad8548248b8eb443710f48ac39cd1fa8bc890227edc63abb664fe1ddb6f9",
          l1Caller(user.address).toString(),
          asset.toString(),
        ],
        data,
      },
    ],
  } as unknown as ReceiptResult
}

for (const assetType of ["bytes32", "assetId"]) {
  test(`expectDeposited accepts a Deposited event whose asset is typed ${assetType}`, () => {
    expectDeposited(depositedVault(assetType), depositedReceipt(ZNN_ASSET, 5n), 5n)
  })
}

test("expectDeposited refuses a Deposited event for another asset", () => {
  const other = settlement.assetIdFromZts(TokenStandard.parse("zts1qsrxxxxxxxxxxxxxmrhjll"))
  assert.throws(
    () => expectDeposited(depositedVault("bytes32"), depositedReceipt(other, 5n), 5n),
    /Deposited asset/,
  )
})

test("unreceivedFrom lists the sends from the address in the token, in order", () => {
  const zdev = TokenStandard.parse("zts1ae4crl6ps4c2lh0y4jnnj7")
  const other = Address.parse("z1qz9zr5c7a0p8qljvrwt2cy5j99w98c5myrn2un")
  const block = (n: string, address: Address, tokenStandard: TokenStandard) => ({ hash: Hash.parse(n.repeat(32)), address, tokenStandard })
  const blocks = [
    block("01", TOKEN_ADDRESS, zdev),
    block("02", TOKEN_ADDRESS, ZNN_ZTS),
    block("03", other, zdev),
    block("04", TOKEN_ADDRESS, zdev),
  ]
  assert.deepEqual(
    unreceivedFrom(blocks, TOKEN_ADDRESS, zdev).map((h) => h.toString()),
    ["01".repeat(32), "04".repeat(32)],
  )
})

test("unreceivedFrom lists nothing when no send matches", () => {
  const zdev = TokenStandard.parse("zts1ae4crl6ps4c2lh0y4jnnj7")
  assert.deepEqual(unreceivedFrom([{ hash: Hash.parse(id), address: TOKEN_ADDRESS, tokenStandard: ZNN_ZTS }], TOKEN_ADDRESS, zdev), [])
})

// An 8-byte receive result.
const resultData = (n: bigint) => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64BE(n)
  return b
}

// A ledger whose account chain holds the given blocks from height 1.
// The block at height h has hash ("a" + h) repeated. A send answers
// by hash with its receive once `unpaired` reads of it have passed,
// and the receive answers confirmed with its 8-byte result. A send
// with an unpaired count lists without its receive. Every hash read
// is recorded in reads.
function submitLedger(blocks: { data: Buffer; receive?: string; unpaired?: number }[], results: Record<string, bigint>) {
  const reads: string[] = []
  const sendHash = (i: number) => `a${i + 1}`.repeat(32)
  const paired = (b: (typeof blocks)[number]) => (b.receive === undefined ? undefined : { hash: Hash.parse(b.receive) })
  const ledger = {
    zenon: {
      ledger: {
        getAccountBlocksByHeight: async (_address: Address, height: number) => ({
          list: blocks.slice(height - 1).map((b, i) => ({
            hash: Hash.parse(sendHash(height - 1 + i)),
            data: b.data,
            pairedAccountBlock: b.unpaired === undefined ? paired(b) : undefined,
          })),
        }),
        getAccountBlockByHash: async (hash: Hash) => {
          const h = hash.toString()
          reads.push(h)
          const i = blocks.findIndex((_, j) => sendHash(j) === h)
          if (i >= 0) {
            const seen = reads.filter((r) => r === h).length
            return { pairedAccountBlock: seen > (blocks[i].unpaired ?? 0) ? paired(blocks[i]) : undefined }
          }
          if (!(h in results)) return null
          return { confirmationDetail: { momentumHeight: 9 }, data: resultData(results[h]) }
        },
      },
    },
  } as unknown as Ctx
  return { ledger, reads }
}

const submitBatchData = Buffer.concat([Buffer.from(SettlementContract.abi.getSighash("SubmitBatch").slice(2), "hex"), Buffer.alloc(32)])

test("submitsAbove counts accepted and refused SubmitBatch sends above the height", async () => {
  const { ledger } = submitLedger(
    [
      { data: submitBatchData, receive: "01".repeat(32) },
      { data: Buffer.from("deadbeef", "hex"), receive: "02".repeat(32) },
      { data: submitBatchData, receive: "03".repeat(32) },
      { data: submitBatchData, receive: "04".repeat(32) },
      { data: submitBatchData, receive: "05".repeat(32) },
    ],
    { ["01".repeat(32)]: 1n, ["02".repeat(32)]: 1n, ["03".repeat(32)]: 1n, ["04".repeat(32)]: 2n, ["05".repeat(32)]: 1n },
  )
  assert.deepEqual(await submitsAbove(ledger, user.address, 1), { sent: 3, accepted: 2 })
})

test("submitsAbove counts nothing on a chain with no SubmitBatch send", async () => {
  const { ledger } = submitLedger([{ data: Buffer.from("deadbeef", "hex"), receive: "02".repeat(32) }], { ["02".repeat(32)]: 1n })
  assert.deepEqual(await submitsAbove(ledger, user.address, 0), { sent: 0, accepted: 0 })
})

test("submitsAbove waits for a SubmitBatch send's receive until a momentum confirms it", async (t) => {
  const S = "a2".repeat(32)
  const { ledger, reads } = submitLedger(
    [
      { data: submitBatchData, receive: "01".repeat(32) },
      { data: submitBatchData, receive: "06".repeat(32), unpaired: 2 },
    ],
    { ["01".repeat(32)]: 2n, ["06".repeat(32)]: 1n },
  )
  assert.deepEqual(await driven(t, () => submitsAbove(ledger, user.address, 0)), { sent: 2, accepted: 1 })
  assert.equal(reads.filter((h) => h === S).length, 3, "reads of S")
  assert.equal(reads.filter((h) => h === "06".repeat(32)).length, 1, "reads of S's receive")
})

test("submitsAbove fails with the send's hash when no momentum confirms its receive", async (t) => {
  const S = "a1".repeat(32)
  const { ledger } = submitLedger([{ data: submitBatchData, receive: "01".repeat(32), unpaired: Infinity }], { ["01".repeat(32)]: 1n })
  await assert.rejects(
    driven(t, () => submitsAbove(ledger, user.address, 0)),
    new RegExp(`timed out after 300000 ms waiting for the receive of ${S} to be in a momentum`),
  )
})

// A ledger whose by-hash read of each hash answers with the listed
// answers in turn, the last one for every later read, and records
// every hash it reads.
function byHashLedger(answers: Record<string, unknown[]>, extra: Record<string, unknown> = {}) {
  const reads: string[] = []
  const ledger = {
    getAccountBlockByHash: async (hash: Hash) => {
      const h = hash.toString()
      const seen = reads.filter((r) => r === h).length
      reads.push(h)
      const list = answers[h] ?? [null]
      return list[Math.min(seen, list.length - 1)]
    },
    ...extra,
  }
  return { ledger, reads }
}

test("sendsAbove waits for a listed receive until a momentum confirms it", async (t) => {
  const R = "c6".repeat(32)
  const d1 = { hash: Hash.parse("d1".repeat(32)) }
  const d2 = { hash: Hash.parse("d2".repeat(32)) }
  const { ledger, reads } = byHashLedger(
    { [R]: [null, null, { confirmationDetail: { momentumHeight: 9 }, descendantBlocks: [d1, d2] }] },
    {
      getAccountBlocksByPage: async () => ({
        list: [
          { hash: Hash.parse(R), height: 6, blockType: BlockTypeEnum.ContractReceive },
          { hash: Hash.parse("c5".repeat(32)), height: 5, blockType: BlockTypeEnum.ContractSend },
          { hash: Hash.parse("c4".repeat(32)), height: 4, blockType: BlockTypeEnum.ContractReceive },
        ],
        more: false,
      }),
    },
  )
  const sent = await driven(t, () => sendsAbove({ zenon: { ledger } } as unknown as Ctx, 4))
  assert.deepEqual(sent, [d1, d2])
  assert.deepEqual(reads, [R, R, R])
})

test("sendsAbove lists each receive once while the chain grows during a wait", async () => {
  // Page p lists the heights frontier - p * 50 down to
  // frontier - (p + 1) * 50 + 1, as the node does. The first by-hash
  // read moves the frontier from 60 to 62.
  let frontier = 60
  const hashAt = (h: number) => Hash.parse(h.toString(16).padStart(64, "0"))
  const ledger = {
    getAccountBlocksByPage: async (_address: Address, page: number, size: number) => {
      const top = frontier - page * size
      const list = []
      for (let h = top; h > Math.max(0, top - size); h--) list.push({ hash: hashAt(h), height: h, blockType: BlockTypeEnum.ContractReceive })
      return { list, more: top - size > 0 }
    },
    getAccountBlockByHash: async (hash: Hash) => {
      frontier = 62
      const height = parseInt(hash.toString(), 16)
      return { confirmationDetail: { momentumHeight: 9 }, descendantBlocks: [{ height }] }
    },
  }
  const sent = await sendsAbove({ zenon: { ledger } } as unknown as Ctx, 5)
  const heights = sent.map((d) => (d as unknown as { height: number }).height)
  assert.deepEqual(heights, Array.from({ length: 55 }, (_, i) => 60 - i))
})

test("confirmedBlock fails with the block's hash when no momentum confirms it", async (t) => {
  const hash = "e7".repeat(32)
  const { ledger } = byHashLedger({})
  await assert.rejects(
    driven(t, () => confirmedBlock({ zenon: { ledger } } as unknown as Ctx, Hash.parse(hash))),
    new RegExp(`timed out after 300000 ms waiting for block ${hash} to be in a momentum`),
  )
})

test("updateAt accepts a listed Update receive only once a momentum confirms it", async (t) => {
  const R = "f1".repeat(32)
  const U = Buffer.from("0102030405060708", "hex")
  const listed = {
    hash: Hash.parse(R),
    blockType: BlockTypeEnum.ContractReceive,
    momentumAcknowledged: { height: 120 },
    data: resultData(1n),
    pairedAccountBlock: { data: U },
  }
  const { ledger, reads } = byHashLedger(
    { [R]: [null, null, { ...listed, confirmationDetail: { momentumHeight: 121 } }] },
    {
      getFrontierMomentum: async () => ({ height: 100 }),
      getAccountBlocksByPage: async () => ({ list: [listed], more: false }),
    },
  )
  const fees = { zenon: { ledger, embedded: { settlement: { update: () => ({ data: U }) } } } } as unknown as Ctx
  assert.equal(await driven(t, () => updateAt(fees, 110)), 120)
  assert.equal(reads.filter((h) => h === R).length, 3, "reads of R")
})

test("waitConfirmed waits until the height is the confirmation depth behind the frontier", async (t) => {
  const frontiers = [1_282, 1_283, 1_284, 1_285, 1_290]
  const seen: number[] = []
  t.mock.method(Zenon, "getInstance", () => ({
    ledger: {
      getFrontierMomentum: async () => {
        const height = frontiers.length > 1 ? frontiers.shift()! : frontiers[0]
        seen.push(height)
        return { height }
      },
    },
  }))
  assert.equal(await waitConfirmed(1_282), 1_285)
  assert.equal(seen.at(-1), 1_285)
})

test("confirmHeld returns only once the frontier the held sends ended at is confirmed", async (t) => {
  let frontier = 500
  const seen: number[] = []
  t.mock.method(Zenon, "getInstance", () => ({
    ledger: {
      getFrontierMomentum: async () => {
        seen.push(frontier)
        return { height: frontier++ }
      },
    },
  }))
  const held = await confirmHeld(async () => {
    frontier = 640
    return "sent"
  })
  assert.equal(held, "sent")
  assert.ok(seen.at(-1)! >= 640 + CONFIRMATION_DEPTH, `last frontier read ${seen.at(-1)}`)
})

test("isAttackAccepted finds the finding signal at the start or behind a step label", () => {
  assert.equal(isAttackAccepted(new Error(`${ATTACK_ACCEPTED} x`)), true)
  assert.equal(isAttackAccepted(new Error(`label: ${ATTACK_ACCEPTED} x`)), true)
  assert.equal(isAttackAccepted(`${ATTACK_ACCEPTED} x`), true)
})

test("isAttackAccepted does not read a refusal by another check as a finding", () => {
  assert.equal(isAttackAccepted(new Error(`${REFUSED_ELSEWHERE} x`)), false)
  assert.equal(isAttackAccepted(new Error("Settlement rejected send 00")), false)
})
