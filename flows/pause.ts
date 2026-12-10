import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { Hash, settlement } from "znn-typescript-sdk"
import { CONFIRMATION_DEPTH, DOMAIN_ID, WITHDRAWAL_DELAY, keyPair, waitFor, waitHeight } from "../src/devnet.js"
import {
  ONE_ZNN,
  batchNumber,
  depositTo,
  executorDown,
  expectRefund,
  expectStatus,
  flow,
  release,
  relay,
  relayTemplate,
  send,
  step,
  user,
  waitPauseSettable,
  withdrawalState,
  type PauseScopeName,
} from "./lib.js"

type Scope = PauseScopeName
const SCOPES: Record<Scope, number> = {
  submit: settlement.PauseScope.PAUSE_SUBMIT,
  relay: settlement.PauseScope.PAUSE_RELAY,
}

flow("pause", async (ctx) => {
  const api = ctx.zenon.embedded.settlement
  const admin = keyPair("admin")
  const flags = async (): Promise<Record<Scope, boolean>> => {
    const domain = (await api.getPauseState()).domains.find((d) => d.domainId === DOMAIN_ID)
    return { submit: domain?.submitPaused ?? false, relay: domain?.relayPaused ?? false }
  }
  const expected = { submit: false, relay: false }
  // A set first waits out the cooldown after the scope's last pause,
  // global or domain 1's, ended.
  const setPause = (scope: Scope, active: boolean) =>
    step(`${scope} pause ${active ? "on" : "off"}`, async () => {
      if (active) await waitPauseSettable(ctx, false, scope)
      await send(admin, api.pause(DOMAIN_ID, false, SCOPES[scope], active))
      expected[scope] = active
      assert.deepEqual(await flags(), expected, "pause state of the domain")
    })

  try {
    const left = await flags()
    for (const scope of ["submit", "relay"] as const) {
      if (!left[scope]) continue
      await send(admin, api.pause(DOMAIN_ID, false, SCOPES[scope], false))
      console.log(`ok cleared a ${scope} pause left from an earlier run`)
    }

    // Settlement refuses every input under a submit pause, so the
    // deposit lands before the pause, while the stopped executor cannot
    // submit it. The executor restarts with the pause in force.
    const { refund, nextBatchId } = await executorDown(ctx.executor, "stop", async () => {
      const refund = await depositTo(ctx, "deposit to a missing contract", Hash.parse(randomBytes(32).toString("hex")), ONE_ZNN / 10n, (r) => {
        expectStatus(r, "VALIDATION_FAILED")
        assert.equal(r.events.length, 0, "events of the refused deposit")
        expectRefund(r, user.address, ONE_ZNN / 10n)
      })
      await setPause("submit", true)
      const nextBatchId = (await api.getDomainInfo(DOMAIN_ID))?.inputCursor?.nextBatchId
      assert.equal(typeof nextBatchId, "number", "nextBatchId before the hold")
      return { refund, nextBatchId }
    })
    const pending = await refund.at("pending")
    const height = (await ctx.zenon.ledger.getFrontierMomentum()).height
    await waitHeight(height + CONFIRMATION_DEPTH + 6)
    await step("submit pause holds the batch", async () => {
      assert.equal((await ctx.gateway.getReceipt(pending.sendHash)).unverified.tag, "pending", "receipt tag")
      assert.equal((await api.getDomainInfo(DOMAIN_ID))?.inputCursor?.nextBatchId, nextBatchId, "nextBatchId")
    })

    await setPause("relay", true)
    await setPause("submit", false)
    const latest = await refund.at("latest")
    await waitFor(`batch ${latest.batchId} to finalize on Settlement`, Number(WITHDRAWAL_DELAY) * 10_000 + 300_000, async () =>
      (await api.getBatch(DOMAIN_ID, batchNumber(latest.batchId)))?.isFinalized ? true : undefined,
    )

    const id = latest.outbox[0].outboxId
    await step("relay pause blocks RelayMessage", async () => {
      await send(user, (await relayTemplate(ctx, id)).tx, false)
      assert.equal(await withdrawalState(ctx, id), "unprocessed", "withdrawal state")
    })

    // The relay pause is set again only after its cooldown, so the
    // executor stays stopped meanwhile and cannot relay or release.
    const releasedBefore = await executorDown(ctx.executor, "stop", async () => {
      await setPause("relay", false)
      const releasedBefore = await relay(ctx, "refund", id)
      await setPause("relay", true)
      assert.equal(
        await withdrawalState(ctx, id),
        "queued",
        "withdrawal state after the relay pause; with the executor stopped, only another sender could have released it",
      )
      await step("relay pause blocks ReleaseWithdrawals", async () => {
        await send(user, api.releaseWithdrawals(DOMAIN_ID), false)
        assert.equal(await withdrawalState(ctx, id), "queued", "withdrawal state")
      })
      return releasedBefore
    })

    await setPause("relay", false)
    await release(ctx, "refund", id, ONE_ZNN / 10n, releasedBefore)
  } finally {
    const now = await flags()
    for (const scope of ["submit", "relay"] as const) {
      if (!now[scope]) continue
      await send(admin, api.pause(DOMAIN_ID, false, SCOPES[scope], false))
      console.log(`ok cleanup: ${scope} pause cleared`)
    }
  }
})
