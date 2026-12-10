import { fileURLToPath } from "node:url"
import {
  EMPTY_HASH,
  Hash,
  KeyStore,
  RPC_MAX_PAGE_SIZE,
  SETTLEMENT_ADDRESS,
  TokenStandard,
  Zenon,
  ZNN_ZTS,
  settlement,
  type AccountBlockTemplate,
  type KeyPair,
  type RegisterDomainParams,
} from "znn-typescript-sdk"

export const COMPOSE_PROJECT = "zeno-devnet"
// The root that holds each repository at its sources.txt path, as
// scripts/devnet.sh chooses it: .sources/, or with ZENO_DEVNET_LOCAL=1 the
// folder that holds zeno/zeno-devnet.
export const SOURCE_ROOT =
  process.env.ZENO_DEVNET_SRC ??
  fileURLToPath(new URL(process.env.ZENO_DEVNET_LOCAL === "1" ? "../../../" : "../.sources/", import.meta.url))
export const NODE_URL = "http://127.0.0.1:35997"
export const NODE_WS_URL = "ws://127.0.0.1:35998"
export const PILLAR_URL = "http://127.0.0.1:35991"
export const GATEWAY_URL = "http://127.0.0.1:35999"
export const GATEWAY_B_URL = "http://127.0.0.1:36002"
export const GATEWAY_DEV2_URL = "http://127.0.0.1:36004"
export const CONSOLE_URL = "http://127.0.0.1:36003"
export const EXPLORER_URL = "http://localhost:36000"
export const CHAIN_ID = 69
export const DOMAIN_ID = 1
// The stfSpecHash the executor and gateway configs name. Settlement
// derives the domain's own stfSpecHash from DOMAIN_FIELDS.
export const STF_SPEC_HASH = Hash.parse("00".repeat(31) + "01")
export const PILLAR_NAME = "dev1"
export const WITHDRAWAL_DELAY = 30n
// The devnet build's MinRuntimeUpgradeDelay, at least WITHDRAWAL_DELAY
// as Settlement requires. A runtimeConfig change waits it twice.
export const RUNTIME_UPGRADE_DELAY = 60n
export const MAX_BATCH_WITHDRAWAL = 100_000_000_000n
export const ZNN_PER_BYTE_OF_PAYLOAD = 1_000n
export const ZNN_PER_BYTE_OF_STATE = 1_000n
// The fallback delay T in momentums: the devnet build's
// FallbackDelayMax.
export const FALLBACK_DELAY = 15n
// The momentums after a pause scope ends before Settlement accepts a
// new set of it: the devnet build's PauseCooldown.
export const PAUSE_COOLDOWN = 60
// The length of a Settlement fee epoch in momentums, in which one
// primary holds the proposer role: the devnet build's
// FeeEpochMomentums.
export const FEE_EPOCH_MOMENTUMS = 60
// Domain 1 rotates its primary over the executor set.
export const PROPOSER_POLICY = settlement.ProposerPolicy.ROUND_ROBIN
export const FUSE_QSR = 1_000_000_000_000n
export const CONFIRMATION_DEPTH = 3
export const ADMIN_DELAY = 12

// The Phase 1 runtimeConfig, equal to zeno-executor's
// codec.Phase1RuntimeConfig().
export const RUNTIME_CONFIG: settlement.RuntimeConfig = {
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
  storageFees: settlement.StorageFees.SETTLEMENT_QUOTA,
}

// The domain record fields Settlement derives the domain's stfSpecHash
// from. The zero genesisStateRoot is the WASM runtime's empty state.
export const DOMAIN_FIELDS: settlement.StfSpecFields = {
  runtimeKind: settlement.RuntimeKind.WASM,
  genesisStateRoot: EMPTY_HASH,
  runtimeConfig: settlement.encodeRuntimeConfig(RUNTIME_CONFIG),
  domainClass: settlement.DomainClass.EXECUTION,
  inputSource: settlement.InputSource.L1_NATIVE,
  execProfile: settlement.ExecProfile.ATTESTATION,
  foreignProfile: settlement.ForeignProfile.NONE,
  profileConfig: new Uint8Array(),
  chainBinding: new Uint8Array(),
}

// RUNTIME_CONFIG with max_input_gas doubled, the value zeno-executor's
// reconfiguration test raises it to.
export const RAISED_RUNTIME_CONFIG: settlement.RuntimeConfig = { ...RUNTIME_CONFIG, maxInputGas: 200_000_000n }

export const RAISED_DOMAIN_FIELDS: settlement.StfSpecFields = {
  ...DOMAIN_FIELDS,
  runtimeConfig: settlement.encodeRuntimeConfig(RAISED_RUNTIME_CONFIG),
}

// The registerDomain parameters for domain DOMAIN_ID with the given
// fields. A send for a registered domain with other fields starts or
// completes a runtimeConfig change.
export function domainRegistration(fields: settlement.StfSpecFields): RegisterDomainParams {
  return {
    domainId: DOMAIN_ID,
    ...fields,
    proposerPolicy: PROPOSER_POLICY,
    finalityModel: settlement.FinalityModel.DELAY,
    status: settlement.DomainStatus.ACTIVE,
    withdrawalDelay: WITHDRAWAL_DELAY,
    runtimeUpgradeDelay: RUNTIME_UPGRADE_DELAY,
  }
}

// Public devnet mnemonic: never use it on any other network.
export const MNEMONIC =
  "abstract affair idle position alien fluid board ordinary exist afraid chapter wood wood guide sun walnut crew perfect place firm poverty model side million"

// Index 0 is pillar dev1's block producer, which registers dev1's
// executor; index 4 is pillar dev2's, which registers executor-dev2.
export const ACCOUNTS = {
  producer: 0,
  admin: 1,
  executor: 3,
  producerDev2: 4,
  user: 8,
  recipient: 9,
  executorB: 10,
  executorDev2: 11,
} as const
export type AccountName = keyof typeof ACCOUNTS

export function keyPair(name: AccountName): KeyPair {
  return KeyStore.fromMnemonic(MNEMONIC).getKeyPair(ACCOUNTS[name])
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function waitFor<T>(
  what: string,
  timeoutMs: number,
  poll: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  for (;;) {
    try {
      const value = await poll()
      if (value !== undefined) return value
    } catch (e) {
      last = e
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}; last error: ${String(last)}`)
    }
    await sleep(1000)
  }
}

export async function connect(timeoutMs = 120_000): Promise<Zenon> {
  Zenon.setChainID(CHAIN_ID)
  Zenon.setNetworkID(CHAIN_ID)
  const zenon = Zenon.getInstance()
  await waitFor(`the node at ${NODE_URL} to answer with chain id ${CHAIN_ID}`, timeoutMs, async () => {
    await zenon.initialize(NODE_URL)
    const m = await zenon.ledger.getFrontierMomentum()
    return m.chainIdentifier === CHAIN_ID ? m : undefined
  })
  return zenon
}

export interface SendResult {
  hash: Hash
  receiveHeight: number
  accepted: boolean
}

export async function sendAndWait(kp: KeyPair, tx: AccountBlockTemplate): Promise<SendResult> {
  return awaitReceive(await publishBlock(kp, tx))
}

// Prepares and publishes the send and returns its hash.
export async function publishBlock(kp: KeyPair, tx: AccountBlockTemplate): Promise<Hash> {
  const zenon = Zenon.getInstance()
  const prepared = await waitFor("the node to accept the block for preparation", 120_000, () => zenon.prepareBlock(tx, kp))
  const hash = prepared.hash
  // A transport failure repeats the publish; any other error is final unless the node
  // holds the block within 60 s, because a publish whose response was lost has still
  // landed and a repeat of it is refused.
  let fatal: unknown
  await waitFor(`the node at ${NODE_URL} to accept the published block`, 120_000, async () => {
    try {
      await zenon.ledger.publishRawTransaction(prepared)
      return true
    } catch (e) {
      if (!String(e).includes("fetch failed")) {
        fatal = e
        return true
      }
      throw e
    }
  })
  if (fatal !== undefined) {
    try {
      await waitFor(`the node to hold ${hash.toString()}`, 60_000, async () => {
        const block = await zenon.ledger.getAccountBlockByHash(hash)
        return block ?? undefined
      })
    } catch {
      throw fatal
    }
  }
  return hash
}

// Waits for the receive of a published send to be in a momentum.
export async function awaitReceive(hash: Hash): Promise<SendResult> {
  const zenon = Zenon.getInstance()
  const receive = await waitFor(`the receive of ${hash.toString()}`, 300_000, async () => {
    const block = await zenon.ledger.getAccountBlockByHash(hash)
    return block?.pairedAccountBlock
  })
  const confirmed = await waitFor(`the confirmation of ${receive.hash.toString()}`, 300_000, async () => {
    const block = await zenon.ledger.getAccountBlockByHash(receive.hash)
    return block?.confirmationDetail ? block : undefined
  })
  // An embedded contract writes 1 as the receive block's data on success and 2 on failure,
  // and a failed receive refunds the sent amount.
  const data = Buffer.from(confirmed.data)
  const accepted = data.length === 8 && data.readBigUInt64BE() === 1n
  return { hash, receiveHeight: confirmed.confirmationDetail!.momentumHeight, accepted }
}

export async function waitHeight(height: number): Promise<void> {
  const zenon = Zenon.getInstance()
  const frontier = (await zenon.ledger.getFrontierMomentum()).height
  const timeoutMs = Math.max(0, height - frontier) * 10_000 + 120_000
  await waitFor(`momentum height ${height}`, timeoutMs, async () => {
    const m = await zenon.ledger.getFrontierMomentum()
    return m.height >= height ? true : undefined
  })
}

export type Item =
  | "fuse:admin"
  | "fuse:executor"
  | "fuse:user"
  | "fuse:producer"
  | "domain"
  | "domainStatus"
  | "executor"
  | "daModes"
  | "asset"
  | "prices"
export interface Configuration {
  missing: Item[]
  conflicts: string[]
}

export async function readConfiguration(zenon: Zenon): Promise<Configuration> {
  const missing: Item[] = []
  const conflicts: string[] = []

  for (const name of ["admin", "executor", "user", "producer"] as const) {
    const info = await zenon.embedded.plasma.get(keyPair(name).address)
    if (info.qsrAmount < FUSE_QSR) missing.push(`fuse:${name}`)
  }

  const domain = await zenon.embedded.settlement.getDomainInfo(DOMAIN_ID)
  if (domain === null) {
    // Settlement's domain registration approves best-effort DA.
    missing.push("domain", "asset")
  } else {
    if (domain.runtimeKind !== settlement.RuntimeKind.WASM) {
      conflicts.push(`domain ${DOMAIN_ID} runtimeKind is ${domain.runtimeKind}, want ${settlement.RuntimeKind.WASM}`)
    }
    // flow:runtime-config raises the runtimeConfig and restores it, so
    // either field set is configured.
    const accepted = [DOMAIN_FIELDS, RAISED_DOMAIN_FIELDS].map((f) => settlement.computeStfSpecHash(f).toString())
    if (!accepted.includes(domain.stfSpecHash.toString())) {
      conflicts.push(`domain ${DOMAIN_ID} stfSpecHash is ${domain.stfSpecHash.toString()}, want ${accepted.join(" or ")}`)
    }
    if (BigInt(domain.withdrawalDelay) !== WITHDRAWAL_DELAY) {
      conflicts.push(`domain ${DOMAIN_ID} withdrawalDelay is ${domain.withdrawalDelay}, want ${WITHDRAWAL_DELAY}`)
    }
    if (BigInt(domain.runtimeUpgradeDelay) !== RUNTIME_UPGRADE_DELAY) {
      conflicts.push(`domain ${DOMAIN_ID} runtimeUpgradeDelay is ${domain.runtimeUpgradeDelay}, want ${RUNTIME_UPGRADE_DELAY}`)
    }
    // A registration never changes the policy of a registered domain.
    if (domain.proposerPolicy !== PROPOSER_POLICY) {
      conflicts.push(`domain ${DOMAIN_ID} proposerPolicy is ${domain.proposerPolicy}, want ${PROPOSER_POLICY}`)
    }
    if (domain.status !== settlement.DomainStatus.ACTIVE) missing.push("domainStatus")
  }

  const executors = await zenon.embedded.settlement.getExecutorSet()
  const executorAddress = keyPair("executor").address.toString()
  const registered = executors.list.some(
    (e) =>
      e.pillarName === PILLAR_NAME &&
      e.executorAddress.toString() === executorAddress &&
      e.status === settlement.ExecutorStatus.ACTIVE,
  )
  if (!registered) missing.push("executor")

  if (domain !== null) {
    const modes = domain.approvedDAModes
    if (modes.length !== 1 || modes[0] !== settlement.DAMode.BEST_EFFORT) missing.push("daModes")
    const asset = await zenon.embedded.settlement.getAssetInfo(DOMAIN_ID, settlement.assetIdFromZts(ZNN_ZTS))
    // Settlement refuses to lower an asset's limit, so a higher one
    // counts as configured.
    if (asset === null || asset.maxBatchWithdrawal < MAX_BATCH_WITHDRAWAL) missing.push("asset")
  }

  const prices = await zenon.embedded.settlement.getPeripheryConfig()
  if (
    prices === null ||
    prices.znnPerByteOfPayload !== ZNN_PER_BYTE_OF_PAYLOAD ||
    prices.znnPerByteOfState !== ZNN_PER_BYTE_OF_STATE ||
    prices.fallbackDelay !== Number(FALLBACK_DELAY)
  ) {
    missing.push("prices")
  }

  return { missing, conflicts }
}

// Settlement's L1 balances and the counters of what it owes, read at
// one account-chain height.
export interface CustodyRead {
  balances: Map<string, bigint> // Settlement's balance per token standard
  assets: { token: string; totalDeposited: bigint; totalReleased: bigint }[] // one per (domain, token) read
  fees: { totalFeesCollected: bigint; totalFeesBurned: bigint; totalRewardsCollected: bigint }
}

// What Settlement owes per token: the custody of every domain, and for
// ZNN also the fees collected and neither burned nor paid out.
function custodyOwed(read: CustodyRead): Map<string, bigint> {
  const owed = new Map<string, bigint>()
  const add = (token: string, amount: bigint) => owed.set(token, (owed.get(token) ?? 0n) + amount)
  add(ZNN_ZTS.toString(), read.fees.totalFeesCollected - read.fees.totalFeesBurned - read.fees.totalRewardsCollected)
  for (const a of read.assets) add(a.token, a.totalDeposited - a.totalReleased)
  return owed
}

// One message per token whose balance is below what Settlement owes. A
// token missing from the balances holds 0. A surplus is no failure: a
// refused burn's refund returns tokens to Settlement.
export function custodyFailures(read: CustodyRead): string[] {
  const failures: string[] = []
  for (const [token, amount] of custodyOwed(read)) {
    const balance = read.balances.get(token) ?? 0n
    if (balance < amount) failures.push(`Settlement holds ${balance} ${token}, below the ${amount} it owes for custody and unpaid fees`)
  }
  return failures
}

// Settlement's balance less what it owes, per token it owes or holds.
export function custodySurplus(read: CustodyRead): Map<string, bigint> {
  const owed = custodyOwed(read)
  const surplus = new Map<string, bigint>()
  for (const token of new Set([...owed.keys(), ...read.balances.keys()])) {
    surplus.set(token, (read.balances.get(token) ?? 0n) - (owed.get(token) ?? 0n))
  }
  return surplus
}

// One message per token whose surplus differs between the two reads; a
// token absent from one read counts 0 there.
export function surplusChanges(start: Map<string, bigint>, now: Map<string, bigint>): string[] {
  const changes: string[] = []
  for (const token of new Set([...start.keys(), ...now.keys()])) {
    const [a, b] = [start.get(token) ?? 0n, now.get(token) ?? 0n]
    if (a !== b) changes.push(`Settlement's ${token} surplus over what it owes moved from ${a} to ${b}`)
  }
  return changes
}

// The status line of a passing conservation check.
export function conservationLine(surplus: Map<string, bigint>): string {
  const each = [...surplus].map(([token, amount]) => `${token} surplus ${amount}`).join(", ")
  return `ok conservation: domain ${DOMAIN_ID} ZNN and fee counters hold, and Settlement's balance of ZNN, ZDEV and every token it holds covers custody and unpaid fees (${each})`
}

const CUSTODY_READS = 5

// Reads Settlement's balances and counters for ZNN, user's ZDEV when it
// is issued, and every token Settlement's balance map lists. A drained
// token drops out of that map, so ZDEV is read by name. Every read is
// of Settlement's frontier account store, so the read is consistent
// when Settlement's account-block height is the same before and after.
async function readCustody(zenon: Zenon): Promise<CustodyRead | undefined> {
  const height = async () => (await zenon.ledger.getFrontierAccountBlock(SETTLEMENT_ADDRESS))?.height ?? 0
  const zdev = (await zenon.embedded.token.getByOwner(keyPair("user").address)).list.find((t) => t.symbol === "ZDEV")?.tokenStandard
  for (let attempt = 0; attempt < CUSTODY_READS; attempt++) {
    const before = await height()
    const info = await zenon.ledger.getAccountInfoByAddress(SETTLEMENT_ADDRESS)
    const balances = new Map<string, bigint>()
    for (const [token, item] of Object.entries(info?.balanceInfoMap ?? {})) balances.set(token, item.balance)
    const tokens = new Set([ZNN_ZTS.toString(), ...(zdev === undefined ? [] : [zdev.toString()]), ...balances.keys()])
    const domains: number[] = []
    for (let page = 0; ; page++) {
      const { list } = await zenon.embedded.settlement.getAllDomains(page, RPC_MAX_PAGE_SIZE)
      domains.push(...list.map((d) => d.domainId))
      if (list.length < RPC_MAX_PAGE_SIZE) break
    }
    const assets: CustodyRead["assets"] = []
    for (const domainId of domains) {
      for (const token of tokens) {
        const asset = await zenon.embedded.settlement.getAssetInfo(domainId, settlement.assetIdFromZts(TokenStandard.parse(token)))
        if (asset !== null) assets.push({ token, totalDeposited: asset.totalDeposited, totalReleased: asset.totalReleased })
      }
    }
    const fees = await zenon.embedded.settlement.getFeeInfo()
    if ((await height()) === before) return { balances, assets, fees }
  }
  return undefined
}

// One message per broken inequality for domain DOMAIN_ID and ZNN, plus the
// two fee inequalities, plus one per token whose Settlement balance is
// below what Settlement owes in it; empty when all hold.
export async function conservationFailures(zenon: Zenon): Promise<string[]> {
  return (await conservationReport(zenon)).failures
}

// conservationFailures, with each token's surplus when the custody read
// was consistent.
export async function conservationReport(zenon: Zenon): Promise<{ failures: string[]; surplus: Map<string, bigint> | undefined }> {
  const failures: string[] = []
  const info = await zenon.embedded.settlement.getAssetInfo(DOMAIN_ID, settlement.assetIdFromZts(ZNN_ZTS))
  if (info === null) {
    failures.push(`domain ${DOMAIN_ID} ZNN asset info not found`)
  } else if (info.totalReleased + info.pendingWithdrawalReserve > info.totalDeposited) {
    failures.push(
      `domain ${DOMAIN_ID} ZNN totalReleased ${info.totalReleased} + pendingWithdrawalReserve ${info.pendingWithdrawalReserve} > totalDeposited ${info.totalDeposited}`,
    )
  }
  const fees = await zenon.embedded.settlement.getFeeInfo()
  if (fees.totalFeesBurned + fees.totalFeesCredited > fees.totalFeesCollected || fees.totalRewardsCollected > fees.totalFeesCredited) {
    failures.push(
      `fees: totalFeesBurned ${fees.totalFeesBurned} + totalFeesCredited ${fees.totalFeesCredited} must not exceed totalFeesCollected ${fees.totalFeesCollected}, and totalRewardsCollected ${fees.totalRewardsCollected} must not exceed totalFeesCredited`,
    )
  }
  const custody = await readCustody(zenon)
  if (custody === undefined) failures.push(`no consistent read of Settlement's balance and counters in ${CUSTODY_READS} attempts`)
  else failures.push(...custodyFailures(custody))
  return { failures, surplus: custody === undefined ? undefined : custodySurplus(custody) }
}
