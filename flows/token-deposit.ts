import assert from "node:assert/strict"
import { AccountBlockTemplate, TOKEN_ADDRESS, settlement, type TokenStandard } from "znn-typescript-sdk"
import { DOMAIN_ID, publishBlock, waitFor } from "../src/devnet.js"
import {
  BALANCE_LEAF_BYTES,
  balanceAt,
  buyStorage,
  deployVault,
  depositTo,
  expectDeposited,
  flow,
  send,
  step,
  user,
  unreceivedFrom,
  type Ctx,
} from "./lib.js"

const SYMBOL = "ZDEV"
const DECIMALS = 8
const SUPPLY = 1_000_000n * 10n ** 8n
const AMOUNT = 100n * 10n ** 8n
const UNCAPPED = 2n ** 256n - 1n

// The token user issued with symbol ZDEV, if any.
async function ownToken(ctx: Ctx): Promise<TokenStandard | undefined> {
  const tokens = await ctx.zenon.embedded.token.getByOwner(user.address)
  return tokens.list.find((t) => t.symbol === SYMBOL)?.tokenStandard
}

flow("token-deposit", async (ctx) => {
  const api = ctx.zenon.embedded.settlement
  const zts = await step(`user's ${SYMBOL} token`, async () => {
    const found = await ownToken(ctx)
    if (found !== undefined) {
      console.log(`ok reusing ${SYMBOL} ${found}`)
      return found
    }
    await send(user, ctx.zenon.embedded.token.issueToken("zeno-devnet", SYMBOL, "", SUPPLY, SUPPLY, DECIMALS, false, false, false))
    const issued = await ownToken(ctx)
    assert.ok(issued !== undefined, `no ${SYMBOL} token owned by ${user.address} after IssueToken`)
    console.log(`ok issued ${SYMBOL} ${issued}`)
    return issued
  })
  // IssueToken mints the supply as a send from the Token contract, so
  // the user's balance holds it only after the user receives that send.
  await step(`user holds at least ${AMOUNT} ${SYMBOL}`, async () => {
    const balance = async () =>
      (await ctx.zenon.ledger.getAccountInfoByAddress(user.address))?.balanceInfoMap[zts.toString()]?.balance ?? 0n
    if ((await balance()) >= AMOUNT) return
    const unreceived = await ctx.zenon.ledger.getUnreceivedBlocksByAddress(user.address)
    const sends = unreceivedFrom(unreceived.list, TOKEN_ADDRESS, zts)
    assert.ok(sends.length > 0, `user holds less than ${AMOUNT} ${SYMBOL} and has no unreceived ${SYMBOL} send from the Token contract`)
    for (const hash of sends) {
      console.log(`ok received ${SYMBOL} send ${hash} in ${await publishBlock(user, AccountBlockTemplate.receive(hash))}`)
    }
    await waitFor(`user's ${SYMBOL} balance to reach ${AMOUNT}`, 120_000, async () => ((await balance()) >= AMOUNT ? true : undefined))
  })
  const asset = settlement.assetIdFromZts(zts)
  const deposited = async () => (await api.getAssetInfo(DOMAIN_ID, asset))?.totalDeposited ?? 0n

  const vault = await deployVault(ctx, "vault")
  await buyStorage(ctx, vault, BALANCE_LEAF_BYTES)
  const before = await deposited()

  const deposit = await depositTo(
    ctx,
    `${SYMBOL} deposit sent`,
    vault.contractId,
    AMOUNT,
    (r) => {
      expectDeposited(vault, r, AMOUNT, asset)
      assert.equal(r.outbox.length, 0, "outbox items")
    },
    zts,
  )
  await step(`${SYMBOL} totalDeposited grew by the deposit and the asset is uncapped`, async () => {
    assert.equal((await deposited()) - before, AMOUNT, "totalDeposited growth")
    const info = await api.getAssetInfo(DOMAIN_ID, asset)
    assert.equal(info?.maxBatchWithdrawal, UNCAPPED, "maxBatchWithdrawal")
  })
  for (const tag of ["latest", "finalized"] as const) {
    await deposit.at(tag)
    await step(`${SYMBOL} balance read at ${tag}`, async () => {
      assert.equal(await balanceAt(ctx, vault, user.address, tag, asset), AMOUNT, "balance")
    })
  }
})
