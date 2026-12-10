import assert from "node:assert/strict"
import { WASM_DEPLOYER, encodeDeployCall, encodeTransferOwnershipCall, encodeUpgradeCall, l1Caller } from "zeno-client"
import { settlement, type Address } from "znn-typescript-sdk"
import { DOMAIN_ID, keyPair } from "../src/devnet.js"
import { expectAttackStatus } from "./attack-lib.js"
import { reservedKeyModule } from "./burn-module.js"
import {
  BALANCE_LEAF_BYTES,
  IMMUTABLE_METADATA,
  PLASMA_LIMIT,
  buyStorage,
  deployContract,
  deployPayload,
  expectStatus,
  flow,
  loadArtifact,
  send,
  stageChunked,
  step,
  track,
  user,
  verified,
  type Ctx,
  type Vault,
} from "./lib.js"

const admin = keyPair("admin")

// The verified contract view at latest names this owner and source
// code hash.
async function expectView(ctx: Ctx, contract: Vault, owner: Address, sourceCodeHash: string): Promise<void> {
  const view = verified(await ctx.contracts.contract(contract.contractId.toString(), "latest"), 5)
  assert.equal(view.upgradePolicy, "OWNER_UPGRADEABLE", "upgradePolicy")
  assert.equal(view.owner, owner.toString(), "owner")
  assert.equal(view.ownerCaller, l1Caller(owner).toString(), "ownerCaller")
  assert.equal(view.sourceCodeHash, sourceCodeHash, "sourceCodeHash")
}

flow(
  "attack-runtime",
  async (ctx) => {
    const api = ctx.zenon.embedded.settlement

    // X1: a contract writes the reserved owner key. Storage is bought
    // first, so a quota refusal cannot stand in for the reserved-key
    // check.
    const module = await deployPayload(ctx, "reserved-key module", encodeDeployCall(IMMUTABLE_METADATA, reservedKeyModule()))
    await (await buyStorage(ctx, module, BALANCE_LEAF_BYTES)).at("latest")
    const x1 = await step("X1 call to the reserved-key module sent", async () => {
      const { hash } = await send(user, api.callL2(DOMAIN_ID, module.contractId, PLASMA_LIMIT, new Uint8Array()))
      return track(ctx, "X1", hash, (r) => {
        expectAttackStatus(r, "UNAUTHORIZED", "X1 a contract writes reserved key 00 04")
        assert.equal(r.events.length, 0, `events of ${r.sendHash}`)
        assert.equal(r.outbox.length, 0, `outbox items of ${r.sendHash}`)
      })
    })
    await x1.at("latest")

    // X2: the new owner of a transferred contract upgrades it.
    const v2 = await loadArtifact("counter-v2")
    const counter = await deployContract(ctx, "counter", { upgradePolicy: settlement.UpgradePolicy.OWNER_UPGRADEABLE, owner: admin.address })
    const transfer = await step("X2 admin transfers the counter's ownership to user", async () => {
      const { hash } = await send(admin, api.callL2(DOMAIN_ID, WASM_DEPLOYER, PLASMA_LIMIT, encodeTransferOwnershipCall(counter.contractId, user.address)))
      return track(ctx, "X2 ownership transfer", hash, (r) => expectStatus(r, "SUCCESS"))
    })
    await transfer.at("latest")
    await step("X2 view names user as the owner at latest", () => expectView(ctx, counter, user.address, counter.codeHash))
    const upgrade = await stageChunked(ctx, "X2 user's upgrade to counter-v2", encodeUpgradeCall(counter.contractId, v2.module))
    await track(ctx, "X2 user's upgrade", upgrade.hash, (r) => {
      expectStatus(r, "SUCCESS")
      assert.equal(r.receipt.contractId, counter.contractId.toString(), "upgrade contractId")
    }).at("latest")
    await step("X2 view names counter-v2 at latest", () => expectView(ctx, counter, user.address, v2.codeHash))
  },
  { secondPillar: true, fixedSurplus: true },
)
