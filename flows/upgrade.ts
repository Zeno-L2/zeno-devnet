import assert from "node:assert/strict"
import {
  WASM_DEPLOYER,
  encodeTransferOwnershipCall,
  encodeUpgradeCall,
  l1Caller,
  prepareCall,
  zenoSelectorV1,
  type ContractInterface,
  type Tag,
} from "zeno-client"
import { Address, settlement } from "znn-typescript-sdk"
import { DOMAIN_ID, keyPair } from "../src/devnet.js"
import {
  PLASMA_LIMIT,
  buyStorage,
  deployContract,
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

// The quota of the count item: 64 bytes of leaf overhead plus its
// 8-byte u64 (zeno-executor plugins/wasm/quota.go:37-40).
const COUNT_LEAF_BYTES = 72n

// The verified count at tag; an absent leaf is 0.
async function countAt(ctx: Ctx, counter: Vault, iface: ContractInterface, tag: Tag): Promise<bigint> {
  const key = zenoSelectorV1.storageKey(iface, "count", [])
  const read = verified(await ctx.contracts.storage(counter.contractId.toString(), Buffer.from(key).toString("hex"), tag), 1)
  if (!read.present || read.value === null) return 0n
  return zenoSelectorV1.decodeStorageValue(iface, "count", Buffer.from(read.value, "hex")) as bigint
}

// The verified contract view at tag, checked for an owner-upgradeable
// contract of the given owner and source code hash.
async function expectView(ctx: Ctx, counter: Vault, tag: Tag, owner: Address, sourceCodeHash: string): Promise<void> {
  const view = verified(await ctx.contracts.contract(counter.contractId.toString(), tag), 5)
  assert.equal(view.upgradePolicy, "OWNER_UPGRADEABLE", "upgradePolicy")
  assert.equal(view.owner, owner.toString(), "owner")
  assert.equal(view.ownerCaller, l1Caller(owner).toString(), "ownerCaller")
  assert.equal(view.sourceCodeHash, sourceCodeHash, "sourceCodeHash")
}

flow("upgrade", async (ctx) => {
  const api = ctx.zenon.embedded.settlement
  const recipient = keyPair("recipient").address
  const v2 = await loadArtifact("counter-v2")
  const v1 = await loadArtifact("counter")

  const counter = await deployContract(ctx, "counter", { upgradePolicy: settlement.UpgradePolicy.OWNER_UPGRADEABLE, owner: user.address })
  await buyStorage(ctx, counter, COUNT_LEAF_BYTES)

  // Sends a call to the counter from user and tracks it to SUCCESS.
  const call = (label: string, iface: ContractInterface, method: string) =>
    step(`${label} sent`, async () => {
      const { hash } = await send(user, api.callL2(DOMAIN_ID, counter.contractId, PLASMA_LIMIT, prepareCall(iface, method, [])))
      return track(ctx, label, hash, (r) => expectStatus(r, "SUCCESS"))
    })

  await (await call("increment", counter.iface, "increment")).at("latest")
  await step("counter view and count read at latest", async () => {
    await expectView(ctx, counter, "latest", user.address, v1.codeHash)
    assert.equal(await countAt(ctx, counter, counter.iface, "latest"), 1n, "count")
  })

  const upgrade = await stageChunked(ctx, "upgrade to counter-v2", encodeUpgradeCall(counter.contractId, v2.module))
  await track(ctx, "upgrade to counter-v2", upgrade.hash, (r) => {
    expectStatus(r, "SUCCESS")
    assert.equal(r.receipt.contractId, counter.contractId.toString(), "upgrade contractId")
  }).at("latest")
  await step("upgraded view keeps the owner and the count at latest", async () => {
    await expectView(ctx, counter, "latest", user.address, v2.codeHash)
    assert.equal(await countAt(ctx, counter, v2.iface, "latest"), 1n, "count")
  })

  await (await call("decrement", v2.iface, "decrement")).at("latest")
  await step("count read at latest after decrement", async () => {
    assert.equal(await countAt(ctx, counter, v2.iface, "latest"), 0n, "count")
  })

  const transfer = await step("ownership transfer sent", async () => {
    const tx = api.callL2(DOMAIN_ID, WASM_DEPLOYER, PLASMA_LIMIT, encodeTransferOwnershipCall(counter.contractId, recipient))
    const { hash } = await send(user, tx)
    return track(ctx, "ownership transfer", hash, (r) => expectStatus(r, "SUCCESS"))
  })
  await transfer.at("latest")
  await step("view names the new owner at latest", async () => {
    await expectView(ctx, counter, "latest", recipient, v2.codeHash)
  })

  const refused = await stageChunked(ctx, "old owner's upgrade back to counter", encodeUpgradeCall(counter.contractId, v1.module))
  await track(ctx, "old owner's upgrade", refused.hash, (r) => expectStatus(r, "UNAUTHORIZED")).at("latest")
  await step("view keeps counter-v2 after the refused upgrade", async () => {
    await expectView(ctx, counter, "latest", recipient, v2.codeHash)
  })
})
