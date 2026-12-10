import assert from "node:assert/strict"
import { OutboxKind, decodeOutboxMessage, prepareCall, type ReceiptResult } from "zeno-client"
import { Hash } from "znn-typescript-sdk"
import { DOMAIN_ID, WITHDRAWAL_DELAY, keyPair, waitFor } from "../src/devnet.js"
import {
  FORBIDDEN_PARAMETER,
  OUTBOX_PROCESSED,
  RELAY_PAUSED,
  corruptProof,
  domainPause,
  expectRefused,
  liftDomainPause,
  withdrawalMessage,
} from "./attack-lib.js"
import {
  BALANCE_LEAF_BYTES,
  ONE_ZNN,
  PLASMA_LIMIT,
  ZNN_ASSET,
  batchNumber,
  buyStorage,
  confirmHeld,
  depositTo,
  deployVault,
  executorDown,
  expectStatus,
  flow,
  isAttackAccepted,
  relayTemplate,
  release,
  send,
  step,
  track,
  user,
  waitPauseSettable,
  withdrawalState,
  type Ctx,
  type Vault,
} from "./lib.js"

const admin = keyPair("admin")
const recipient = keyPair("recipient").address
const AMOUNT = (3n * ONE_ZNN) / 10n
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

// domain 1's relay pause this flow set and has not lifted; unsure while
// a send for it failed.
let pauseSet: { unsure: boolean } | undefined

function withdraw(ctx: Ctx, vault: Vault, label: string) {
  return step(`${label} withdraw call sent`, async () => {
    const tx = ctx.zenon.embedded.settlement.callL2(
      DOMAIN_ID,
      vault.contractId,
      PLASMA_LIMIT,
      prepareCall(vault.iface, "withdraw", [ZNN_ASSET.getBytes(), AMOUNT, recipient.toString()]),
    )
    const { hash } = await send(user, tx)
    return track(ctx, label, hash, (r: ReceiptResult) => {
      expectStatus(r, "SUCCESS")
      assert.equal(r.outbox.length, 1, `${label} outbox items`)
      const item = r.outbox[0]
      assert.equal(item.kind, "L1_WITHDRAWAL", `${label} outbox kind`)
      assert.equal(item.recipient, recipient.toString(), `${label} outbox recipient`)
      assert.equal(item.amount, AMOUNT.toString(), `${label} outbox amount`)
    })
  })
}

async function proven(ctx: Ctx, outboxId: string): Promise<{ message: Buffer; proof: Buffer }> {
  const p = await ctx.gateway.getOutboxProof(outboxId)
  if ("unverified" in p) throw new Error(`the outbox proof of ${outboxId} is not checked against Settlement's root`)
  return { message: Buffer.from(p.message, "hex"), proof: Buffer.from(p.inclusionProof, "hex") }
}

async function relayPaused(ctx: Ctx): Promise<boolean> {
  const state = await ctx.zenon.embedded.settlement.getPauseState()
  const d = state.domains.find((x) => x.domainId === DOMAIN_ID)
  return (d?.relayPaused ?? false) || (state.global?.relayPaused ?? false)
}

flow(
  "attack-relay",
  async (ctx) => {
    const api = ctx.zenon.embedded.settlement

    const body = async () => {
      const vault = await deployVault(ctx, "vault")
      await buyStorage(ctx, vault, BALANCE_LEAF_BYTES)
      await depositTo(ctx, "deposit sent", vault.contractId, ONE_ZNN, (r) => expectStatus(r, "SUCCESS"))

      // W1 and W2 reach Settlement in one batch.
      const [t1, t2] = await executorDown(ctx.executor, "stop", () =>
        confirmHeld(async () => [await withdraw(ctx, vault, "W1"), await withdraw(ctx, vault, "W2")]),
      )
      const [r1, r2] = [await t1.at("latest"), await t2.at("latest")]
      if (r1.batchId !== r2.batchId) throw new Error(`the executor cut the two withdrawals apart (batches ${r1.batchId} and ${r2.batchId}); run the flow again`)
      const batchId = batchNumber(r1.batchId)
      const w1 = r1.outbox[0].outboxId
      const w2 = r2.outbox[0].outboxId
      const batch = await api.getBatch(DOMAIN_ID, batchId)
      assert.ok(batch !== null, `batch ${batchId} has no Settlement entry`)
      console.log(`ok W1 and W2 in batch ${batchId}, final at momentum ${batch.finalizeAtHeight}`)
      await waitPauseSettable(ctx, false, "relay")

      // Nothing but this flow relays or releases from here.
      await executorDown(ctx.executor, "stop", async () => {
        const unprocessed = (label: string, id: string) =>
          step(`${label}: ${id} still unprocessed`, async () => assert.equal(await withdrawalState(ctx, id), "unprocessed", `${label}: state of ${id}`))

        await step("no relay pause and W1 unprocessed before R1", async () => {
          assert.equal(await relayPaused(ctx), false, "relay pause")
          assert.equal(await withdrawalState(ctx, w1), "unprocessed", "W1 state")
        })
        const early = await relayTemplate(ctx, w1)
        let lateR1 = false
        const refusedR1 = await expectRefused(ctx, user, early.tx, FORBIDDEN_PARAMETER, "R1 W1 relayed before finality", async (checkHeight) => {
          if (checkHeight < batch.finalizeAtHeight) return undefined
          lateR1 = true
          return `check height ${checkHeight} is at or past finality ${batch.finalizeAtHeight}`
        })
        if (lateR1 || refusedR1 === null) throw new Error("the relay landed after finality; run the flow again")
        await step("R1 met the finality check alone", async () => {
          assert.ok(
            refusedR1.checkHeight < batch.finalizeAtHeight,
            `R1 check height ${refusedR1.checkHeight}, finality at ${batch.finalizeAtHeight}`,
          )
        })
        await unprocessed("R1", w1)

        await step(`batch ${batchId} finalized on Settlement`, () =>
          waitFor(`batch ${batchId} to finalize on Settlement`, Number(WITHDRAWAL_DELAY) * 10_000 + 300_000, async () =>
            (await api.getBatch(DOMAIN_ID, batchId))?.isFinalized ? true : undefined,
          ),
        )
        const genuine = await proven(ctx, w1)
        const decoded = decodeOutboxMessage(genuine.message)
        if (decoded.kind !== OutboxKind.L1_WITHDRAWAL) throw new Error(`W1's proven message is kind ${decoded.kind}, not a withdrawal`)
        const forged = withdrawalMessage({
          sourceContract: decoded.sourceContract.getBytes(),
          inputIndex: decoded.inputIndex,
          outboxIndex: decoded.outboxIndex,
          recipient: user.address,
          assetId: decoded.assetId,
          amount: decoded.amount * 2n,
        })
        const finalAt = async (label: string, checkHeight: number) =>
          assert.ok(checkHeight >= batch.finalizeAtHeight, `${label} check height ${checkHeight} is before finality at ${batch.finalizeAtHeight}`)
        const r2 = await expectRefused(
          ctx,
          user,
          api.relayMessage(DOMAIN_ID, BigInt(batchId), forged, genuine.proof),
          FORBIDDEN_PARAMETER,
          "R2 W1 forged to pay user twice the amount, with its genuine proof",
        )
        await step("R2 met the proof check alone", async () => finalAt("R2", r2!.checkHeight))
        await unprocessed("R2", w1)
        const r3 = await expectRefused(
          ctx,
          user,
          api.relayMessage(DOMAIN_ID, BigInt(batchId), genuine.message, corruptProof(genuine.proof)),
          FORBIDDEN_PARAMETER,
          "R3 W1 with a corrupted proof",
        )
        await step("R3 met the proof check alone", async () => finalAt("R3", r3!.checkHeight))
        await unprocessed("R3", w1)

        const releasedBefore = await step("W1 relayed and queued", async () => {
          const info = await api.getAssetInfo(DOMAIN_ID, ZNN_ASSET)
          assert.ok(info !== null, `domain ${DOMAIN_ID} ZNN asset info`)
          await send(user, (await relayTemplate(ctx, w1)).tx)
          assert.equal(await withdrawalState(ctx, w1), "queued", "W1 state")
          return info.totalReleased
        })

        await waitPauseSettable(ctx, false, "relay")
        await step("domain 1's relay pause set", async () => {
          pauseSet = { unsure: true }
          await send(admin, domainPause(ctx, "relay", true))
          pauseSet = { unsure: false }
        })
        await unprocessed("before P6", w2)
        await expectRefused(ctx, user, (await relayTemplate(ctx, w2)).tx, RELAY_PAUSED, "P6 W2 relayed under the relay pause")
        await unprocessed("P6", w2)
        await step("W1 queued before P7", async () => assert.equal(await withdrawalState(ctx, w1), "queued", "W1 state"))
        await expectRefused(ctx, user, api.releaseWithdrawals(DOMAIN_ID), RELAY_PAUSED, "P7 ReleaseWithdrawals under the relay pause")
        await step("P7 released nothing", async () => assert.equal(await withdrawalState(ctx, w1), "queued", "W1 state"))
        await step("domain 1's relay pause lifted", async () => {
          pauseSet = { unsure: true }
          await send(admin, domainPause(ctx, "relay", false))
          assert.equal(await relayPaused(ctx), false, "relay pause after the lift")
          pauseSet = undefined
        })

        await step("W2 relayed and queued", async () => {
          await send(user, (await relayTemplate(ctx, w2)).tx)
          assert.equal(await withdrawalState(ctx, w2), "queued", "W2 state")
        })
        await step("W1 processed and the batch's contract total stays within the cap before R4", async () => {
          assert.equal(await api.isOutboxProcessed(Hash.parse(w1)), true, "W1 processed")
          const info = await api.getAssetInfo(DOMAIN_ID, ZNN_ASSET)
          assert.ok(info !== null && 3n * AMOUNT <= info.maxBatchWithdrawal, `W1 twice and W2 exceed the cap ${info?.maxBatchWithdrawal}`)
        })
        await expectRefused(ctx, user, (await relayTemplate(ctx, w1)).tx, OUTBOX_PROCESSED, "R4 W1 relayed a second time")

        await release(ctx, "W1", w1, AMOUNT, releasedBefore)
        await release(ctx, "W2", w2, AMOUNT, releasedBefore + AMOUNT)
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
    if (pauseSet !== undefined) {
      try {
        await liftDomainPause(ctx, "relay", pauseSet.unsure)
      } catch (e) {
        const cleanup = `lifting domain ${DOMAIN_ID}'s relay pause failed: ${message(e)}`
        throw new Error(failure === undefined ? cleanup : `${message(failure.error)}; ${cleanup}`)
      }
    }
    if (failure !== undefined) throw failure.error
  },
  { secondPillar: true, fixedSurplus: true },
)
