import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import type { ReceiptResult } from "zeno-client"
import { AccountBlockTemplate, Hash, SETTLEMENT_ADDRESS, SettlementContract, ZNN_ZTS, settlement } from "znn-typescript-sdk"
import { DOMAIN_ID } from "../src/devnet.js"
import { FORBIDDEN_PARAMETER, expectRefused, payloadOverLimitCall, publishRefused } from "./attack-lib.js"
import { PLASMA_LIMIT, expectStatus, flow, send, step, totalDeposited, track, user, type Ctx } from "./lib.js"

// Above go-zenon's IsInputGasInBounds, which needs gas below 2^63 - 1.
const UNBOUNDED_GAS = 2n ** 63n
// One byte above MaxOnChainCommitmentSize (15 KiB).
const OVERSIZED_PAYLOAD = 15 * 1024 + 1

async function domain(ctx: Ctx) {
  const info = await ctx.zenon.embedded.settlement.getDomainInfo(DOMAIN_ID)
  assert.ok(info !== null, `domain ${DOMAIN_ID} info`)
  return info
}

// A CallL2 template built without the SDK's range checks, so the node
// sees a value the SDK refuses to send.
function rawCallL2(target: Hash, gas: bigint, payload: Uint8Array): AccountBlockTemplate {
  const data = SettlementContract.abi.encodeFunctionData("CallL2", [DOMAIN_ID, target.getBytes(), gas, payload])
  return AccountBlockTemplate.callContract(SETTLEMENT_ADDRESS, ZNN_ZTS, 0n, data)
}

function expectInput(r: ReceiptResult): void {
  expectStatus(r, "VALIDATION_FAILED")
  assert.equal(r.events.length, 0, `events of ${r.sendHash}`)
  assert.equal(r.outbox.length, 0, `outbox items of ${r.sendHash}`)
}

flow(
  "attack-inputs",
  async (ctx) => {
    const api = ctx.zenon.embedded.settlement
    // The limits Settlement holds, which may be the raised ones.
    const { maxInputGas: G, maxCallPayload: P } = await step("domain 1's runtime limits read", async () =>
      settlement.decodeRuntimeConfig((await domain(ctx)).runtimeConfig),
    )
    console.log(`ok max_input_gas ${G}, max_call_payload ${P}`)
    // A contract that does not exist: an admitted call is refused at
    // runtime with no events and no outbox.
    const target = Hash.parse(randomBytes(32).toString("hex"))

    const a0 = await step(`A0 control: CallL2 at input gas ${G} with a ${P}-byte payload admitted`, async () => {
      const { hash } = await send(user, api.callL2(DOMAIN_ID, target, G, new Uint8Array(P)))
      return track(ctx, "A0", hash, expectInput)
    })

    const count1 = (await domain(ctx)).receivedInputCount
    await expectRefused(ctx, user, api.callL2(DOMAIN_ID, target, G + 1n, new Uint8Array()), FORBIDDEN_PARAMETER, `A1 CallL2 at input gas ${G + 1n}`)
    await step("A1 admitted no input", async () => {
      assert.equal((await domain(ctx)).receivedInputCount, count1, "receivedInputCount after A1")
    })

    const count2 = (await domain(ctx)).receivedInputCount
    const deposited2 = await totalDeposited(ctx)
    await expectRefused(
      ctx,
      user,
      payloadOverLimitCall(target, G, P),
      FORBIDDEN_PARAMETER,
      `A2 CallL2 with 1 ZNN at input gas ${G} and a ${P + 1}-byte payload`,
    )
    await step("A2 admitted no input and no deposit", async () => {
      assert.equal((await domain(ctx)).receivedInputCount, count2, "receivedInputCount after A2")
      assert.equal(await totalDeposited(ctx), deposited2, "totalDeposited after A2")
    })

    await publishRefused(ctx, user, rawCallL2(target, UNBOUNDED_GAS, new Uint8Array()), FORBIDDEN_PARAMETER, `A3 CallL2 at input gas ${UNBOUNDED_GAS}`)
    await publishRefused(
      ctx,
      user,
      rawCallL2(target, PLASMA_LIMIT, new Uint8Array(OVERSIZED_PAYLOAD)),
      FORBIDDEN_PARAMETER,
      `A4 CallL2 with a ${OVERSIZED_PAYLOAD}-byte payload`,
    )

    await a0.at("latest")
  },
  { secondPillar: true, fixedSurplus: true },
)
