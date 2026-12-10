import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { Hash, ZNN_ZTS, type KeyPair } from "znn-typescript-sdk"
import { DOMAIN_ID, keyPair } from "../src/devnet.js"
import {
  ONE_ZNN,
  PLASMA_LIMIT,
  executorDown,
  expectRefund,
  expectStatus,
  flow,
  pairInOneMomentum,
  send,
  step,
  track,
  user,
  type Tracked,
} from "./lib.js"

flow("force-inclusion", async (ctx) => {
  const api = ctx.zenon.embedded.settlement
  const admin = keyPair("admin")
  const contractId = Hash.parse(randomBytes(32).toString("hex"))
  const amount = ONE_ZNN / 10n
  const counts = async () => {
    const info = await api.getDomainInfo(DOMAIN_ID)
    assert.ok(info !== null && info.inputCursor !== null, `domain ${DOMAIN_ID} info`)
    return { received: info.receivedInputCount, consumed: info.inputCursor.consumedInputCount }
  }

  const senders = [
    { name: "user", kp: user },
    { name: "admin", kp: admin },
  ]
  const deposit = async (kp: KeyPair): Promise<{ hash: Hash; tracked: Tracked }> => {
    const { hash } = await send(kp, api.deposit(DOMAIN_ID, contractId, PLASMA_LIMIT, ZNN_ZTS, amount))
    const tracked = track(ctx, `deposit from ${kp.address}`, hash, (r) => {
      expectStatus(r, "VALIDATION_FAILED")
      assert.equal(r.events.length, 0, "events of the refused deposit")
      expectRefund(r, kp.address, amount)
    })
    return { hash, tracked }
  }
  // The momentum height that confirmed a send.
  const heightOf = async ({ hash }: { hash: Hash }) => {
    const block = await ctx.zenon.ledger.getAccountBlockByHash(hash)
    assert.ok(block?.confirmationDetail != null, `send ${hash} confirmation`)
    return block.confirmationDetail.momentumHeight
  }

  const { sent, pair } = await executorDown(ctx.executor, "stop", async () => {
    const before = await counts()
    const sends = await step("pairs of deposits sent in parallel while the executor is stopped, one pair in one momentum", () =>
      pairInOneMomentum(async () => {
        const [first, second] = await Promise.all(senders.map(({ kp }) => deposit(kp)))
        return [first, second]
      }, heightOf),
    )
    await step("Settlement accepted every input and consumed none", async () => {
      const after = await counts()
      assert.equal(after.received - before.received, sends.sent.length, "receivedInputCount growth")
      assert.equal(after.consumed, before.consumed, "consumedInputCount")
    })
    return sends
  })

  const pairs = sent.length / 2
  const receipts = await Promise.all(pair.map(({ tracked }) => tracked.at("latest")))
  await step("inputs executed in canonical order", async () => {
    const keys = await Promise.all(
      receipts.map(async (r) => {
        const block = await ctx.zenon.ledger.getAccountBlockByHash(Hash.parse(r.sendHash))
        assert.ok(block?.confirmationDetail != null, `send ${r.sendHash} confirmation`)
        const height = BigInt(block.confirmationDetail.momentumHeight)
        const heightBytes = Buffer.alloc(8)
        heightBytes.writeBigUInt64BE(BigInt(block.height))
        return { height, key: Buffer.concat([block.address.getBytes(), heightBytes, block.hash.getBytes()]) }
      }),
    )
    assert.equal(keys[0].height, keys[1].height, "the pair's confirmation momentum")
    const [first, second] = Buffer.compare(keys[0].key, keys[1].key) < 0 ? [0, 1] : [1, 0]
    assert.ok(receipts[first].globalInputIndex < receipts[second].globalInputIndex, "the smaller canonical key has the smaller globalInputIndex")
    console.log(
      `ok canonical order: ${senders[first].name} then ${senders[second].name}, momentum ${keys[first].height}, ${pairs} ${pairs === 1 ? "pair" : "pairs"} sent`,
    )
  })
})
