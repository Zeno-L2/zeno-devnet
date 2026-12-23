import assert from "node:assert/strict"
import { encodeDeployCall } from "zeno-client"
import {
  BlockTypeEnum,
  SETTLEMENT_ADDRESS,
  SettlementContract,
  TOKEN_ADDRESS,
  ZNN_ZTS,
  type AccountBlock,
  type Hash,
} from "znn-typescript-sdk"
import { DOMAIN_ID, waitFor } from "../src/devnet.js"
import { BURN_AMOUNT, BURN_DEPOSIT, burnModule } from "./burn-module.js"
import {
  IMMUTABLE_METADATA,
  PLASMA_LIMIT,
  ZNN_ASSET,
  confirmedBlock,
  deployPayload,
  expectStatus,
  flow,
  relay,
  relayTemplate,
  send,
  step,
  totalDeposited,
  track,
  user,
  withdrawalState,
  type Ctx,
} from "./lib.js"

const PAGE_SIZE = 50
// The 8-byte data an embedded contract writes on its receive: 1 for
// an accepted call, 2 for a refused one.
const resultOf = (block: AccountBlock) => {
  const data = Buffer.from(block.data)
  return data.length === 8 ? data.readBigUInt64BE() : undefined
}

// The message a RelayMessage call's data carries, or undefined for any
// other call.
function relayedMessage(data: Buffer): Buffer | undefined {
  try {
    const decoded = SettlementContract.abi.decodeFunctionData("RelayMessage", data)
    return Buffer.from(String(decoded.message).replace(/^0x/, ""), "hex")
  } catch {
    return undefined
  }
}

// Settlement's receives above height whose paired send relays message.
async function relayReceives(ctx: Ctx, above: number, message: Buffer): Promise<AccountBlock[]> {
  const found: AccountBlock[] = []
  for (let page = 0; ; page++) {
    const { list, more } = await ctx.zenon.ledger.getAccountBlocksByPage(SETTLEMENT_ADDRESS, page, PAGE_SIZE)
    for (const block of list) {
      if (block.height <= above || block.blockType !== BlockTypeEnum.ContractReceive) continue
      const send = await ctx.zenon.ledger.getAccountBlockByHash(block.fromBlockHash)
      const relayed = send === null ? undefined : relayedMessage(send.data)
      if (relayed !== undefined && relayed.equals(message)) found.push(block)
    }
    if (!more || list.length === 0 || list.some((b) => b.height <= above)) return found
  }
}

async function byHash(ctx: Ctx, hash: Hash): Promise<AccountBlock> {
  const block = await ctx.zenon.ledger.getAccountBlockByHash(hash)
  if (block === null) throw new Error(`the node holds no block ${hash}`)
  return block
}

flow("burn", async (ctx) => {
  const api = ctx.zenon.embedded.settlement
  const start = await step("Settlement's account-chain height recorded", async () => {
    const frontier = await ctx.zenon.ledger.getFrontierAccountBlock(SETTLEMENT_ADDRESS)
    return frontier?.height ?? 0
  })

  const { contractId } = await deployPayload(ctx, "burn module", encodeDeployCall(IMMUTABLE_METADATA, burnModule()))

  const before = await totalDeposited(ctx)
  const call = await step(`payable call of ${BURN_DEPOSIT} sent`, async () => {
    const { hash } = await send(user, api.callL2(DOMAIN_ID, contractId, PLASMA_LIMIT, new Uint8Array(), ZNN_ZTS, BURN_DEPOSIT))
    assert.equal((await totalDeposited(ctx)) - before, BURN_DEPOSIT, "totalDeposited growth")
    return track(ctx, "burn call", hash, (r) => {
      expectStatus(r, "SUCCESS")
      assert.equal(r.events.length, 0, "events")
      assert.equal(r.outbox.length, 1, "outbox items")
      const item = r.outbox[0]
      assert.equal(item.kind, "L1_BURN", "outbox kind")
      assert.equal(item.sourceContract, contractId.toString(), "outbox sourceContract")
      assert.equal(item.assetId, ZNN_ASSET.toString(), "outbox assetId")
      assert.equal(item.amount, BURN_AMOUNT.toString(), "outbox amount")
      assert.equal(item.outboxIndex, 0, "outbox index")
    })
  })

  const id = (await call.at("latest")).outbox[0].outboxId
  const releasedBefore = await relay(ctx, "burn", id)
  await step("burn released", async () => {
    const info = await api.getAssetInfo(DOMAIN_ID, ZNN_ASSET)
    assert.ok(info !== null && info.totalReleased >= releasedBefore + BURN_AMOUNT, `totalReleased grew by less than ${BURN_AMOUNT}`)
    assert.equal(await withdrawalState(ctx, id), "released", "burn state")
  })

  const message = relayedMessage(Buffer.from((await relayTemplate(ctx, id)).tx.data))
  if (message === undefined) throw new Error("the relay template is not a RelayMessage call")
  const burnData = Buffer.from(ctx.zenon.embedded.token.burnToken(ZNN_ZTS, BURN_AMOUNT).data)
  await step(`one accepted relay burned ${BURN_AMOUNT} ZNN on L1`, async () => {
    const receives = await Promise.all((await relayReceives(ctx, start, message)).map((b) => confirmedBlock(ctx, b.hash)))
    const accepted = receives.filter((b) => resultOf(b) === 1n)
    assert.equal(accepted.length, 1, `accepted RelayMessage receives of the burn (of ${receives.length})`)
    // The executor decides from a confirmed height, so it can relay a
    // message already relayed; Settlement refuses that duplicate.
    for (const other of receives.filter((b) => b !== accepted[0])) {
      assert.equal(resultOf(other), 2n, `RelayMessage receive ${other.hash} is neither accepted nor refused`)
      assert.equal(other.descendantBlocks.length, 0, `refused RelayMessage receive ${other.hash} descendants`)
    }

    const [burn, ...rest] = accepted[0].descendantBlocks
    assert.ok(burn !== undefined && rest.length === 0, "the accepted relay has exactly one descendant")
    assert.equal(burn.toAddress.toString(), TOKEN_ADDRESS.toString(), "burn send's recipient")
    assert.equal(burn.tokenStandard.toString(), ZNN_ZTS.toString(), "burn send's token")
    assert.equal(BigInt(burn.amount.toString()), BURN_AMOUNT, "burn send's amount")
    assert.ok(Buffer.from(burn.data).equals(burnData), "burn send's data is Token's Burn")

    // A refused burn would refund Settlement with a descendant block.
    const tokenReceive = await waitFor("Token's receive of the burn in a momentum", 120_000, async () => {
      const received = (await byHash(ctx, burn.hash)).pairedAccountBlock
      if (received === undefined) return undefined
      const block = await byHash(ctx, received.hash)
      return block.confirmationDetail ? block : undefined
    })
    assert.equal(tokenReceive.descendantBlocks.length, 0, "Token's receive of the burn has descendants")
  })
})
