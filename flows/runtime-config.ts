import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { Hash, settlement } from "znn-typescript-sdk"
import {
  DOMAIN_FIELDS,
  DOMAIN_ID,
  RAISED_DOMAIN_FIELDS,
  RUNTIME_UPGRADE_DELAY,
  WITHDRAWAL_DELAY,
  domainRegistration,
  keyPair,
  waitHeight,
} from "../src/devnet.js"
import { assertNoRestart, executorMark, expectStatus, flow, send, step, track, user, type Ctx, type ExecutorMark } from "./lib.js"

// Above the Phase 1 max_input_gas and below the raised one.
const RAISED_PLASMA_LIMIT = 150_000_000n
const SCOPE = `RegisterDomain/${DOMAIN_ID}`
const admin = keyPair("admin")

async function domainInfo(ctx: Ctx) {
  const info = await ctx.zenon.embedded.settlement.getDomainInfo(DOMAIN_ID)
  assert.ok(info !== null, `domain ${DOMAIN_ID} info`)
  return info
}

// The due height of the unexpired RegisterDomain challenge that
// carries these fields and the devnet's delays, if one is pending.
async function pendingDue(ctx: Ctx, fields: settlement.StfSpecFields): Promise<number | undefined> {
  const paramsHash = settlement
    .settlementParamsHash("RegisterDomain", {
      domainId: DOMAIN_ID,
      ...fields,
      withdrawalDelay: WITHDRAWAL_DELAY,
      runtimeUpgradeDelay: RUNTIME_UPGRADE_DELAY,
    })
    .toString()
  const { list } = await ctx.zenon.embedded.settlement.getTimeChallengesInfo()
  return list.find((c) => c.methodName === SCOPE && !c.isExpired && c.paramsHash.toString() === paramsHash)?.dueHeight
}

// Moves domain 1 to fields through Settlement's time challenge: the
// first registerDomain starts it, the same call at its due height
// applies it. A challenge with these parameters left pending by an
// earlier run is completed, never sent again early, since Settlement
// refuses that send as not due.
async function reconfigure(ctx: Ctx, label: string, fields: settlement.StfSpecFields): Promise<void> {
  const api = ctx.zenon.embedded.settlement
  let due = await pendingDue(ctx, fields)
  if (due !== undefined) {
    console.log(`ok ${label}: the challenge is already pending, due at momentum ${due}`)
  } else {
    due = await step(`${label}: challenge started`, async () => {
      const before = (await domainInfo(ctx)).stfSpecHash.toString()
      await send(admin, api.registerDomain(domainRegistration(fields)))
      assert.equal((await domainInfo(ctx)).stfSpecHash.toString(), before, "stfSpecHash after the first send")
      const at = await pendingDue(ctx, fields)
      assert.ok(at !== undefined, `no pending ${SCOPE} challenge with this change's parameters`)
      console.log(`ok ${label}: due at momentum ${at}`)
      return at
    })
  }
  const dueHeight = due
  await step(`${label}: applied`, async () => {
    await waitHeight(dueHeight)
    await send(admin, api.registerDomain(domainRegistration(fields)))
    const info = await domainInfo(ctx)
    assert.equal(info.stfSpecHash.toString(), settlement.computeStfSpecHash(fields).toString(), "stfSpecHash")
    assert.deepEqual(
      settlement.decodeRuntimeConfig(info.runtimeConfig),
      settlement.decodeRuntimeConfig(fields.runtimeConfig),
      "runtimeConfig",
    )
  })
}

async function headOk(ctx: Ctx, label: string): Promise<void> {
  await step(label, async () => {
    const head = (await ctx.gateway.getHead(DOMAIN_ID)).unverified
    assert.equal(head.status, "OK", `gateway domain ${DOMAIN_ID} status`)
  })
}

async function unchanged(ctx: Ctx, mark: ExecutorMark, label: string): Promise<void> {
  await step(`${label}: no executor restart or halt`, () => assertNoRestart(ctx.executor, mark, label))
  await headOk(ctx, `${label}: gateway head OK`)
}

flow("runtime-config", async (ctx) => {
  const api = ctx.zenon.embedded.settlement
  const target = Hash.parse(randomBytes(32).toString("hex"))
  const probe = () => api.callL2(DOMAIN_ID, target, RAISED_PLASMA_LIMIT, new Uint8Array())
  const probeRefused = (label: string) =>
    step(label, async () => {
      const before = (await domainInfo(ctx)).receivedInputCount
      await send(user, probe(), false)
      assert.equal((await domainInfo(ctx)).receivedInputCount, before, "receivedInputCount")
    })

  const raised = settlement.computeStfSpecHash(RAISED_DOMAIN_FIELDS).toString()
  if ((await domainInfo(ctx)).stfSpecHash.toString() === raised) {
    console.log("ok domain 1 holds the raised runtime config from an earlier run; restoring the Phase 1 config first")
    await reconfigure(ctx, "restore max_input_gas left raised", DOMAIN_FIELDS)
  }

  await probeRefused(`probe with input gas ${RAISED_PLASMA_LIMIT} refused under the Phase 1 config`)
  const mark = await step("executor marked", () => executorMark(ctx.executor))
  await headOk(ctx, "gateway head OK before the change")

  await reconfigure(ctx, "raise max_input_gas", RAISED_DOMAIN_FIELDS)
  const admitted = await step(`probe with input gas ${RAISED_PLASMA_LIMIT} accepted under the raised config`, async () => {
    const { hash } = await send(user, probe())
    return track(ctx, "probe", hash, (r) => {
      expectStatus(r, "VALIDATION_FAILED")
      assert.equal(r.events.length, 0, "events")
      assert.equal(r.outbox.length, 0, "outbox items")
    })
  })
  await admitted.at("latest")
  await admitted.at("finalized")
  await unchanged(ctx, mark, "after the raise")

  await reconfigure(ctx, "restore max_input_gas", DOMAIN_FIELDS)
  await probeRefused(`probe with input gas ${RAISED_PLASMA_LIMIT} refused after the restore`)
  await unchanged(ctx, mark, "after the restore")
})
