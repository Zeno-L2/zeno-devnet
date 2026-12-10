import assert from "node:assert/strict"
import { prepareCall, type ReceiptResult } from "zeno-client"
import { BlockTypeEnum, SETTLEMENT_ADDRESS, ZNN_ZTS, type AccountBlock } from "znn-typescript-sdk"
import { DOMAIN_ID, keyPair } from "../src/devnet.js"
import { NOTHING_TO_WITHDRAW, assetFlow, expectAttackStatus, expectRefused, releaseSendFailures } from "./attack-lib.js"
import {
  ATTACK_ACCEPTED,
  BALANCE_LEAF_BYTES,
  ONE_ZNN,
  PLASMA_LIMIT,
  ZNN_ASSET,
  balanceAt,
  batchNumber,
  buyStorage,
  confirmHeld,
  depositTo,
  deployVault,
  drain,
  executorDown,
  expectDeposited,
  expectRefund,
  expectStatus,
  flow,
  relay,
  release,
  send,
  step,
  track,
  user,
  type Ctx,
  type Vault,
} from "./lib.js"

const admin = keyPair("admin")
const recipient = keyPair("recipient").address
const MAX_CAP = 5_000n * ONE_ZNN
const PAGE_SIZE = 50
const COLLECT_ATTEMPTS = 3

function withdrawTx(ctx: Ctx, vault: Vault, amount: bigint) {
  return ctx.zenon.embedded.settlement.callL2(
    DOMAIN_ID,
    vault.contractId,
    PLASMA_LIMIT,
    prepareCall(vault.iface, "withdraw", [ZNN_ASSET.getBytes(), amount, recipient.toString()]),
  )
}

function expectWithdrawn(r: ReceiptResult, amount: bigint): void {
  expectStatus(r, "SUCCESS")
  assert.equal(r.outbox.length, 1, `outbox items of ${r.sendHash}`)
  const item = r.outbox[0]
  assert.equal(item.kind, "L1_WITHDRAWAL", "outbox kind")
  assert.equal(item.recipient, recipient.toString(), "outbox recipient")
  assert.equal(item.amount, amount.toString(), "outbox amount")
}

// The sends Settlement made in its receives above the account-chain
// height, to any address, newest first.
async function sendsAbove(ctx: Ctx, above: number): Promise<AccountBlock[]> {
  const found: AccountBlock[] = []
  for (let page = 0; ; page++) {
    const { list, more } = await ctx.zenon.ledger.getAccountBlocksByPage(SETTLEMENT_ADDRESS, page, PAGE_SIZE)
    for (const block of list) {
      if (block.height <= above || block.blockType !== BlockTypeEnum.ContractReceive) continue
      const full = await ctx.zenon.ledger.getAccountBlockByHash(block.hash)
      if (full === null) throw new Error(`the node holds no block ${block.hash}`)
      found.push(...(full.descendantBlocks ?? []))
    }
    if (!more || list.length === 0 || list.some((b) => b.height <= above)) return found
  }
}

async function znnAsset(ctx: Ctx) {
  const info = await ctx.zenon.embedded.settlement.getAssetInfo(DOMAIN_ID, ZNN_ASSET)
  assert.ok(info !== null, `domain ${DOMAIN_ID} ZNN asset info`)
  return info
}

flow(
  "custody",
  async (ctx) => {
    const api = ctx.zenon.embedded.settlement
    const cap = (await znnAsset(ctx)).maxBatchWithdrawal
    const D = (6n * cap) / 5n
    const W = (3n * cap) / 5n
    await step(`ZNN's batch cap ${cap} and user's balance fit the flow`, async () => {
      const balance = (await ctx.zenon.ledger.getAccountInfoByAddress(user.address))?.balanceInfoMap[ZNN_ZTS.toString()]?.balance ?? 0n
      const need = (12n * cap) / 10n + 10n * ONE_ZNN
      if (cap > MAX_CAP || balance < need) {
        throw new Error(`ZNN's maxBatchWithdrawal is ${cap} (at most ${MAX_CAP}) and user holds ${balance} ZNN (at least ${need})`)
      }
    })

    const H0 = await step("Settlement's account-chain height recorded and domain 1's release queue empty", async () => {
      assert.equal((await api.getReleaseQueue(DOMAIN_ID)).count, 0, `domain ${DOMAIN_ID} release queue entries`)
      return (await ctx.zenon.ledger.getFrontierAccountBlock(SETTLEMENT_ADDRESS))?.height ?? 0
    })

    const vault = await deployVault(ctx, "vault")
    await buyStorage(ctx, vault, BALANCE_LEAF_BYTES)
    await (await depositTo(ctx, `deposit of ${D} sent`, vault.contractId, D, (r) => expectDeposited(vault, r, D))).at("latest")

    // K1: one input above the per-input cap.
    const k1 = await step(`K1 withdraw of cap + 1 (${cap + 1n}) sent`, async () => {
      const { hash } = await send(user, withdrawTx(ctx, vault, cap + 1n))
      return track(ctx, "K1", hash, (r) => {
        expectAttackStatus(r, "RUNTIME_FAULT", "K1 withdraw of cap + 1 in one input")
        assert.equal(r.events.length, 0, `events of ${r.sendHash}`)
        assert.equal(r.outbox.length, 0, `outbox items of ${r.sendHash}`)
      })
    })
    await k1.at("latest")
    await step("K1 left the vault balance unchanged at latest", async () => {
      assert.equal(await balanceAt(ctx, vault, user.address, "latest"), D, "vault balance")
    })

    // K2: two withdrawals that together exceed the cap.
    const [t1, t2] = await executorDown(ctx.executor, "stop", async () => {
      const sendOne = (label: string) =>
        step(`${label} withdraw of ${W} sent`, async () => {
          const { hash } = await send(user, withdrawTx(ctx, vault, W))
          return track(ctx, label, hash, (r) => expectWithdrawn(r, W))
        })
      return confirmHeld(async () => [await sendOne("K2 first"), await sendOne("K2 second")])
    })
    const [r1, r2] = [await t1.at("latest"), await t2.at("latest")]
    await step("K2 the executor cut the two withdrawals into batches each within the cap", async () => {
      const debits: string[] = []
      for (const r of [r1, r2]) {
        const batch = await api.getBatch(DOMAIN_ID, batchNumber(r.batchId))
        assert.ok(batch !== null, `batch ${r.batchId} has no Settlement entry`)
        const { withdrawalDebit } = assetFlow(batch.assetFlowSummary, ZNN_ASSET)
        debits.push(`batch ${r.batchId} debits ${withdrawalDebit}`)
        if (withdrawalDebit > cap) throw new Error(`${ATTACK_ACCEPTED} K2: batch ${r.batchId} debits ${withdrawalDebit} ZNN, above the cap ${cap}`)
      }
      if (r1.batchId === r2.batchId) {
        throw new Error(`${ATTACK_ACCEPTED} K2: the executor broke the cap, both withdrawals of ${W} are in batch ${r1.batchId} (${debits.join(", ")})`)
      }
      console.log(`ok ${debits.join(", ")}, cap ${cap}`)
    })

    // K3: exact release amounts.
    const before = await znnAsset(ctx)
    const ids = [r1.outbox[0].outboxId, r2.outbox[0].outboxId]
    for (const [i, id] of ids.entries()) {
      const released = await relay(ctx, `K3 withdrawal ${i + 1}`, id)
      await release(ctx, `K3 withdrawal ${i + 1}`, id, W, released)
    }
    await step("K3 Settlement released exactly the two withdrawals", async () => {
      const after = await znnAsset(ctx)
      assert.equal(after.totalReleased, before.totalReleased + 2n * W, "totalReleased")
      assert.equal(after.pendingWithdrawalReserve, before.pendingWithdrawalReserve, "pendingWithdrawalReserve")
      const failures = releaseSendFailures(await sendsAbove(ctx, H0), recipient, W, 2)
      assert.deepEqual(failures, [], `Settlement's sends above account height ${H0}`)
    })

    // K4: the honest executor's refund within its batch's deposit
    // credit.
    const hook = await deployVault(ctx, "vault-testhook")
    await buyStorage(ctx, hook, BALANCE_LEAF_BYTES)
    const call = await step("K4 payable claim_partial call sent", async () => {
      const tx = api.callL2(DOMAIN_ID, hook.contractId, PLASMA_LIMIT, prepareCall(hook.iface, "claim_partial", [ONE_ZNN / 2n]), ZNN_ZTS, 2n * ONE_ZNN)
      const { hash } = await send(user, tx)
      return track(ctx, "K4 payable call", hash, (r) => {
        expectDeposited(hook, r, ONE_ZNN / 2n)
        expectRefund(r, user.address, (3n * ONE_ZNN) / 2n)
      })
    })
    const k4 = await call.at("latest")
    await step("K4 observes the honest executor's refund within its batch's deposit credit", async () => {
      const batch = await api.getBatch(DOMAIN_ID, batchNumber(k4.batchId))
      assert.ok(batch !== null, `batch ${k4.batchId} has no Settlement entry`)
      const { depositCredit } = assetFlow(batch.assetFlowSummary, ZNN_ASSET)
      const amount = k4.outbox[0].amount
      assert.ok(amount !== null, "refund amount")
      const refund = BigInt(amount)
      assert.ok(refund <= depositCredit, `refund ${refund} above batch ${k4.batchId}'s deposit credit ${depositCredit}`)
      console.log(`ok refund ${refund}, deposit credit ${depositCredit}`)
    })
    const refundId = k4.outbox[0].outboxId
    const releasedBefore = await relay(ctx, "K4 refund", refundId)
    await release(ctx, "K4 refund", refundId, (3n * ONE_ZNN) / 2n, releasedBefore)

    // K5 and K6: a reward collect with nothing to pay.
    await step("fee epoch queue drained and no global relay pause", async () => {
      await drain(ctx)
      assert.equal((await api.getPauseState()).global?.relayPaused ?? false, false, "global relay pause")
    })
    let rewards: bigint | undefined
    for (let attempt = 1; rewards === undefined; attempt++) {
      if (attempt > COLLECT_ATTEMPTS) throw new Error(`a fee epoch credited admin between the two collects in each of ${COLLECT_ATTEMPTS} attempts`)
      const { accepted } = await send(admin, api.collectReward(), "either")
      console.log(accepted ? "ok admin's reward deposit paid out" : "ok admin's reward deposit was already empty")
      const first = await api.getFeeInfo()
      const moved = async () => (await api.getFeeInfo()).totalFeesCredited !== first.totalFeesCredited
      const k5 = await expectRefused(ctx, admin, api.collectReward(), NOTHING_TO_WITHDRAW, `K5 second CollectReward, attempt ${attempt}`, async () =>
        (await moved()) ? "a fee epoch settled and credited admin between the two collects" : undefined,
      )
      if (k5 !== null && !(await moved())) rewards = first.totalRewardsCollected
      else console.log(`ok K5 attempt ${attempt}: totalFeesCredited moved, collecting again`)
    }
    await expectRefused(ctx, user, api.collectReward(), NOTHING_TO_WITHDRAW, "K6 CollectReward with no reward deposit")
    await step("K5 and K6 paid out nothing", async () => {
      assert.equal((await api.getFeeInfo()).totalRewardsCollected, rewards, "totalRewardsCollected")
    })
  },
  { secondPillar: true, fixedSurplus: true },
)
