import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { Hash, ZNN_ZTS, settlement, type AccountBlockTemplate } from "znn-typescript-sdk"
import { CONFIRMATION_DEPTH, DOMAIN_ID, PAUSE_COOLDOWN, awaitReceive, keyPair, publishBlock, waitHeight } from "../src/devnet.js"
import {
  ADDRESS_CANNOT_CALL,
  FORBIDDEN_PARAMETER,
  SUBMIT_PAUSED,
  TIME_CHALLENGE_NOT_DUE,
  domainPause,
  expectRefused,
  receiveOf,
  type Refusal,
} from "./attack-lib.js"
import {
  ONE_ZNN,
  PLASMA_LIMIT,
  flow,
  isAttackAccepted,
  liftSubmitPause,
  send,
  step,
  totalDeposited,
  user,
  waitPauseSettable,
  type Ctx,
} from "./lib.js"

const admin = keyPair("admin")
// The devnet build's MaxPauseDuration and MinSoftDelay, the delay of a
// SetPeripheryConfig challenge.
const MAX_PAUSE_DURATION = 420
const SOFT_DELAY = 6
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

type Prices = { znnPerByteOfPayload: bigint; znnPerByteOfState: bigint; fallbackDelay: bigint }

// The submit pauses this flow set and has not lifted, global (true) or
// domain 1's (false), each marked unsure while a send for it failed.
const setPauses = new Map<boolean, boolean>()
// Set while the changed SetPeripheryConfig challenge may be stored.
let changedPending = false

async function prices(ctx: Ctx): Promise<Prices> {
  const p = await ctx.zenon.embedded.settlement.getPeripheryConfig()
  if (p === null) throw new Error("periphery prices not set; run scripts/devnet.sh config")
  return { znnPerByteOfPayload: p.znnPerByteOfPayload, znnPerByteOfState: p.znnPerByteOfState, fallbackDelay: BigInt(p.fallbackDelay) }
}

const setPrices = (ctx: Ctx, p: Prices) =>
  ctx.zenon.embedded.settlement.setPeripheryConfig(p.znnPerByteOfPayload, p.znnPerByteOfState, p.fallbackDelay)

const globalPause = (ctx: Ctx, active: boolean) =>
  ctx.zenon.embedded.settlement.pause(0, true, settlement.PauseScope.PAUSE_SUBMIT, active)

// The stored SetPeripheryConfig challenge with these prices' params.
async function challenge(ctx: Ctx, p: Prices) {
  const hash = settlement.settlementParamsHash("SetPeripheryConfig", p).toString()
  return (await ctx.zenon.embedded.settlement.getTimeChallengesInfo()).list.find(
    (c) => c.methodName === "SetPeripheryConfig" && c.paramsHash.toString() === hash,
  )
}

async function submitPaused(ctx: Ctx, global: boolean): Promise<boolean> {
  const state = await ctx.zenon.embedded.settlement.getPauseState()
  return (global ? state.global : state.domains.find((d) => d.domainId === DOMAIN_ID))?.submitPaused ?? false
}

// Publishes admin's first send and, without waiting for its receive,
// runs the attack, so Settlement receives both in admin's chain order.
// Returns the first send's check height and the attack's refusal.
async function backToBack(ctx: Ctx, first: AccountBlockTemplate, attack: () => Promise<Refusal | null>): Promise<{ height: number; refusal: Refusal }> {
  const hash = await publishBlock(admin, first)
  const refusal = await attack()
  const { accepted } = await awaitReceive(hash)
  if (!accepted) throw new Error(`Settlement rejected admin's send ${hash}`)
  assert.ok(refusal !== null)
  return { height: (await receiveOf(ctx, hash)).momentumAcknowledged.height, refusal }
}

flow(
  "attack-pause",
  async (ctx) => {
    const api = ctx.zenon.embedded.settlement
    const current = await prices(ctx)
    const changed = { ...current, znnPerByteOfPayload: current.znnPerByteOfPayload + 1n }

    const body = async () => {
      await step("no submit pause or changed SetPeripheryConfig challenge left", async () => {
        for (const global of [false, true]) {
          if (await liftSubmitPause(ctx, admin, global, false)) console.log(`ok lifted a ${global ? "global" : "domain"} submit pause left from an earlier run`)
        }
        if ((await challenge(ctx, changed)) !== undefined) {
          await send(admin, setPrices(ctx, current))
          console.log("ok replaced a changed SetPeripheryConfig challenge left from an earlier run")
        }
      })

      // Submit pause (domain 1).
      await waitPauseSettable(ctx, false, "submit")
      await step("domain 1's submit pause set", async () => {
        setPauses.set(false, true)
        await send(admin, domainPause(ctx, "submit", true))
        setPauses.set(false, false)
      })
      const deposited = await totalDeposited(ctx)
      const target = Hash.parse(randomBytes(32).toString("hex"))
      await expectRefused(ctx, user, api.deposit(DOMAIN_ID, target, PLASMA_LIMIT, ZNN_ZTS, ONE_ZNN), SUBMIT_PAUSED, "P1 Deposit of 1 ZNN under the submit pause")
      await step("P1 deposited nothing", async () => assert.equal(await totalDeposited(ctx), deposited, "totalDeposited"))
      await expectRefused(ctx, user, domainPause(ctx, "submit", false), ADDRESS_CANNOT_CALL, "P3 user lifts the submit pause")
      await step("P3 left the submit pause in force", async () => assert.equal(await submitPaused(ctx, false), true, "domain 1's submit pause"))
      const p4 = await expectRefused(ctx, admin, domainPause(ctx, "submit", true), FORBIDDEN_PARAMETER, "P4 admin sets the submit pause while it is in force")
      await step("P4 met the in-force check", async () => {
        const d = (await api.getPauseState()).domains.find((x) => x.domainId === DOMAIN_ID)
        assert.ok(d !== undefined && d.submitPaused && p4 !== null, "domain 1's submit pause")
        assert.ok(p4.checkHeight < d.submitEndHeight, `P4 check height ${p4.checkHeight}, pause in force until ${d.submitEndHeight}`)
      })
      setPauses.set(false, true)
      const lift = await backToBack(ctx, domainPause(ctx, "submit", false), () =>
        expectRefused(ctx, admin, domainPause(ctx, "submit", true), FORBIDDEN_PARAMETER, "P5 admin sets the submit pause again within its cooldown"),
      )
      setPauses.delete(false)
      await step("P5 met the cooldown check", async () => {
        const h = lift.refusal.checkHeight
        assert.ok(lift.height <= h && h < lift.height + PAUSE_COOLDOWN, `P5 check height ${h}, lift at ${lift.height}, cooldown ${PAUSE_COOLDOWN}`)
        assert.equal(await submitPaused(ctx, false), false, "domain 1's submit pause after the lift")
      })

      // Time challenge.
      changedPending = true
      const t1 = await backToBack(ctx, setPrices(ctx, changed), () =>
        expectRefused(ctx, admin, setPrices(ctx, changed), TIME_CHALLENGE_NOT_DUE, "T1 SetPeripheryConfig completed before its due height"),
      )
      const d1 = await step("T1 met the due height check and the prices are unchanged", async () => {
        const c = await challenge(ctx, changed)
        assert.ok(c !== undefined, "the changed SetPeripheryConfig challenge")
        assert.ok(t1.refusal.checkHeight < c.dueHeight, `T1 check height ${t1.refusal.checkHeight}, due at ${c.dueHeight}`)
        assert.deepEqual(await prices(ctx), current, "periphery prices")
        return c.dueHeight
      })

      await waitPauseSettable(ctx, true, "submit")
      const s = await step("global submit pause set", async () => {
        setPauses.set(true, true)
        const { hash } = await send(admin, globalPause(ctx, true))
        setPauses.set(true, false)
        return (await receiveOf(ctx, hash)).momentumAcknowledged.height
      })
      await step(`frontier at T1's due height ${d1} plus the confirmation depth`, () => waitHeight(d1 + CONFIRMATION_DEPTH))
      const t2 = await expectRefused(ctx, admin, setPrices(ctx, changed), TIME_CHALLENGE_NOT_DUE, "T2 SetPeripheryConfig completed past T1's due height under a global submit pause")
      await step("T2 met the due height the pause moved", async () => {
        assert.ok(t2 !== null && t2.checkHeight >= d1, `T2 check height ${t2?.checkHeight}, T1's due height ${d1}`)
        const c = await challenge(ctx, changed)
        assert.equal(c?.dueHeight, s + MAX_PAUSE_DURATION + SOFT_DELAY, `due height under the global pause set at ${s}`)
      })

      setPauses.set(true, true)
      const t3 = await backToBack(ctx, globalPause(ctx, false), () =>
        expectRefused(ctx, admin, setPrices(ctx, changed), TIME_CHALLENGE_NOT_DUE, "T3 SetPeripheryConfig completed straight after the pause lifts"),
      )
      setPauses.delete(true)
      await step("T3 met the due height the lift moved", async () => {
        const h = t3.refusal.checkHeight
        assert.ok(h < t3.height + SOFT_DELAY, `T3 check height ${h}, lift at ${t3.height}`)
        const c = await challenge(ctx, changed)
        assert.equal(c?.dueHeight, t3.height + SOFT_DELAY, `due height after the lift at ${t3.height}`)
      })

      await step("SetPeripheryConfig with the current prices replaces the changed challenge", async () => {
        await send(admin, setPrices(ctx, current))
        changedPending = false
        assert.deepEqual(await prices(ctx), current, "periphery prices")
        assert.equal(await challenge(ctx, changed), undefined, "the changed challenge after its replacement")
      })
    }

    let failure: { error: unknown } | undefined
    try {
      await body()
    } catch (error) {
      failure = { error }
    }
    // After an accepted attack the flow sends nothing more.
    if (failure !== undefined && isAttackAccepted(failure.error)) throw failure.error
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
    if (changedPending) {
      await attempt("replacing the changed SetPeripheryConfig challenge", async () => {
        if ((await challenge(ctx, changed)) === undefined) return
        await send(admin, setPrices(ctx, current))
        console.log("ok cleanup: changed SetPeripheryConfig challenge replaced")
      })
    }
    if (problems.length > 0) {
      const cleanup = `cleanup failed: ${problems.join("; ")}`
      throw new Error(failure === undefined ? cleanup : `${message(failure.error)}; ${cleanup}`)
    }
    if (failure !== undefined) throw failure.error
  },
  { secondPillar: true, fixedSurplus: true },
)
