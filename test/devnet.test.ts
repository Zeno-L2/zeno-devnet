import assert from "node:assert/strict"
import fs from "node:fs"
import { test, type TestContext } from "node:test"
import { EMPTY_HASH, KeyStore, TokenStandard, ZNN_ZTS, Zenon, settlement, type AccountBlockTemplate, type KeyPair } from "znn-typescript-sdk"
import {
  CONSOLE_URL,
  DOMAIN_FIELDS,
  MNEMONIC,
  RAISED_DOMAIN_FIELDS,
  RAISED_RUNTIME_CONFIG,
  STF_SPEC_HASH,
  conservationFailures,
  conservationLine,
  custodyFailures,
  custodySurplus,
  surplusChanges,
  domainRegistration,
  keyPair,
  readConfiguration,
  sendAndWait,
} from "../src/devnet.js"

const H = { toString: () => "aa".repeat(32) }
const R = { toString: () => "bb".repeat(32) }
const kp = {} as KeyPair
const tx = {} as AccountBlockTemplate

function stubZenon(t: TestContext, publish: (calls: number) => void, getBlock: (hash: string, published: boolean) => unknown) {
  let calls = 0
  let published = false
  const zenon = {
    prepareBlock: async () => ({ hash: H }),
    ledger: {
      publishRawTransaction: async () => {
        calls++
        published = true
        publish(calls)
      },
      getAccountBlockByHash: async (hash: { toString(): string }) => getBlock(hash.toString(), published),
    },
  }
  t.mock.method(Zenon, "getInstance", () => zenon)
  return { calls: () => calls }
}

test("sendAndWait resolves when a publish landed but its response was lost", async (t) => {
  const data = Buffer.alloc(8)
  data.writeBigUInt64BE(1n)
  const stub = stubZenon(
    t,
    (calls) => {
      if (calls === 1) throw new Error("fetch failed")
      throw new Error("account-block prevHash exists but it has a cemented block on top of it")
    },
    (hash, published) => {
      if (hash === H.toString()) return published ? { pairedAccountBlock: { hash: R } } : null
      return { confirmationDetail: { momentumHeight: 7 }, data }
    },
  )
  // The first publish lands on the node but its response is lost; the repeat is refused.
  const result = await sendAndWait(kp, tx)
  assert.deepEqual(result, { hash: H, receiveHeight: 7, accepted: true })
  assert.equal(stub.calls(), 2)
})

test("sendAndWait throws the publish error when the node never holds the block", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const stub = stubZenon(
    t,
    () => {
      throw new Error("account-block amount is too big")
    },
    () => null,
  )
  const done = assert.rejects(sendAndWait(kp, tx), { message: "account-block amount is too big" })
  let settled = false
  void done.finally(() => {
    settled = true
  })
  while (!settled) {
    t.mock.timers.tick(1000)
    await new Promise(setImmediate)
  }
  await done
  assert.equal(stub.calls(), 1)
})

test("the console port agrees everywhere", () => {
  const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8")
  const port = /^console_port=(\d+)$/m.exec(read("scripts/devnet.sh"))?.[1]
  assert.ok(port, "scripts/devnet.sh has no console_port= line")
  assert.notEqual(port, "5173")
  const gateway = JSON.parse(read("config/gateway.json")) as { allowedOrigins: string[] }
  assert.deepEqual(gateway.allowedOrigins, [`http://127.0.0.1:${port}`])
  assert.equal(CONSOLE_URL, `http://127.0.0.1:${port}`)
})

test("the console binds the one address the gateway allows", () => {
  const script = fs.readFileSync(new URL("../scripts/devnet.sh", import.meta.url), "utf8")
  const cmd = /^console_cmd=\((.*)\)$/m.exec(script)?.[1]
  assert.ok(cmd, "scripts/devnet.sh has no console_cmd= line")
  assert.match(cmd, / --host 127\.0\.0\.1( |$)/)
  assert.doesNotMatch(script, /localhost:\$console_port/)
})

// zeno-executor's codec.Phase1RuntimeConfig().
const PHASE1 = {
  maxCallPayload: 8192,
  maxInputGas: 100_000_000n,
  maxReturnData: 4096,
  maxExecutionResult: 32768,
  maxStateValueSize: 16384,
  maxEventsPerExecution: 64,
  maxEventDataSize: 1024,
  maxTopicsPerEvent: 4,
  maxOutboxPerExecution: 32,
  maxChunkedPayload: 262144,
  storageFees: 0,
}
// The max_input_gas zeno-executor's reconfiguration test raises to
// (internal/devnet/reconfig_test.go).
const RAISED = { ...PHASE1, maxInputGas: 200_000_000n }
const stfSpecHashOf = (runtimeConfig: typeof PHASE1) =>
  settlement.computeStfSpecHash({
    runtimeKind: settlement.RuntimeKind.WASM,
    genesisStateRoot: EMPTY_HASH,
    runtimeConfig: settlement.encodeRuntimeConfig(runtimeConfig),
    domainClass: settlement.DomainClass.EXECUTION,
    inputSource: settlement.InputSource.L1_NATIVE,
    execProfile: settlement.ExecProfile.ATTESTATION,
    foreignProfile: settlement.ForeignProfile.NONE,
    profileConfig: new Uint8Array(),
    chainBinding: new Uint8Array(),
  })
const DERIVED_STF_SPEC_HASH = stfSpecHashOf(PHASE1)
const RAISED_STF_SPEC_HASH = stfSpecHashOf(RAISED)

test("the domain fields carry the Phase 1 runtime config and a zero genesis state root", () => {
  assert.deepEqual(settlement.decodeRuntimeConfig(DOMAIN_FIELDS.runtimeConfig), PHASE1)
  assert.equal(DOMAIN_FIELDS.genesisStateRoot.toString(), "00".repeat(32))
  assert.equal(DOMAIN_FIELDS.runtimeKind, settlement.RuntimeKind.WASM)
})

interface Chain {
  lowFuse?: number // the account index whose fuse is below the target
  stfSpecHash?: string
  runtimeUpgradeDelay?: number
  proposerPolicy?: number
  fallbackDelay?: number
}

// A zenon whose Settlement holds the devnet's full configuration, with
// the given differences.
function chain(c: Chain = {}): Zenon {
  const low = c.lowFuse === undefined ? "" : KeyStore.fromMnemonic(MNEMONIC).getKeyPair(c.lowFuse).address.toString()
  const executor = KeyStore.fromMnemonic(MNEMONIC).getKeyPair(3).address
  return {
    embedded: {
      plasma: {
        get: async (address: { toString(): string }) => ({ qsrAmount: address.toString() === low ? 0n : 10n ** 13n }),
      },
      settlement: {
        getDomainInfo: async () => ({
          runtimeKind: settlement.RuntimeKind.WASM,
          stfSpecHash: { toString: () => c.stfSpecHash ?? DERIVED_STF_SPEC_HASH.toString() },
          withdrawalDelay: 30,
          runtimeUpgradeDelay: c.runtimeUpgradeDelay ?? 60,
          proposerPolicy: c.proposerPolicy ?? 3,
          status: settlement.DomainStatus.ACTIVE,
          approvedDAModes: [settlement.DAMode.BEST_EFFORT],
        }),
        getExecutorSet: async () => ({
          list: [{ pillarName: "dev1", executorAddress: executor, status: settlement.ExecutorStatus.ACTIVE }],
        }),
        getAssetInfo: async () => ({ maxBatchWithdrawal: 100_000_000_000n }),
        getPeripheryConfig: async () => ({
          znnPerByteOfPayload: 1_000n,
          znnPerByteOfState: 1_000n,
          fallbackDelay: c.fallbackDelay ?? 15,
        }),
      },
    },
  } as unknown as Zenon
}

test("readConfiguration accepts a domain registered with the derived stfSpecHash", async () => {
  assert.deepEqual(await readConfiguration(chain()), { missing: [], conflicts: [] })
})

test("readConfiguration accepts a domain whose runtimeConfig is the raised one", async () => {
  assert.deepEqual(await readConfiguration(chain({ stfSpecHash: RAISED_STF_SPEC_HASH.toString() })), { missing: [], conflicts: [] })
})

test("readConfiguration reports another stfSpecHash naming both accepted values", async () => {
  const { conflicts } = await readConfiguration(chain({ stfSpecHash: STF_SPEC_HASH.toString() }))
  assert.deepEqual(conflicts, [`domain 1 stfSpecHash is ${STF_SPEC_HASH}, want ${DERIVED_STF_SPEC_HASH} or ${RAISED_STF_SPEC_HASH}`])
})

test("readConfiguration reports a domain registered with another runtime-upgrade delay", async () => {
  const { conflicts } = await readConfiguration(chain({ runtimeUpgradeDelay: 17_280 }))
  assert.deepEqual(conflicts, ["domain 1 runtimeUpgradeDelay is 17280, want 60"])
})

test("readConfiguration reports a domain with another proposer policy", async () => {
  const { conflicts } = await readConfiguration(chain({ proposerPolicy: settlement.ProposerPolicy.SINGLE }))
  assert.deepEqual(conflicts, ["domain 1 proposerPolicy is 0, want 3"])
})

test("the raised runtime config differs from the Phase 1 one only in max_input_gas", () => {
  assert.deepEqual(RAISED_RUNTIME_CONFIG, RAISED)
  assert.deepEqual(settlement.decodeRuntimeConfig(RAISED_DOMAIN_FIELDS.runtimeConfig), RAISED)
  assert.deepEqual({ ...RAISED_DOMAIN_FIELDS, runtimeConfig: DOMAIN_FIELDS.runtimeConfig }, DOMAIN_FIELDS)
  assert.equal(settlement.computeStfSpecHash(RAISED_DOMAIN_FIELDS).toString(), RAISED_STF_SPEC_HASH.toString())
})

test("domainRegistration registers domain 1 with the given fields and the devnet's delays", () => {
  assert.deepEqual(domainRegistration(RAISED_DOMAIN_FIELDS), {
    domainId: 1,
    ...RAISED_DOMAIN_FIELDS,
    proposerPolicy: settlement.ProposerPolicy.ROUND_ROBIN,
    finalityModel: settlement.FinalityModel.DELAY,
    status: settlement.DomainStatus.ACTIVE,
    withdrawalDelay: 30n,
    runtimeUpgradeDelay: 60n,
  })
})

test("readConfiguration lists the producer's fuse when it is missing", async () => {
  assert.deepEqual(await readConfiguration(chain({ lowFuse: 0 })), { missing: ["fuse:producer"], conflicts: [] })
})

test("readConfiguration counts prices with another fallback delay as missing", async () => {
  assert.deepEqual(await readConfiguration(chain({ fallbackDelay: 6 })), { missing: ["prices"], conflicts: [] })
})

test("the producer account is pillar dev1's block producer", () => {
  assert.equal(keyPair("producer").address.toString(), "z1qq9n7fpaqd8lpcljandzmx4xtku9w4ftwyg0mq")
})

test("the producerDev2 account is pillar dev2's block producer", () => {
  assert.equal(keyPair("producerDev2").address.toString(), "z1qz9zr5c7a0p8qljvrwt2cy5j99w98c5myrn2un")
})

// The seed a Compose secret holds for an account index, derived as
// flows/lib.ts compose() derives it.
const seedOf = (index: number) => KeyStore.fromMnemonic(MNEMONIC).getKeyPair(index).getPrivateKey().toString("hex").slice(0, 64)

test("the executor seeds in scripts/devnet.sh are the mnemonic's", () => {
  const script = fs.readFileSync(new URL("../scripts/devnet.sh", import.meta.url), "utf8")
  for (const [name, index] of [
    ["EXECUTOR_KEY", 3],
    ["EXECUTOR_B_KEY", 10],
    ["EXECUTOR_DEV2_KEY", 11],
  ] as const) {
    const seed = new RegExp(`^export ${name}=([0-9a-f]{64})$`, "m").exec(script)?.[1]
    assert.equal(seed, seedOf(index), `${name} in scripts/devnet.sh`)
    assert.match(script, new RegExp(`^# ${seed}\n# is the public seed of devnet account index ${index},`, "m"), `${name} comment`)
  }
})

test("config/executor-dev2.json names executor-dev2's address and pillar dev2", () => {
  const read = (name: string) => JSON.parse(fs.readFileSync(new URL(`../config/${name}`, import.meta.url), "utf8"))
  const dev2 = read("executor-dev2.json")
  assert.equal(dev2.executorAddress, keyPair("executorDev2").address.toString())
  assert.equal(dev2.executorAddress, KeyStore.fromMnemonic(MNEMONIC).getKeyPair(11).address.toString())
  assert.equal(dev2.pillarName, "dev2")
  assert.deepEqual(dev2.submissionKeySource, { kind: "FILE", path: "/run/secrets/executor_dev2_key" })
  const b = read("executor-b.json")
  assert.deepEqual(
    { ...dev2, executorAddress: b.executorAddress, pillarName: b.pillarName, submissionKeySource: b.submissionKeySource },
    b,
    "executor-dev2.json differs from executor-b.json in more than the address, pillar and key path",
  )
})

const ZNN = ZNN_ZTS.toString()
const ZDEV = "zts1tfd95kj6tfd95kj64l65jj"
const noFees = { totalFeesCollected: 0n, totalFeesBurned: 0n, totalRewardsCollected: 0n }

test("custodyFailures reports nothing when Settlement's ZNN exactly covers custody", () => {
  const read = {
    balances: new Map([[ZNN, 700n]]),
    assets: [
      { token: ZNN, totalDeposited: 1_000n, totalReleased: 400n },
      { token: ZNN, totalDeposited: 150n, totalReleased: 50n },
    ],
    fees: noFees,
  }
  assert.deepEqual(custodyFailures(read), [])
})

test("custodyFailures names ZNN short by one base unit", () => {
  const read = { balances: new Map([[ZNN, 599n]]), assets: [{ token: ZNN, totalDeposited: 1_000n, totalReleased: 400n }], fees: noFees }
  assert.deepEqual(custodyFailures(read), [`Settlement holds 599 ${ZNN}, below the 600 it owes for custody and unpaid fees`])
})

test("custodyFailures counts the unpaid fees as owed ZNN", () => {
  const fees = { totalFeesCollected: 100n, totalFeesBurned: 30n, totalRewardsCollected: 20n }
  const assets = [{ token: ZNN, totalDeposited: 1_000n, totalReleased: 400n }]
  assert.deepEqual(custodyFailures({ balances: new Map([[ZNN, 650n]]), assets, fees }), [])
  assert.deepEqual(custodyFailures({ balances: new Map([[ZNN, 649n]]), assets, fees }), [
    `Settlement holds 649 ${ZNN}, below the 650 it owes for custody and unpaid fees`,
  ])
})

test("custodyFailures does not count a surplus as a failure", () => {
  const read = { balances: new Map([[ZNN, 10_000n]]), assets: [{ token: ZNN, totalDeposited: 1_000n, totalReleased: 400n }], fees: noFees }
  assert.deepEqual(custodyFailures(read), [])
})

test("custodyFailures names ZDEV owed but missing from Settlement's balances", () => {
  const read = {
    balances: new Map([[ZNN, 600n]]),
    assets: [
      { token: ZNN, totalDeposited: 1_000n, totalReleased: 400n },
      { token: ZDEV, totalDeposited: 5_000n, totalReleased: 1_000n },
    ],
    fees: noFees,
  }
  assert.deepEqual(custodyFailures(read), [`Settlement holds 0 ${ZDEV}, below the 4000 it owes for custody and unpaid fees`])
})

// A node whose Settlement holds ZNN only, whose user owns ZDEV, and
// whose domain 1 owes custody in both.
function custodyNode(heights: number[]): Zenon {
  const zenon = {
    ledger: {
      getFrontierAccountBlock: async () => ({ height: heights.length > 1 ? heights.shift()! : heights[0] }),
      getAccountInfoByAddress: async () => ({ balanceInfoMap: { [ZNN]: { balance: 600n } } }),
    },
    embedded: {
      token: { getByOwner: async () => ({ list: [{ symbol: "ZDEV", tokenStandard: TokenStandard.parse(ZDEV) }] }) },
      settlement: {
        getAllDomains: async () => ({ count: 1, list: [{ domainId: 1 }] }),
        getAssetInfo: async (_: number, asset: { toString(): string }) =>
          asset.toString() === settlement.assetIdFromZts(ZNN_ZTS).toString()
            ? { totalDeposited: 1_000n, totalReleased: 400n, pendingWithdrawalReserve: 0n }
            : { totalDeposited: 5_000n, totalReleased: 1_000n, pendingWithdrawalReserve: 0n },
        getFeeInfo: async () => ({ ...noFees, totalFeesCredited: 0n }),
      },
    },
  }
  return zenon as unknown as Zenon
}

test("conservationFailures compares the ZDEV custody Settlement owes with a balance it does not list", async () => {
  const failures = await conservationFailures(custodyNode([40]))
  assert.deepEqual(failures, [`Settlement holds 0 ${ZDEV}, below the 4000 it owes for custody and unpaid fees`])
})

test("conservationFailures reports a Settlement account that moves in every one of 5 reads", async () => {
  const failures = await conservationFailures(custodyNode([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]))
  assert.ok(failures.includes("no consistent read of Settlement's balance and counters in 5 attempts"), failures.join("; "))
})

test("custodySurplus is Settlement's balance less what it owes, per token", () => {
  const fees = { totalFeesCollected: 100n, totalFeesBurned: 30n, totalRewardsCollected: 20n }
  const read = {
    balances: new Map([[ZNN, 700n], [ZDEV, 5n]]),
    assets: [
      { token: ZNN, totalDeposited: 1_000n, totalReleased: 400n },
      { token: ZDEV, totalDeposited: 9n, totalReleased: 1n },
    ],
    fees,
  }
  assert.deepEqual(custodySurplus(read), new Map([[ZNN, 50n], [ZDEV, -3n]]))
})

test("surplusChanges names each token whose surplus moved, a token absent on one side counting 0", () => {
  const start = new Map([[ZNN, 50n], [ZDEV, 0n]])
  assert.deepEqual(surplusChanges(start, new Map([[ZNN, 50n]])), [])
  assert.deepEqual(surplusChanges(start, new Map([[ZNN, 49n], [ZDEV, 0n]])), [`Settlement's ${ZNN} surplus over what it owes moved from 50 to 49`])
  assert.deepEqual(surplusChanges(start, new Map([[ZNN, 50n], [ZDEV, 2n]])), [`Settlement's ${ZDEV} surplus over what it owes moved from 0 to 2`])
})

test("conservationLine names the balance check and each token's surplus", () => {
  const line = conservationLine(new Map([[ZNN, 50n], [ZDEV, 0n]]))
  assert.match(line, /^ok conservation: /)
  assert.match(line, /Settlement's balance of ZNN, ZDEV and every token it holds covers custody and unpaid fees/)
  assert.ok(line.includes(`${ZNN} surplus 50`) && line.includes(`${ZDEV} surplus 0`), line)
  assert.doesNotMatch(line, /counters only/)
})
