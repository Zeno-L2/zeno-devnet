import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import type { ReceiptResult } from "zeno-client"
import { Hash, settlement, type AccountBlockTemplate, type Address, type KeyPair } from "znn-typescript-sdk"
import { DOMAIN_ID, FALLBACK_DELAY, FEE_EPOCH_MOMENTUMS, PILLAR_NAME, keyPair } from "../src/devnet.js"
import {
  ADDRESS_CANNOT_CALL,
  FORBIDDEN_PARAMETER,
  SUBMIT_PAUSED,
  batchCommitment,
  domainPause,
  expectRefused,
  fuseIfLow,
  json,
  liftDomainPause,
  submitBatchTx,
  whileStopped,
} from "./attack-lib.js"
import {
  PLASMA_LIMIT,
  docker,
  executorDown,
  expectStatus,
  flow,
  isAttackAccepted,
  proposerPrimary,
  quiesce,
  send,
  serviceContainer,
  step,
  submitsAbove,
  track,
  user,
  waitPauseSettable,
  waitRound,
  type Ctx,
} from "./lib.js"

const DEV2 = "dev2"
const admin = keyPair("admin")
const executorB = keyPair("executorB")
const executorDev2 = keyPair("executorDev2")
// The momentums an attack may take from the frontier read before its
// send to its check height. S3 is sent only while its check height
// stays inside dev1's fee epoch and the fallback delay with this
// margin, since outside them Settlement would rightly accept it.
const LANDING_MARGIN = 5
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const epochOf = (height: number) => Math.floor(height / FEE_EPOCH_MOMENTUMS)

async function domainInfo(ctx: Ctx) {
  const info = await ctx.zenon.embedded.settlement.getDomainInfo(DOMAIN_ID)
  assert.ok(info !== null && info.inputCursor !== null, `domain ${DOMAIN_ID} info and input cursor`)
  return { ...info, inputCursor: info.inputCursor }
}

// Settlement's batch cursor and the record of its last batch, which no
// refused SubmitBatch may change.
async function cursor(ctx: Ctx): Promise<{ nextBatchId: number; last: string }> {
  const { nextBatchId } = (await domainInfo(ctx)).inputCursor
  const last = await ctx.zenon.embedded.settlement.getBatch(DOMAIN_ID, nextBatchId - 1)
  assert.ok(last !== null, `batch ${nextBatchId - 1} has no Settlement entry`)
  return { nextBatchId, last: json(last) }
}

async function members(ctx: Ctx) {
  return (await ctx.zenon.embedded.settlement.getExecutorSet()).list
}

// The primary at the check height, from the executor set read now.
async function primaryAt(ctx: Ctx, height: number): Promise<string | undefined> {
  return proposerPrimary(await members(ctx), DOMAIN_ID, epochOf(height))
}

async function expectPrimary(ctx: Ctx, label: string, checkHeight: number, want: string): Promise<void> {
  const got = await primaryAt(ctx, checkHeight)
  if (got !== want) {
    throw new Error(`${label}: the primary at check height ${checkHeight} is ${got}, but the round read before it had ${want}; the flow does not retry`)
  }
}

async function isRunning(id: string): Promise<boolean> {
  return (await docker("inspect", "-f", "{{.State.Running}}", id)) === "true"
}

const SERVICE = new Map([
  [executorB.address.toString(), "executor-b"],
  [executorDev2.address.toString(), "executor-dev2"],
])
const running = async (service: string) => isRunning(await serviceContainer(service))

// expectRefused, rechecking before a send from executor-b's or
// executor-dev2's account that the account's container is stopped.
function attack(ctx: Ctx, sender: KeyPair, tx: AccountBlockTemplate, reason: string, label: string) {
  const service = SERVICE.get(sender.address.toString())
  const sendIt = () => expectRefused(ctx, sender, tx, reason, label)
  return service === undefined ? sendIt() : whileStopped(service, running, sendIt)
}

const hasAddress = (list: Awaited<ReturnType<typeof members>>, address: Address) =>
  list.some((m) => m.executorAddress.toString() === address.toString())

function expectInput(r: ReceiptResult): void {
  expectStatus(r, "VALIDATION_FAILED")
  assert.equal(r.events.length, 0, `events of ${r.sendHash}`)
  assert.equal(r.outbox.length, 0, `outbox items of ${r.sendHash}`)
}

// domain 1's submit pause this flow set and has not lifted; unsure
// while a send for it failed.
let pauseSet: { unsure: boolean } | undefined

flow(
  "attack-submit",
  async (ctx) => {
    const api = ctx.zenon.embedded.settlement

    const body = async () => {
      await step("dev2 has an ACTIVE executor-set member with executor-dev2's address", async () => {
        const dev2 = (await members(ctx)).find(
          (m) =>
            m.pillarName === DEV2 &&
            m.executorAddress.toString() === executorDev2.address.toString() &&
            m.status === settlement.ExecutorStatus.ACTIVE,
        )
        if (dev2 === undefined) throw new Error("dev2 has no ACTIVE member with executor-dev2's address; run npm run flow:round-robin")
      })
      await step("executor-b sent an accepted SubmitBatch and is no member", async () => {
        const { accepted } = await submitsAbove(ctx, executorB.address, 0)
        if (accepted < 1 || hasAddress(await members(ctx), executorB.address)) {
          throw new Error(
            `executor-b has ${accepted} accepted SubmitBatch sends and is${hasAddress(await members(ctx), executorB.address) ? "" : " not"} a member; run npm run flow:executor-replacement`,
          )
        }
      })
      await step("executor-b and executor-dev2 are stopped and fused", async () => {
        for (const service of ["executor-b", "executor-dev2"]) {
          const id = await serviceContainer(service)
          if (await isRunning(id)) throw new Error(`${service} is running; this flow sends from its account only while it is stopped`)
        }
        await fuseIfLow(ctx, executorB.address, "executor-b")
        await fuseIfLow(ctx, executorDev2.address, "executor-dev2")
      })
      await step("domain 1 is the only domain and its global and domain input counts agree", async () => {
        const domains = (await api.getAllDomains()).list.map((d) => d.domainId)
        assert.deepEqual(domains, [DOMAIN_ID], "registered domains")
        await quiesce(ctx, 600_000)
        const { inputCursor } = await domainInfo(ctx)
        const last = await api.getBatch(DOMAIN_ID, inputCursor.nextBatchId - 1)
        assert.ok(last !== null, `batch ${inputCursor.nextBatchId - 1} has no Settlement entry`)
        assert.equal(last.lastInputSeq + 1, inputCursor.consumedInputCount, "the last batch's global lastInputSeq + 1 against the domain's consumed count")
      })
      // Settlement would accept the pause set from here on, so the wait
      // does not fall inside dev2's turn below.
      await waitPauseSettable(ctx, false, "submit")

      const round = await step("a fee epoch at most 20 momentums in with dev1 the primary", () => waitRound(ctx, 20, PILLAR_NAME))
      console.log(`ok dev1 is the primary at momentum ${round.height} in fee epoch ${round.epoch}`)

      const held = await executorDown(ctx.executor, "stop", async () => {
        const before = await domainInfo(ctx)
        // The held input is the only one V covers, so every earlier
        // input must already be in a batch.
        assert.equal(before.inputCursor.consumedInputCount, before.receivedInputCount, "inputs not yet in a batch before the held input")
        const g = BigInt(before.receivedInputCount)
        const input = await step(`held input ${g} admitted`, async () => {
          const target = Hash.parse(randomBytes(32).toString("hex"))
          const { hash } = await send(user, api.callL2(DOMAIN_ID, target, PLASMA_LIMIT, new Uint8Array()))
          const info = await domainInfo(ctx)
          assert.equal(BigInt(info.receivedInputCount), g + 1n, "receivedInputCount after the held input")
          assert.ok(info.backlogSinceHeight > 0, `backlogSinceHeight is ${info.backlogSinceHeight}`)
          return { tracked: track(ctx, "held input", hash, expectInput), backlogSince: info.backlogSinceHeight }
        })
        const start = await cursor(ctx)
        const preStateRoot = (await api.getBatch(DOMAIN_ID, start.nextBatchId - 1))!.postStateRoot
        // V: the next batch over the held input alone, which Settlement
        // would accept from an entitled sender.
        const valid = (sender: KeyPair, batchId = BigInt(start.nextBatchId)) =>
          submitBatchTx(
            batchCommitment({
              domainId: DOMAIN_ID,
              batchId,
              firstInputSeq: g,
              lastInputSeq: g,
              preStateRoot,
              daMode: settlement.DAMode.BEST_EFFORT,
              executor: sender.address,
            }),
          )
        const unchanged = (label: string) =>
          step(`${label}: batch cursor and batch ${start.nextBatchId - 1} unchanged`, async () => {
            assert.deepEqual(await cursor(ctx), start, `${label}: Settlement's batch cursor or last batch`)
          })

        // S3: dev2's own executor address, in dev1's turn, before the
        // fallback opens.
        const frontier = (await ctx.zenon.ledger.getFrontierMomentum()).height
        if (
          frontier + LANDING_MARGIN - input.backlogSince >= Number(FALLBACK_DELAY) ||
          epochOf(frontier + LANDING_MARGIN) !== round.epoch
        ) {
          throw new Error(
            `S3 cannot land inside dev1's fee epoch ${round.epoch} within ${FALLBACK_DELAY} momentums of the admission at ${input.backlogSince}: the frontier is at ${frontier}; run the flow again`,
          )
        }
        const s3 = await attack(ctx, executorDev2, valid(executorDev2), ADDRESS_CANNOT_CALL, "S3 executor-dev2 submits V out of turn")
        await step("S3 met the turn check alone", async () => {
          assert.ok(s3 !== null)
          await expectPrimary(ctx, "S3", s3.checkHeight, PILLAR_NAME)
          const dev2 = (await members(ctx)).find((m) => m.pillarName === DEV2)
          assert.ok(dev2 !== undefined && dev2.executorAddress.toString() === executorDev2.address.toString(), "dev2's member names executor-dev2")
          assert.ok(
            s3.checkHeight - input.backlogSince < Number(FALLBACK_DELAY),
            `S3 check height ${s3.checkHeight} is ${s3.checkHeight - input.backlogSince} momentums after the admission at ${input.backlogSince}, not under ${FALLBACK_DELAY}`,
          )
        })
        await unchanged("S3")

        // S1 and S2: senders no member names, in dev1's turn.
        for (const [label, sender] of [
          ["S1 user submits V", user],
          ["S2 deregistered executor-b submits V", executorB],
        ] as const) {
          const name = label.slice(0, 2)
          assert.equal(hasAddress(await members(ctx), sender.address), false, `${name}: a member has the sender's address`)
          const refusal = await attack(ctx, sender, valid(sender), ADDRESS_CANNOT_CALL, label)
          await step(`${name} met the executor check alone`, async () => {
            assert.ok(refusal !== null)
            assert.equal(hasAddress(await members(ctx), sender.address), false, `${name}: a member has the sender's address after`)
            await expectPrimary(ctx, name, refusal.checkHeight, PILLAR_NAME)
          })
          await unchanged(name)
        }

        // S4 and P2 in dev2's turn.
        const turn = await step("a fee epoch at most 30 momentums in with dev2 the primary", () => waitRound(ctx, 30, DEV2))
        console.log(`ok dev2 is the primary at momentum ${turn.height} in fee epoch ${turn.epoch}`)
        const s4 = await attack(
          ctx,
          executorDev2,
          valid(executorDev2, BigInt(start.nextBatchId - 1)),
          FORBIDDEN_PARAMETER,
          `S4 executor-dev2 resubmits batch ${start.nextBatchId - 1} in its turn`,
        )
        await step("S4 met the batch id check alone", async () => {
          assert.ok(s4 !== null)
          await expectPrimary(ctx, "S4", s4.checkHeight, DEV2)
          const d = (await api.getPauseState()).domains.find((x) => x.domainId === DOMAIN_ID)
          assert.equal(d?.submitPaused ?? false, false, "S4: domain 1's submit pause")
          assert.equal((await api.getPauseState()).global?.submitPaused ?? false, false, "S4: the global submit pause")
        })
        await unchanged("S4")

        await waitPauseSettable(ctx, false, "submit")
        await step("domain 1's submit pause set", async () => {
          pauseSet = { unsure: true }
          await send(admin, domainPause(ctx, "submit", true))
          pauseSet = { unsure: false }
        })
        const p2 = await attack(ctx, executorDev2, valid(executorDev2), SUBMIT_PAUSED, "P2 executor-dev2 submits V in its turn under the submit pause")
        await step("P2 met the submit pause alone", async () => {
          assert.ok(p2 !== null)
          await expectPrimary(ctx, "P2", p2.checkHeight, DEV2)
        })
        await unchanged("P2")
        await step("domain 1's submit pause lifted", async () => {
          pauseSet = { unsure: true }
          await send(admin, domainPause(ctx, "submit", false))
          const d = (await api.getPauseState()).domains.find((x) => x.domainId === DOMAIN_ID)
          assert.equal(d?.submitPaused ?? false, false, "domain 1's submit pause after the lift")
          pauseSet = undefined
        })
        return input.tracked
      })

      await held.at("latest")
    }

    let failure: { error: unknown } | undefined
    try {
      await body()
    } catch (error) {
      failure = { error }
    }
    // After an accepted attack the flow sends nothing more.
    if (failure !== undefined && isAttackAccepted(failure.error)) throw failure.error
    if (pauseSet !== undefined) {
      try {
        await liftDomainPause(ctx, "submit", pauseSet.unsure)
      } catch (e) {
        const cleanup = `lifting domain ${DOMAIN_ID}'s submit pause failed: ${message(e)}`
        throw new Error(failure === undefined ? cleanup : `${message(failure.error)}; ${cleanup}`)
      }
    }
    if (failure !== undefined) throw failure.error
  },
  { secondPillar: true, fixedSurplus: true },
)
