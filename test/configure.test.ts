import assert from "node:assert/strict"
import { test } from "node:test"
import { Hash, KeyStore, QSR_ZTS, ZNN_ZTS, settlement, type Zenon } from "znn-typescript-sdk"
import { applyConfiguration, type ConfigureIo } from "../src/configure.js"
import { ADMIN_DELAY, DOMAIN_FIELDS, MAX_BATCH_WITHDRAWAL, MNEMONIC, readConfiguration, type Item } from "../src/devnet.js"

// Every builder returns a marker naming its method.
const api = {
  plasma: { fuse: () => ({ method: "fuse" }) },
  settlement: {
    registerDomain: () => ({ method: "registerDomain" }),
    registerExecutor: () => ({ method: "registerExecutor" }),
    setApprovedDAModes: () => ({ method: "setApprovedDAModes" }),
    setAssetConfig: () => ({ method: "setAssetConfig" }),
    setPeripheryConfig: () => ({ method: "setPeripheryConfig" }),
  },
} as unknown as Zenon["embedded"]

interface Stub {
  // Whether Settlement refuses the n-th send (from 1) of method.
  refuse?: (method: string, n: number) => boolean
  pending?: string[] // what pendingChallenges returns
  missingAfter?: Item[] // what read returns after the delay
}

// An io whose sends land one momentum apart from height 101.
function stubIo(stub: Stub = {}) {
  const sends: string[] = []
  const logs: string[] = []
  const waits: number[] = []
  const io: ConfigureIo = {
    read: async () => ({ missing: stub.missingAfter ?? [], conflicts: [] }),
    send: async (_kp, tx) => {
      const method = (tx as unknown as { method: string }).method
      sends.push(method)
      const n = sends.filter((m) => m === method).length
      return {
        hash: Hash.parse(sends.length.toString(16).padStart(64, "0")),
        receiveHeight: 100 + sends.length,
        accepted: !(stub.refuse?.(method, n) ?? false),
      }
    },
    pendingChallenges: async () => stub.pending ?? [],
    waitHeight: async (height) => {
      waits.push(height)
    },
    log: (line) => logs.push(line),
  }
  return { io, sends, logs, waits }
}

test("a refused send fails naming the method", async () => {
  const { io, sends } = stubIo({ refuse: (m) => m === "registerDomain" })
  await assert.rejects(
    applyConfiguration(api, ["domain", "executor"], io),
    /^Error: registerDomain was refused by Settlement \(send 0{63}1\)$/,
  )
  assert.deepEqual(sends, ["registerDomain"])
})

test("a refused confirm send fails naming the method", async () => {
  const { io } = stubIo({ refuse: (m, n) => m === "setPeripheryConfig" && n === 2, missingAfter: ["prices"] })
  await assert.rejects(applyConfiguration(api, ["prices"], io), /setPeripheryConfig \(confirm\) was refused by Settlement/)
})

test("a first challenged send refused with no pending challenge fails", async () => {
  const { io } = stubIo({ refuse: (m) => m === "setApprovedDAModes", pending: ["SetPeripheryConfig"] })
  await assert.rejects(applyConfiguration(api, ["daModes", "prices"], io), /setApprovedDAModes was refused by Settlement/)
})

test("a refused send is not excused by another domain's or asset's pending challenge", async () => {
  const other = settlement.assetIdFromZts(QSR_ZTS)
  for (const [method, pending] of [
    ["setApprovedDAModes", "SetApprovedDAModes/2"],
    ["setAssetConfig", "SetAssetConfig/2/" + settlement.assetIdFromZts(ZNN_ZTS).toString()],
    ["setAssetConfig", `SetAssetConfig/1/${other}`],
  ]) {
    const { io } = stubIo({ refuse: (m) => m === method, pending: [pending] })
    await assert.rejects(
      applyConfiguration(api, ["daModes", "asset"], io),
      new RegExp(`^Error: ${method} was refused by Settlement`),
      pending,
    )
  }
})

test("a first challenged send refused while its challenge is pending is accepted on a rerun", async () => {
  const { io, sends, logs } = stubIo({
    refuse: (m, n) => (m === "setApprovedDAModes" || m === "setAssetConfig") && n === 1,
    pending: ["SetApprovedDAModes/1", `SetAssetConfig/1/${settlement.assetIdFromZts(ZNN_ZTS)}`],
    missingAfter: ["daModes", "asset", "prices"],
  })
  await applyConfiguration(api, ["daModes", "asset", "prices"], io)
  assert.ok(logs.includes("setApprovedDAModes already pending"), logs.join("\n"))
  assert.ok(logs.includes("setAssetConfig already pending"), logs.join("\n"))
  assert.deepEqual(sends, [
    "setApprovedDAModes",
    "setAssetConfig",
    "setPeripheryConfig",
    "setApprovedDAModes",
    "setAssetConfig",
    "setPeripheryConfig",
  ])
})

test("the challenge loop resends only the items still missing after the delay", async () => {
  const { io, sends, waits, logs } = stubIo({ missingAfter: ["asset"] })
  await applyConfiguration(api, ["daModes", "asset", "prices"], io)
  // The three first sends land at momenta 101 to 103.
  assert.deepEqual(waits, [103 + ADMIN_DELAY + 2])
  assert.deepEqual(sends, ["setApprovedDAModes", "setAssetConfig", "setPeripheryConfig", "setAssetConfig"])
  assert.equal(logs.at(-1), "setAssetConfig (confirm) received at momentum 104")
})

test("a full configuration sends every item once and waits once", async () => {
  const all: Item[] = ["fuse:admin", "fuse:executor", "fuse:user", "fuse:producer", "domain", "executor", "daModes", "asset", "prices"]
  const { io, sends, waits } = stubIo()
  await applyConfiguration(api, all, io)
  assert.deepEqual(sends, [
    "fuse",
    "fuse",
    "fuse",
    "fuse",
    "registerDomain",
    "registerExecutor",
    "setApprovedDAModes",
    "setAssetConfig",
    "setPeripheryConfig",
  ])
  assert.equal(waits.length, 1)
})

test("applyConfiguration with nothing missing sends nothing", async () => {
  const { io, sends, waits } = stubIo()
  await applyConfiguration(api, [], io)
  assert.deepEqual(sends, [])
  assert.deepEqual(waits, [])
})

// A zenon whose Settlement holds the devnet's full configuration, with
// the given asset limit.
function chainWithAssetLimit(maxBatchWithdrawal: bigint): Zenon {
  const executor = KeyStore.fromMnemonic(MNEMONIC).getKeyPair(3).address
  return {
    embedded: {
      plasma: { get: async () => ({ qsrAmount: 10n ** 13n }) },
      settlement: {
        getDomainInfo: async () => ({
          runtimeKind: settlement.RuntimeKind.WASM,
          stfSpecHash: settlement.computeStfSpecHash(DOMAIN_FIELDS),
          withdrawalDelay: 30,
          runtimeUpgradeDelay: 60,
          proposerPolicy: 3,
          status: settlement.DomainStatus.ACTIVE,
          approvedDAModes: [settlement.DAMode.BEST_EFFORT],
        }),
        getExecutorSet: async () => ({
          list: [{ pillarName: "dev1", executorAddress: executor, status: settlement.ExecutorStatus.ACTIVE }],
        }),
        getAssetInfo: async () => ({ maxBatchWithdrawal }),
        getPeripheryConfig: async () => ({ znnPerByteOfPayload: 1_000n, znnPerByteOfState: 1_000n, fallbackDelay: 15 }),
      },
    },
  } as unknown as Zenon
}

test("readConfiguration counts a raised asset limit as configured", async () => {
  assert.deepEqual(await readConfiguration(chainWithAssetLimit(MAX_BATCH_WITHDRAWAL + 1n)), { missing: [], conflicts: [] })
})

test("readConfiguration counts a lower asset limit as missing", async () => {
  assert.deepEqual(await readConfiguration(chainWithAssetLimit(MAX_BATCH_WITHDRAWAL - 1n)), {
    missing: ["asset"],
    conflicts: [],
  })
})

test("configuring a fresh genesis sends no setApprovedDAModes, which registerDomain covers", async () => {
  const fresh = {
    embedded: {
      plasma: { get: async () => ({ qsrAmount: 10n ** 13n }) },
      settlement: {
        getDomainInfo: async () => null,
        getExecutorSet: async () => ({ list: [] }),
        getPeripheryConfig: async () => null,
      },
    },
  } as unknown as Zenon
  const { missing } = await readConfiguration(fresh)
  assert.deepEqual(missing, ["domain", "asset", "executor", "prices"])
  const { io, sends } = stubIo()
  await applyConfiguration(api, missing, io)
  assert.deepEqual(sends, ["registerDomain", "registerExecutor", "setAssetConfig", "setPeripheryConfig"])
})
