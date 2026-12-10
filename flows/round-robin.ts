import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { GatewayClient, nodeSendSource, nodeSettlementSource, type ReceiptResult, type TagName } from "zeno-client"
import { Hash, settlement, type Address } from "znn-typescript-sdk"
import {
  CONFIRMATION_DEPTH,
  DOMAIN_ID,
  FALLBACK_DELAY,
  FEE_EPOCH_MOMENTUMS,
  FUSE_QSR,
  GATEWAY_DEV2_URL,
  PILLAR_NAME,
  keyPair,
  waitFor,
} from "../src/devnet.js"
import {
  PLASMA_LIMIT,
  assertNoRestart,
  batchNumber,
  caughtUp,
  compose,
  containerLog,
  docker,
  executorMark,
  expectStatus,
  flow,
  liftSubmitPause,
  quiesce,
  send,
  sendInOrder,
  serviceContainer,
  startExecutor,
  step,
  submitsAbove,
  track,
  user,
  waitConfirmed,
  waitPauseSettable,
  waitRound,
  type Ctx,
  type Tracked,
} from "./lib.js"

const DEV2 = "dev2"
const admin = keyPair("admin")
const producerDev2 = keyPair("producerDev2")
const executorDev2 = keyPair("executorDev2").address
// zeno-executor's devnet suite rounds: the latest offset into a fee
// epoch at which a round cuts its inputs apart, and at which it lifts
// its pause, and how many momentums past the lift offset plus the
// confirmation depth the lift's receive may land.
const CUT_OFFSET = 35
const LIFT_OFFSET = 30
const LIFT_SLACK = 5
// The fallback round stops dev2's executor first, so the fallback
// opens and closes inside dev2's fee epoch from this offset on.
const FALLBACK_OFFSET = 20
const MOMENTUM_MS = 10_000
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

// One executor-set member's executor, its LOCAL gateway, which reads
// that executor's storage, and its submission address.
interface Pillar {
  name: string
  executor: string
  gateway: string
  client: GatewayClient | undefined
  address: Address
  start(): Promise<void>
}

const clientOf = (p: Pillar): GatewayClient => {
  if (p.client === undefined) throw new Error(`${p.name}'s gateway is not connected`)
  return p.client
}

async function isRunning(id: string): Promise<boolean> {
  return (await docker("inspect", "-f", "{{.State.Running}}", id)) === "true"
}

async function stopContainer(id: string, label: string): Promise<void> {
  await docker("stop", id)
  assert.equal(await isRunning(id), false, `${label} running after docker stop`)
  console.log(`ok ${label} stopped`)
}

async function domainInfo(ctx: Ctx) {
  const info = await ctx.zenon.embedded.settlement.getDomainInfo(DOMAIN_ID)
  assert.ok(info !== null && info.inputCursor !== null, `domain ${DOMAIN_ID} info and input cursor`)
  return { ...info, inputCursor: info.inputCursor }
}

// A zero-amount CallL2 to a contract that does not exist: refused
// with no events and no outbox, so no relay follows.
const inputTx = (ctx: Ctx) =>
  ctx.zenon.embedded.settlement.callL2(DOMAIN_ID, Hash.parse(randomBytes(32).toString("hex")), PLASMA_LIMIT, new Uint8Array())

function expectInput(r: ReceiptResult): void {
  expectStatus(r, "VALIDATION_FAILED")
  assert.equal(r.events.length, 0, `events of ${r.sendHash}`)
  assert.equal(r.outbox.length, 0, `outbox items of ${r.sendHash}`)
}

interface Input {
  hash: Hash
  receiveHeight: number
  tracked: Tracked
}

async function sendInput(ctx: Ctx, label: string): Promise<Input> {
  return step(`${label} sent`, async () => {
    const { hash, receiveHeight } = await send(user, inputTx(ctx))
    return { hash, receiveHeight, tracked: track(ctx, label, hash, expectInput) }
  })
}

// Waits until the pillar's gateway serves the input's receipt at tag
// in the batch, bound to its send, and verified above pending.
async function servedAt(p: Pillar, label: string, input: Input, tag: TagName, batchId: number, timeoutMs: number): Promise<void> {
  await step(`${p.name}'s gateway serves ${label} at ${tag} in batch ${batchId}`, async () => {
    let seen = "no receipt"
    await waitFor(`${p.name}'s gateway to serve ${label} at ${tag} in batch ${batchId}`, timeoutMs, async () => {
      const r = (await clientOf(p).getReceipt(input.hash.toString())).unverified
      seen = `${r.tag} in batch ${r.batchId}`
      return r.tag === tag && r.batchId === BigInt(batchId) ? r : undefined
    })
      .then(async (r) => {
        await clientOf(p).verifyReceipt(input.hash.toString(), r)
        if (tag !== "pending") assert.equal(r.verified, true, `${label} receipt at ${tag} is not verified`)
        expectInput(r)
      })
      .catch((e) => {
        throw new Error(`${message(e)}; last served ${seen}`)
      })
  })
}

async function headOk(p: Pillar): Promise<void> {
  await waitFor(`${p.name}'s gateway head to read OK`, 5 * MOMENTUM_MS + 60_000, async () =>
    (await clientOf(p).getHead(DOMAIN_ID)).unverified.status === "OK" ? true : undefined,
  )
}

async function logHolds(id: string, label: string, pattern: string | RegExp, timeoutMs: number): Promise<void> {
  await waitFor(`${label}`, timeoutMs, async () => {
    const log = await containerLog(id)
    return (typeof pattern === "string" ? log.includes(pattern) : pattern.test(log)) ? true : undefined
  })
}

async function accountHeight(ctx: Ctx, address: Address): Promise<number> {
  return (await ctx.zenon.ledger.getFrontierAccountBlock(address))?.height ?? 0
}

const epochOf = (height: number) => Math.floor(height / FEE_EPOCH_MOMENTUMS)

// The submit pauses this flow set and has not lifted, global (true) or
// domain 1's (false), each marked unsure while a send for it failed.
const setPauses = new Map<boolean, boolean>()

function settlementPause(ctx: Ctx, global: boolean, active: boolean) {
  return ctx.zenon.embedded.settlement.pause(global ? 0 : DOMAIN_ID, global, settlement.PauseScope.PAUSE_SUBMIT, active)
}

interface Round {
  winner: Pillar
  loser: Pillar
  first: { batchId: number; submittedAtHeight: number }
}

// Stops the coming primary S, so the other executor R cuts one batch
// per input; the submit pause holds both batches back, S restarts and
// cuts both inputs into one batch, and the pause lifts under a primary
// W whose batches Settlement accepts. The other executor L re-cuts its
// batches into W's.
async function round(ctx: Ctx, n: number, global: boolean, want: string | undefined, pillars: [Pillar, Pillar]): Promise<Round> {
  const pre = `round ${n}`
  const scope = global ? "global" : "domain"
  const api = ctx.zenon.embedded.settlement
  const other = (p: Pillar) => (p === pillars[0] ? pillars[1] : pillars[0])
  const named = (name: string) => {
    const p = pillars.find((x) => x.name === name)
    if (p === undefined) throw new Error(`the primary ${name} is neither ${pillars[0].name} nor ${pillars[1].name}`)
    return p
  }

  await step(`${pre}: no input pending`, () => quiesce(ctx, 600_000))
  // The cooldown wait comes before the round's timing starts.
  await waitPauseSettable(ctx, global, "submit")
  const before = await domainInfo(ctx)
  const k = before.inputCursor.nextBatchId
  const heights = new Map<Pillar, number>()
  for (const p of pillars) heights.set(p, await accountHeight(ctx, p.address))

  const cut = await step(`${pre}: a fee epoch at most ${CUT_OFFSET} momentums in`, () => waitRound(ctx, CUT_OFFSET))
  const S = named(cut.primary)
  const R = other(S)
  console.log(`ok ${pre}: ${S.name} is the primary at momentum ${cut.height}; its executor stops before batch ${k}'s inputs`)
  const markR = await executorMark(R.executor)
  await step(`${pre}: ${S.name}'s executor stopped`, () => stopContainer(S.executor, `${S.name}'s executor`))

  // Cut apart.
  const i1 = await sendInput(ctx, `${pre} input 1`)
  await servedAt(R, "input 1", i1, "pending", k, 10 * MOMENTUM_MS + 60_000)
  // The pause send goes out once input 2's send is in a momentum, not
  // after its receive, so both land well inside R's fallback delay.
  const [r2, paused] = await step(`${pre}: input 2 sent, then the ${scope} submit pause set`, () => {
    setPauses.set(global, true)
    return sendInOrder([user, inputTx(ctx)], [admin, settlementPause(ctx, global, true)])
  })
  setPauses.set(global, false)
  const i2: Input = { hash: r2.hash, receiveHeight: r2.receiveHeight, tracked: track(ctx, `${pre} input 2`, r2.hash, expectInput) }
  await step(`${pre}: the ${scope} submit pause holds batch ${k} back`, async () => {
    const info = await domainInfo(ctx)
    if (info.inputCursor.nextBatchId !== k) {
      throw new Error(
        `batch ${k} was accepted before the submit pause held at momentum ${paused.receiveHeight} (input 1 received at ${i1.receiveHeight}, input 2 at ${i2.receiveHeight}, fallback delay ${FALLBACK_DELAY})`,
      )
    }
    assert.equal(info.receivedInputCount, before.receivedInputCount + 2, "domain input counter after the two inputs")
  })
  await servedAt(R, "input 2", i2, "pending", k + 1, 10 * MOMENTUM_MS + 60_000)

  // Cut together. S restarts only once the pause is at its confirmation
  // depth: S decides from a confirmed height, and before that it would
  // send batch k as the primary, a send Settlement refuses.
  await step(`${pre}: the ${scope} submit pause confirmed`, () => waitConfirmed(paused.receiveHeight))
  await S.start()
  const markS = await executorMark(S.executor)
  await servedAt(S, "input 1", i1, "pending", k, 20 * MOMENTUM_MS + 60_000)
  await servedAt(S, "input 2", i2, "pending", k, 10 * MOMENTUM_MS + 60_000)

  // Lift under the winner.
  const at = await step(`${pre}: a fee epoch at most ${LIFT_OFFSET} momentums in${want === undefined ? "" : ` with ${want} the primary`}`, () =>
    waitRound(ctx, LIFT_OFFSET, want),
  )
  const W = named(at.primary)
  const L = other(W)
  const lift = await step(`${pre}: ${scope} submit pause lifted with ${W.name} the primary at momentum ${at.height}`, async () => {
    setPauses.set(global, true)
    const result = await send(admin, settlementPause(ctx, global, false))
    setPauses.delete(global)
    return result
  })
  const offset = lift.receiveHeight % FEE_EPOCH_MOMENTUMS
  if (epochOf(lift.receiveHeight) !== at.epoch || offset > LIFT_OFFSET + CONFIRMATION_DEPTH + LIFT_SLACK) {
    throw new Error(
      `${pre}: the lift landed at momentum ${lift.receiveHeight}, ${offset} momentums into fee epoch ${epochOf(lift.receiveHeight)}; the primary was read at momentum ${at.height} in fee epoch ${at.epoch}`,
    )
  }

  // Settlement and the winner.
  const ids = W === S ? [k] : [k, k + 1]
  const batches = await step(`${pre}: Settlement accepted batches ${ids.join(", ")} from ${W.name}`, async () => {
    const entries = await waitFor(`batches ${ids.join(", ")} on Settlement`, (CONFIRMATION_DEPTH + 20) * MOMENTUM_MS, async () => {
      const found = await Promise.all(ids.map((id) => api.getBatch(DOMAIN_ID, id)))
      return found.every((b) => b !== null) ? found.map((b) => b!) : undefined
    })
    for (const b of entries) assert.equal(b.executorPillar, W.name, `batch ${b.batchId} executorPillar`)
    if (W === S) {
      assert.equal(entries[0].lastInputSeq - entries[0].firstInputSeq, 1, `batch ${k} covers both inputs`)
    } else {
      for (const b of entries) assert.equal(b.firstInputSeq, b.lastInputSeq, `batch ${b.batchId} covers one input`)
      assert.equal(entries[1].firstInputSeq, entries[0].lastInputSeq + 1, `batch ${k + 1} follows batch ${k}`)
    }
    return entries
  })
  await step(`${pre}: only ${W.name}'s executor sent SubmitBatch, and Settlement accepted ${ids.length}`, async () => {
    // getBatch reads Settlement's state before the receive that wrote
    // it is in a momentum; a send gains its paired receive only then.
    const won = await waitFor(`${W.name}'s SubmitBatch receives to be in a momentum`, (CONFIRMATION_DEPTH + 10) * MOMENTUM_MS, async () => {
      const counts = await submitsAbove(ctx, W.address, heights.get(W)!)
      return counts.unreceived === 0 ? counts : undefined
    })
    assert.equal(won.accepted, ids.length, `accepted SubmitBatch sends from ${W.name}'s executor (of ${won.sent})`)
    const lost = await submitsAbove(ctx, L.address, heights.get(L)!)
    assert.equal(lost.sent, 0, `SubmitBatch sends from ${L.name}'s executor, which follows`)
  })

  // The loser followed.
  const e0 = batches[0]
  const recut = `runtime: domain ${DOMAIN_ID}: Settlement accepted pillar "${W.name}"'s batch ${k} over inputs ${e0.firstInputSeq}-${e0.lastInputSeq}; this executor re-cut its batches from ${k} into ${ids.length} batches`
  await step(`${pre}: ${L.name}'s executor re-cut its batches into ${W.name}'s`, () =>
    logHolds(L.executor, `${L.name}'s executor to log: ${recut}`, recut, (CONFIRMATION_DEPTH + 10) * MOMENTUM_MS + 60_000),
  )
  const retracted = `gateway: domain ${DOMAIN_ID}: pending batch ${k} retracted`
  await step(`${pre}: ${L.name}'s gateway retracted its pending batch ${k}`, () =>
    logHolds(L.gateway, `${L.name}'s gateway to log: ${retracted}`, retracted, 10 * MOMENTUM_MS + 60_000),
  )
  for (const p of pillars) {
    await servedAt(p, "input 1", i1, "latest", ids[0], (CONFIRMATION_DEPTH + 10) * MOMENTUM_MS + 60_000)
    await servedAt(p, "input 2", i2, "latest", ids[ids.length - 1], (CONFIRMATION_DEPTH + 10) * MOMENTUM_MS + 60_000)
    await step(`${pre}: ${p.name}'s gateway head reads OK`, () => headOk(p))
  }
  await step(`${pre}: neither executor restarted`, async () => {
    await assertNoRestart(R.executor, markR, `${R.name}'s executor`)
    await assertNoRestart(S.executor, markS, `${S.name}'s executor`)
  })
  console.log(`ok ${pre}: ${L.name} followed ${W.name}'s batches ${ids.join(", ")} with a re-cut`)
  return { winner: W, loser: L, first: { batchId: e0.batchId, submittedAtHeight: e0.submittedAtHeight } }
}

flow(
  "round-robin",
  async (ctx) => {
    const api = ctx.zenon.embedded.settlement
    const dev1: Pillar = {
      name: PILLAR_NAME,
      executor: ctx.executor,
      gateway: await serviceContainer("gateway"),
      client: ctx.gateway,
      address: keyPair("executor").address,
      start: () => startExecutor(ctx.executor),
    }
    const dev2Executor = await serviceContainer("executor-dev2")
    const dev2: Pillar = {
      name: DEV2,
      executor: dev2Executor,
      gateway: await serviceContainer("gateway-dev2"),
      client: undefined,
      address: executorDev2,
      // Compose places the key secret when it starts the container.
      start: async () => {
        await compose("start", "executor-dev2")
        await startExecutor(dev2Executor)
      },
    }

    const body = async () => {
      await step("no input pending", () => quiesce(ctx, 600_000))
      await step("dev2's producer and executor-dev2 fused", async () => {
        for (const [label, address] of [
          ["dev2's producer", producerDev2.address],
          ["executor-dev2", executorDev2],
        ] as const) {
          if ((await ctx.zenon.embedded.plasma.get(address)).qsrAmount >= FUSE_QSR) continue
          await send(admin, ctx.zenon.embedded.plasma.fuse(address, FUSE_QSR))
          console.log(`ok fused 10,000 QSR for ${label}`)
        }
      })

      await step(`executor set names dev1's and dev2's executors, both ACTIVE`, async () => {
        const members = async () => (await api.getExecutorSet()).list
        const isDev2 = (m: Awaited<ReturnType<typeof members>>[number]) =>
          m.pillarName === DEV2 && m.executorAddress.toString() === executorDev2.toString() && m.status === settlement.ExecutorStatus.ACTIVE
        if ((await members()).some(isDev2)) {
          console.log("ok dev2's executor already registered")
        } else {
          // Settlement applies a registration from the pillar's block
          // producer at once.
          await send(producerDev2, api.registerExecutor(executorDev2))
        }
        const list = await members()
        assert.ok(list.some(isDev2), `the executor set does not name ${executorDev2} for dev2`)
        assert.ok(
          list.some(
            (m) =>
              m.pillarName === PILLAR_NAME &&
              m.executorAddress.toString() === dev1.address.toString() &&
              m.status === settlement.ExecutorStatus.ACTIVE,
          ),
          `the executor set does not name ${dev1.address} for dev1`,
        )
      })

      await dev2.start()
      await docker("start", dev2.gateway)
      dev2.client = await GatewayClient.connect(GATEWAY_DEV2_URL, {
        settlement: nodeSettlementSource(ctx.zenon.ledger),
        sends: nodeSendSource(ctx.zenon.ledger),
      })
      await step("executor-dev2 caught up with Settlement", () => caughtUp(ctx, clientOf(dev2), dev2.executor, "executor-dev2", 600_000))

      const pillars: [Pillar, Pillar] = [dev1, dev2]
      const first = await round(ctx, 1, false, undefined, pillars)
      const second = await round(ctx, 2, true, first.loser.name, pillars)
      await step("each executor followed the other's batches in a later fee epoch", async () => {
        assert.notEqual(second.winner, first.winner, "round 2's winner")
        assert.ok(
          epochOf(second.first.submittedAtHeight) > epochOf(first.first.submittedAtHeight),
          `round 2's batch ${second.first.batchId} was submitted at momentum ${second.first.submittedAtHeight}, in no later fee epoch than round 1's batch ${first.first.batchId} at ${first.first.submittedAtHeight}`,
        )
      })

      // Fallback: dev1 sends in dev2's turn.
      await step("executor-dev2 stopped", () => stopContainer(dev2.executor, "executor-dev2"))
      const e3 = await step(`a fee epoch at most ${FALLBACK_OFFSET} momentums in with dev2 the primary`, () =>
        waitRound(ctx, FALLBACK_OFFSET, DEV2),
      )
      const mark1 = await executorMark(dev1.executor)
      const input = await sendInput(ctx, "fallback input")
      const backlogSince = await step("domain 1 has a backlog", async () => {
        const s = (await domainInfo(ctx)).backlogSinceHeight
        assert.ok(s > 0, `backlogSinceHeight is ${s}`)
        return s
      })
      const latest = await input.tracked.at("latest")
      const b = batchNumber(latest.batchId)
      await step(`batch ${b} submitted by dev1 in the fallback in dev2's fee epoch ${e3.epoch}`, async () => {
        const batch = await api.getBatch(DOMAIN_ID, b)
        assert.ok(batch !== null, `batch ${b} has no Settlement entry`)
        assert.equal(batch.executorPillar, PILLAR_NAME, `batch ${b} executorPillar`)
        assert.ok(
          batch.submittedAtHeight - backlogSince >= Number(FALLBACK_DELAY),
          `batch ${b} submitted at momentum ${batch.submittedAtHeight}, under ${FALLBACK_DELAY} momentums after the backlog started at ${backlogSince}`,
        )
        assert.equal(epochOf(batch.submittedAtHeight), e3.epoch, `fee epoch of batch ${b}, submitted at momentum ${batch.submittedAtHeight}`)
        const member = (await api.getExecutorSet()).list.find((m) => m.pillarName === DEV2)
        assert.ok(member !== undefined, "dev2's executor-set member")
        assert.equal(member.timedOut, true, "dev2's member timedOut")
        assert.equal(member.timedOutEpoch, e3.epoch, "dev2's member timedOutEpoch")
      })
      await step("dev1's executor waited out dev2's turn, then sent in the fallback", async () => {
        const log = await containerLog(dev1.executor)
        const waits = new RegExp(
          `supervisor: domain ${DOMAIN_ID} batch ${b} waits \\(Settlement at height \\d+\\): pillar "${PILLAR_NAME}" is not the primary \\(the primary is "${DEV2}"\\) and the fallback is not open`,
        )
        const fallback = new RegExp(
          `supervisor: domain ${DOMAIN_ID} batch ${b}: sending in the fallback \\(Settlement at height \\d+\\); the primary is "${DEV2}"`,
        )
        assert.match(log, waits, "the turn rejection line")
        assert.match(log, fallback, "the fallback line")
        await assertNoRestart(dev1.executor, mark1, "dev1's executor")
      })

      await dev2.start()
      await step("executor-dev2 caught up with Settlement's latest batch", () =>
        caughtUp(ctx, clientOf(dev2), dev2.executor, "executor-dev2", 600_000),
      )
    }

    let failure: { error: unknown } | undefined
    try {
      await body()
    } catch (error) {
      failure = { error }
    }
    // Runs on a pass or a failure.
    const problems: string[] = []
    const attempt = async (what: string, fn: () => Promise<unknown>) => {
      try {
        await fn()
      } catch (e) {
        problems.push(`${what}: ${message(e)}`)
      }
    }
    for (const [global, unsure] of [...setPauses]) {
      await attempt(`lifting the ${global ? "global" : "domain"} submit pause`, () => liftSubmitPause(ctx, admin, global, unsure))
    }
    await attempt("stopping executor-dev2", async () => {
      if (await isRunning(dev2.executor)) await stopContainer(dev2.executor, "cleanup: executor-dev2")
    })
    await attempt("stopping gateway-dev2", async () => {
      if (await isRunning(dev2.gateway)) await stopContainer(dev2.gateway, "cleanup: gateway-dev2")
    })
    await attempt("starting dev1's executor", async () => {
      if (!(await isRunning(dev1.executor))) await startExecutor(dev1.executor)
    })
    if (problems.length > 0) {
      const cleanup = `cleanup failed: ${problems.join("; ")}; run scripts/devnet.sh config`
      throw new Error(failure === undefined ? cleanup : `${message(failure.error)}; ${cleanup}`)
    }
    if (failure !== undefined) throw failure.error
  },
  { secondPillar: true },
)
