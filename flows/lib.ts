import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  GatewayClient,
  NotFoundError,
  WASM_DEPLOYER,
  decodeOutboxMessage,
  l1Caller,
  nodeSendSource,
  nodeSettlementSource,
  parseInterface,
  prepareDeploy,
  sha3,
  zenoSelectorV1,
  type ContractInterface,
  type ContractMetadata,
  type ContractsProfile,
  type DecodedEvent,
  type ReadAnswer,
  type ReceiptResult,
  type RootChecked,
  type Tag,
  type TagName,
} from "zeno-client"
import {
  Address,
  BlockTypeEnum,
  EMPTY_ADDRESS,
  Hash,
  RPC_MAX_PAGE_SIZE,
  SETTLEMENT_ADDRESS,
  SettlementContract,
  ZNN_ZTS,
  Zenon,
  settlement,
  type AccountBlock,
  type AccountBlockTemplate,
  type KeyPair,
  type TokenStandard,
} from "znn-typescript-sdk"
import {
  COMPOSE_PROJECT,
  CONFIRMATION_DEPTH,
  DOMAIN_ID,
  FEE_EPOCH_MOMENTUMS,
  GATEWAY_URL,
  PAUSE_COOLDOWN,
  PILLAR_NAME,
  RUNTIME_CONFIG,
  SOURCE_ROOT,
  WITHDRAWAL_DELAY,
  awaitReceive,
  conservationReport,
  surplusChanges,
  connect,
  keyPair,
  publishBlock,
  readConfiguration,
  sendAndWait,
  waitFor,
  waitHeight,
  type SendResult,
} from "../src/devnet.js"

export const ONE_ZNN = 100_000_000n
// The input gas budget of every Deposit, CallL2 and deploy.
export const PLASMA_LIMIT = 10_000_000n
export const ZNN_ASSET = settlement.assetIdFromZts(ZNN_ZTS)
// The quota counts 64 bytes per leaf plus the value length (zeno-executor
// plugins/wasm/quota.go:37-40, plugins/wasm/limits.go:94).
export const BALANCE_LEAF_BYTES = 96n

// An immutable contract: upgrade policy IMMUTABLE and the zero owner.
export const IMMUTABLE_METADATA: ContractMetadata = { upgradePolicy: settlement.UpgradePolicy.IMMUTABLE, owner: EMPTY_ADDRESS }

export const user = keyPair("user")

export interface Ctx {
  zenon: Zenon
  gateway: GatewayClient
  contracts: ContractsProfile
  executor: string
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

// The finding signal: Settlement or the runtime accepted an attack.
export const ATTACK_ACCEPTED = "ATTACK ACCEPTED"
// Settlement refused an attack with another reason than its own
// guard's.
export const REFUSED_ELSEWHERE = "REFUSED BY ANOTHER CHECK"

// True when the error's message holds ATTACK_ACCEPTED anywhere, so
// step()'s label prefix does not hide it.
export function isAttackAccepted(e: unknown): boolean {
  return message(e).includes(ATTACK_ACCEPTED)
}
// The node's RPC carries a batch id as a JSON number, so it reads only
// ids that are safe integers.
export function batchNumber(id: bigint): number {
  const n = Number(id)
  if (!Number.isSafeInteger(n)) throw new Error(`batch id ${id} is above ${Number.MAX_SAFE_INTEGER}, which the node's RPC cannot read`)
  return n
}

const duration = (ms: number) => `${Math.floor(ms / 60_000)}m${Math.floor((ms % 60_000) / 1000)}s`

let current: Ctx
let conservationChecks = 0
const trackers: Tracked[] = []
// Settlement's surplus over what it owes, per token, at the flow's
// start, when the flow holds it fixed.
let fixedSurplus: { start?: Map<string, bigint> } | undefined

async function conservation(after: string): Promise<void> {
  const { failures, surplus } = await conservationReport(current.zenon)
  if (fixedSurplus !== undefined && surplus !== undefined) {
    if (fixedSurplus.start === undefined) fixedSurplus.start = surplus
    else failures.push(...surplusChanges(fixedSurplus.start, surplus))
  }
  if (failures.length > 0) throw new Error(`conservation after ${after}: ${failures.join("; ")}`)
  conservationChecks++
}

// Settlement never removes an executor-set member, so after
// flow:round-robin pillar dev2's member rotates domain 1's primary for
// good. Every flow but that one refuses to start then.
// fixedSurplus: every check after the first also requires Settlement's
// balance less what it owes to stay unchanged per token, so a payout
// the counters do not record fails even inside an existing surplus.
export function flow(
  name: string,
  body: (ctx: Ctx) => Promise<void>,
  options: { secondPillar?: boolean; fixedSurplus?: boolean } = {},
): void {
  const start = Date.now()
  if (options.fixedSurplus) fixedSurplus = {}
  const main = async () => {
    const zenon = await connect()
    const config = await readConfiguration(zenon)
    if (config.missing.length > 0 || config.conflicts.length > 0) {
      throw new Error(`${[...config.conflicts, ...config.missing.map((m) => `missing ${m}`)].join("; ")}; run scripts/devnet.sh config`)
    }
    if (!options.secondPillar) {
      const [other] = otherPillars((await zenon.embedded.settlement.getExecutorSet()).list)
      if (other !== undefined) {
        throw new Error(
          `pillar ${other} has an executor-set member, which Settlement never removes, so domain ${DOMAIN_ID}'s primary rotates; flow:round-robin registers it; run scripts/devnet.sh wipe, then up`,
        )
      }
    }
    const replacement = await docker(
      "ps",
      "-q",
      "--filter",
      `label=com.docker.compose.project=${COMPOSE_PROJECT}`,
      "--filter",
      "label=com.docker.compose.service=executor-b",
    )
    if (replacement !== "") throw new Error("executor-b is running; run scripts/devnet.sh config")
    const executor = await runningExecutor()
    const gateway = await GatewayClient.connect(GATEWAY_URL, {
      settlement: nodeSettlementSource(zenon.ledger),
      sends: nodeSendSource(zenon.ledger),
    })
    const head = (await gateway.getHead(DOMAIN_ID)).unverified
    if (head.status !== "OK") throw new Error(`gateway domain ${DOMAIN_ID} status is ${head.status}; run scripts/devnet.sh config`)
    current = { zenon, gateway, contracts: await gateway.contracts(DOMAIN_ID), executor }
    await conservation("start")
    await body(current)
    for (const t of trackers) await t.at("finalized")
    console.log(`ok conservation held after ${conservationChecks} checks`)
  }
  main().then(
    () => {
      console.log(`PASS ${name} in ${duration(Date.now() - start)}`)
      process.exit(0)
    },
    async (e) => {
      // An accepted attack stops the executor first, so it cannot relay
      // or release what Settlement accepted, and leaves the devnet as
      // it is for diagnosis.
      if (isAttackAccepted(e) && current !== undefined) {
        try {
          await docker("stop", current.executor)
          console.log(`FAIL ${ATTACK_ACCEPTED}: executor container ${current.executor} stopped; the devnet is left as it is`)
        } catch (stop) {
          console.log(`FAIL ${ATTACK_ACCEPTED}: stopping executor container ${current.executor} failed: ${message(stop)}`)
        }
      }
      console.log(`FAIL ${message(e)}`)
      console.log(`FAIL ${name} after ${duration(Date.now() - start)}`)
      process.exit(1)
    },
  )
}

export async function step<T>(label: string, fn: () => Promise<T>): Promise<T> {
  let value: T
  try {
    value = await fn()
  } catch (e) {
    throw new Error(`${label}: ${message(e)}`)
  }
  await conservation(label)
  console.log(`ok ${label}`)
  return value
}

export async function send(kp: KeyPair, tx: AccountBlockTemplate, want: boolean | "either" = true): Promise<SendResult> {
  return expectAccepted(await sendAndWait(kp, tx), want)
}

function expectAccepted(result: SendResult, want: boolean | "either"): SendResult {
  if (want === true && !result.accepted) throw new Error(`Settlement rejected send ${result.hash}`)
  if (want === false && result.accepted) throw new Error(`Settlement accepted send ${result.hash}, want a rejection`)
  return result
}

// Sends two blocks from different accounts so that Settlement receives
// the first before the second, without waiting for the first's
// receive. Settlement receives sends in the order momentums confirm
// them, so the second is published once the first is in a momentum.
// Both must be accepted.
export async function sendInOrder(
  first: readonly [KeyPair, AccountBlockTemplate],
  second: readonly [KeyPair, AccountBlockTemplate],
): Promise<[SendResult, SendResult]> {
  const zenon = Zenon.getInstance()
  const hash = await publishBlock(...first)
  await waitFor(`the send ${hash.toString()} to be in a momentum`, 300_000, async () =>
    (await zenon.ledger.getAccountBlockByHash(hash))?.confirmationDetail ? true : undefined,
  )
  const later = sendAndWait(...second)
  // Without a caller waiting yet, a rejection must not raise
  // unhandledRejection.
  later.catch(() => {})
  const a = expectAccepted(await awaitReceive(hash), true)
  return [a, expectAccepted(await later, true)]
}

// The hashes of the unreceived sends, from the given address and in the
// given token, in the order the node lists them. A send's tokens reach
// the recipient's balance only once the recipient receives it.
export function unreceivedFrom(
  blocks: readonly Pick<AccountBlockTemplate, "hash" | "address" | "tokenStandard">[],
  from: Address,
  zts: TokenStandard,
): Hash[] {
  return blocks
    .filter((b) => b.address.toString() === from.toString() && b.tokenStandard.toString() === zts.toString())
    .map((b) => b.hash)
}

// The SubmitBatch sends on the account chain above the height, and how
// many Settlement accepted. The node gives a send its paired receive
// only once a momentum confirms that receive, so each count waits up
// to 5 minutes per send for it.
export async function submitsAbove(ctx: Ctx, address: Address, above: number): Promise<{ sent: number; accepted: number }> {
  let sent = 0
  let accepted = 0
  for (let height = above + 1; ; ) {
    const { list } = await ctx.zenon.ledger.getAccountBlocksByHeight(address, height, RPC_MAX_PAGE_SIZE)
    for (const block of list) {
      if (!Buffer.from(block.data).subarray(0, 4).equals(SUBMIT_BATCH)) continue
      sent++
      const paired = await waitFor(`the receive of ${block.hash.toString()} to be in a momentum`, 300_000, async () =>
        (await ctx.zenon.ledger.getAccountBlockByHash(block.hash))?.pairedAccountBlock,
      )
      const receive = await confirmedBlock(ctx, paired.hash)
      const data = Buffer.from(receive.data)
      if (data.length === 8 && data.readBigUInt64BE() === 1n) accepted++
    }
    if (list.length < RPC_MAX_PAGE_SIZE) return { sent, accepted }
    height += list.length
  }
}

const SUBMIT_BATCH = Buffer.from(SettlementContract.abi.getSighash("SubmitBatch").slice(2), "hex")

// The block with the hash once a momentum confirms it. The node lists
// an account chain from its account store, which holds pool blocks no
// momentum confirms yet, but reads a block by hash from its momentum
// store only, so a listed block reads null until a momentum confirms
// it.
export async function confirmedBlock(ctx: Ctx, hash: Hash): Promise<AccountBlock> {
  return waitFor(`block ${hash.toString()} to be in a momentum`, 300_000, async () => {
    const block = await ctx.zenon.ledger.getAccountBlockByHash(hash)
    return block?.confirmationDetail ? block : undefined
  })
}

const PAGE_SIZE = 50

// The sends Settlement made in its receives above the account-chain
// height, to any address, newest first. The node places each page
// from the chain's frontier at the time of the read, so every page is
// listed before any wait for a confirmation lets the chain grow.
export async function sendsAbove(ctx: Ctx, above: number): Promise<AccountBlock[]> {
  const receives: Hash[] = []
  for (let page = 0; ; page++) {
    const { list, more } = await ctx.zenon.ledger.getAccountBlocksByPage(SETTLEMENT_ADDRESS, page, PAGE_SIZE)
    for (const block of list) {
      if (block.height > above && block.blockType === BlockTypeEnum.ContractReceive) receives.push(block.hash)
    }
    if (!more || list.length === 0 || list.some((b) => b.height <= above)) break
  }
  const found: AccountBlock[] = []
  for (const hash of receives) found.push(...((await confirmedBlock(ctx, hash)).descendantBlocks ?? []))
  return found
}

export function expectStatus(r: ReceiptResult, status: string): void {
  assert.equal(r.receipt.status, status, `receipt status of ${r.sendHash}`)
}

export async function totalDeposited(ctx: Ctx): Promise<bigint> {
  const info = await ctx.zenon.embedded.settlement.getAssetInfo(DOMAIN_ID, ZNN_ASSET)
  if (info === null) throw new Error(`domain ${DOMAIN_ID} ZNN asset info not found`)
  return info.totalDeposited
}

const execFileAsync = promisify(execFile)

async function execDocker(args: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execFileAsync("docker", args, { maxBuffer: 64 * 1024 * 1024 })
  } catch (e) {
    const stderr = (e as { stderr?: string }).stderr?.trim()
    throw new Error(`docker ${args.join(" ")}: ${stderr ? stderr : message(e)}`)
  }
}

export async function docker(...args: string[]): Promise<string> {
  return (await execDocker(args)).stdout.trim()
}

// Compose places environment secrets when it starts a container, so a
// container that holds a secret must start through Compose, not docker.
export async function compose(...args: string[]): Promise<string> {
  const seed = (name: "executor" | "executorB" | "executorDev2") => keyPair(name).getPrivateKey().toString("hex").slice(0, 64)
  const file = fileURLToPath(new URL("../docker-compose.yml", import.meta.url))
  try {
    const { stdout } = await execFileAsync("docker", ["compose", "-p", COMPOSE_PROJECT, "-f", file, "--profile", "replacement", ...args], {
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        ZENO_DEVNET_SRC: SOURCE_ROOT,
        EXECUTOR_KEY: seed("executor"),
        EXECUTOR_B_KEY: seed("executorB"),
        EXECUTOR_DEV2_KEY: seed("executorDev2"),
      },
    })
    return stdout.trim()
  } catch (e) {
    const stderr = (e as { stderr?: string }).stderr?.trim()
    throw new Error(`docker compose ${args.join(" ")}: ${stderr ? stderr : message(e)}`)
  }
}

export interface WorkerRun {
  pid: number
  started: string
  ended: string | undefined
}
export interface SupervisorLog {
  enforcement: string | undefined
  runs: WorkerRun[]
}

// A container's stderr since its start. The executor's supervisor and
// its gateway log there, and the supervisor relays each worker's
// stderr into its own.
export async function containerLog(id: string): Promise<string> {
  const startedAt = await docker("inspect", "-f", "{{.State.StartedAt}}", id)
  return (await execDocker(["logs", "--since", startedAt, id])).stderr
}

export async function supervisorLog(id: string): Promise<SupervisorLog> {
  const stderr = await containerLog(id)
  const started = new RegExp(`supervisor: domain ${DOMAIN_ID} worker started: (pid (\\d+), uid \\d+, limits (?:on|off))$`)
  const ended = new RegExp(`supervisor: domain ${DOMAIN_ID} (attempt ended \\(.*\\); restarting in .*|HALTED: .*|CONFIG_ERROR: .*)$`)
  const log: SupervisorLog = { enforcement: undefined, runs: [] }
  for (const line of stderr.split("\n")) {
    const enforcement = /supervisor: enforcement: (.*)$/.exec(line)
    const start = started.exec(line)
    const end = ended.exec(line)
    if (enforcement) log.enforcement = enforcement[1]
    else if (start) log.runs.push({ pid: Number(start[2]), started: start[1], ended: undefined })
    else if (end && log.runs.length > 0) log.runs[log.runs.length - 1].ended = end[1]
  }
  return log
}

// The executor container's start time and its worker run count.
export interface ExecutorMark {
  startedAt: string
  runs: number
}

export async function executorMark(id: string): Promise<ExecutorMark> {
  const startedAt = await docker("inspect", "-f", "{{.State.StartedAt}}", id)
  return { startedAt, runs: (await supervisorLog(id)).runs.length }
}

// Fails when the container restarted, a worker attempt ended or a
// worker started, or the supervisor logged HALTED since the mark. A
// worker waiting in restart backoff reads as ended.
export async function assertNoRestart(id: string, mark: ExecutorMark, label: string): Promise<void> {
  const startedAt = await docker("inspect", "-f", "{{.State.StartedAt}}", id)
  if (startedAt !== mark.startedAt) {
    throw new Error(`${label}: the executor container restarted at ${startedAt}, marked at ${mark.startedAt}`)
  }
  const { runs } = await supervisorLog(id)
  if (runs.length !== mark.runs) {
    throw new Error(`${label}: worker runs since the mark: ${runs.length - mark.runs}, want 0`)
  }
  const last = runs.at(-1)
  if (last === undefined) throw new Error(`${label}: no worker ran in the executor container; check docker logs ${id}`)
  if (last.ended !== undefined) throw new Error(`${label}: the worker ended: ${last.ended}; check docker logs ${id}`)
}

export async function startExecutor(id: string): Promise<void> {
  await docker("start", id)
  const log = await waitFor("the executor worker to start", 120_000, async () => {
    const now = await supervisorLog(id)
    return now.runs.length > 0 && now.runs[now.runs.length - 1].ended === undefined ? now : undefined
  }).catch(() => {
    throw new Error(
      `the executor container started no worker within 120 s; check docker logs ${id} for a "supervisor: domain ${DOMAIN_ID} HALTED" line, then run scripts/devnet.sh config`,
    )
  })
  if (log.enforcement !== "limits on, uids on, netns on") {
    throw new Error(`executor enforcement is "${log.enforcement}", want limits on, uids on, netns on; check docker logs ${id}`)
  }
  const run = log.runs[log.runs.length - 1]
  if (!run.started.endsWith("limits on")) throw new Error(`executor worker started with "${run.started}", want limits on`)
  console.log(`ok executor started: worker ${run.started}`)
}

export async function serviceContainer(service: string): Promise<string> {
  const ids = (
    await docker(
      "ps",
      "-aq",
      "--filter",
      `label=com.docker.compose.project=${COMPOSE_PROJECT}`,
      "--filter",
      `label=com.docker.compose.service=${service}`,
    )
  )
    .split("\n")
    .filter((l) => l !== "")
  if (ids.length !== 1) {
    throw new Error(`found ${ids.length} ${service} containers in Compose project ${COMPOSE_PROJECT}, want 1; run scripts/devnet.sh up`)
  }
  return ids[0]
}

async function runningExecutor(): Promise<string> {
  const id = await serviceContainer("executor")
  if ((await docker("inspect", "-f", "{{.State.Running}}", id)) === "false") {
    await startExecutor(id)
    console.log("ok started the executor container left stopped by an earlier run")
  }
  return id
}

export async function executorDown<T>(id: string, how: "stop" | "kill", body: () => Promise<T>): Promise<T> {
  let value: T | undefined
  let failure: { error: unknown } | undefined
  try {
    await step(how === "stop" ? "executor stopped" : "executor killed", async () => {
      await docker(how, id)
      assert.equal(await docker("inspect", "-f", "{{.State.Running}}", id), "false", `executor running after docker ${how}`)
    })
    value = await body()
  } catch (error) {
    failure = { error }
  }
  // After an accepted attack the executor stays stopped.
  if (failure !== undefined && isAttackAccepted(failure.error)) throw failure.error
  try {
    await startExecutor(id)
  } catch (e) {
    throw new Error(failure === undefined ? message(e) : `${message(failure.error)}; starting the executor also failed: ${message(e)}`)
  }
  if (failure !== undefined) throw failure.error
  return value as T
}

export const UPDATE_INTERVAL = 30 // the devnet build's UpdateMinNumMomentums
export const DRAIN_MOMENTA = FEE_EPOCH_MOMENTUMS + 4 * (UPDATE_INTERVAL + 5)
export const MOMENTUM_MS = 10_000

// Waits for an accepted Settlement Update whose receive acknowledges a
// momentum at or above height; returns that acknowledged height.
export async function updateAt(ctx: Ctx, height: number): Promise<number> {
  const updateData = ctx.zenon.embedded.settlement.update().data
  const frontier = (await ctx.zenon.ledger.getFrontierMomentum()).height
  const wait = (Math.max(0, height - frontier) + UPDATE_INTERVAL + 10) * MOMENTUM_MS + 120_000
  return waitFor(`a Settlement Update acknowledging momentum ${height}`, wait, async () => {
    const { list } = await ctx.zenon.ledger.getAccountBlocksByPage(SETTLEMENT_ADDRESS, 0, 50)
    for (const block of list) {
      if (block.blockType !== BlockTypeEnum.ContractReceive || block.momentumAcknowledged.height < height) continue
      const data = Buffer.from(block.data)
      if (data.length !== 8 || data.readBigUInt64BE() !== 1n) continue
      if (block.pairedAccountBlock !== undefined && Buffer.from(block.pairedAccountBlock.data).equals(Buffer.from(updateData))) {
        return (await confirmedBlock(ctx, block.hash)).momentumAcknowledged.height
      }
    }
    return undefined
  })
}

// Waits until the fee epoch queue is empty.
export async function drain(ctx: Ctx): Promise<void> {
  let epoch: number | undefined
  await waitFor("the fee epoch queue to drain", DRAIN_MOMENTA * MOMENTUM_MS + 120_000, async () => {
    const head = (await ctx.zenon.embedded.settlement.getFeeInfo()).pendingEpochHead
    epoch = head?.epoch
    return head === null ? true : undefined
  }).catch((e) => {
    throw new Error(
      `fee epoch ${epoch} did not settle within ${DRAIN_MOMENTA} momenta; check the node runs the devnet build (FeeEpochMomentums 60) and that the pillars send Settlement Update; ${message(e)}`,
    )
  })
}

export async function quiesced(ctx: Ctx): Promise<boolean> {
  const info = await ctx.zenon.embedded.settlement.getDomainInfo(DOMAIN_ID)
  return info !== null && info.inputCursor !== null && info.inputCursor.consumedInputCount === info.receivedInputCount
}

export async function quiesce(ctx: Ctx, timeoutMs: number): Promise<void> {
  await waitFor(`domain ${DOMAIN_ID} to consume every input Settlement received`, timeoutMs, async () =>
    (await quiesced(ctx)) ? true : undefined,
  )
}

// Waits until the gateway serves Settlement's latest batch. It fails when
// the supervisor halts, the gateway turns INCONSISTENT, or the gateway's
// latest batch id stops rising for stallMs.
export async function caughtUp(ctx: Ctx, gateway: GatewayClient, id: string, label: string, stallMs: number): Promise<void> {
  let best: bigint | undefined
  let since = Date.now()
  const result = await waitFor<{ ended?: string; batchId?: number }>(`${label} to catch up`, Number.POSITIVE_INFINITY, async () => {
    if (Date.now() - since >= stallMs) {
      return { ended: `the gateway's latest batch stayed at ${best ?? -1} for ${stallMs / 60_000} minutes` }
    }
    const runs = (await supervisorLog(id)).runs
    const ended = runs.length > 0 ? runs[runs.length - 1].ended : undefined
    if (ended !== undefined && (ended.startsWith("HALTED") || ended.startsWith("CONFIG_ERROR"))) return { ended }
    const head = (await gateway.getHead(DOMAIN_ID)).unverified
    if (head.status === "INCONSISTENT") return { ended: `gateway INCONSISTENT at batch ${head.inconsistentAt}` }
    const latest = head.latest?.batchId ?? -1n
    if (best === undefined || latest > best) {
      best = latest
      since = Date.now()
    }
    const nextBatchId = (await ctx.zenon.embedded.settlement.getDomainInfo(DOMAIN_ID))?.inputCursor?.nextBatchId
    if (nextBatchId === undefined) return undefined
    if (head.status === "OK" && (nextBatchId === 0 || latest === BigInt(nextBatchId) - 1n)) return { batchId: nextBatchId - 1 }
    return undefined
  })
  if (result.ended !== undefined) throw new Error(`${label} stopped catching up: ${result.ended}; check docker logs ${id}`)
  console.log(`ok ${label} at Settlement's batch ${result.batchId}`)
}

// One executor-set member, as getExecutorSet reports it.
export interface Member {
  pillarName: string
  status: number
  timedOut: boolean
  timedOutEpoch: number
}

const isActive = (m: Member) => m.status === settlement.ExecutorStatus.ACTIVE

// primary(domainId, epoch) as go-zenon computes it: the ACTIVE members
// not timed out at the epoch, or every ACTIVE one when all are, in the
// set's storage order, which is by pillar name. A mark at epoch M
// holds through M + 1. Settlement also requires the member's pillar
// to be active; the devnet's three genesis pillars always are.
export function proposerPrimary(members: Member[], domainId: number, epoch: number): string | undefined {
  const active = members.filter(isActive).sort((a, b) => (a.pillarName < b.pillarName ? -1 : a.pillarName > b.pillarName ? 1 : 0))
  const eligible = active.filter((m) => !(m.timedOut && epoch <= m.timedOutEpoch + 1))
  const pool = eligible.length > 0 ? eligible : active
  return pool.length === 0 ? undefined : pool[(epoch + domainId) % pool.length].pillarName
}

// The pillars other than dev1 with an ACTIVE executor-set member.
export function otherPillars(members: Member[]): string[] {
  return members.filter((m) => isActive(m) && m.pillarName !== PILLAR_NAME).map((m) => m.pillarName)
}

// Waits for a frontier height at most maxOffset momentums into its fee
// epoch whose primary is want, or any primary when want is undefined.
export async function waitRound(
  ctx: Ctx,
  maxOffset: number,
  want?: string,
): Promise<{ epoch: number; height: number; primary: string }> {
  const what = `a frontier at most ${maxOffset} momentums into a fee epoch${want === undefined ? "" : ` with ${want} the primary`}`
  return waitFor(what, 3 * FEE_EPOCH_MOMENTUMS * 10_000 + 120_000, async () => {
    const height = (await ctx.zenon.ledger.getFrontierMomentum()).height
    if (height % FEE_EPOCH_MOMENTUMS > maxOffset) return undefined
    const epoch = Math.floor(height / FEE_EPOCH_MOMENTUMS)
    const primary = proposerPrimary((await ctx.zenon.embedded.settlement.getExecutorSet()).list, DOMAIN_ID, epoch)
    if (primary === undefined || (want !== undefined && primary !== want)) return undefined
    return { epoch, height, primary }
  })
}

// Lifts a submit pause the caller set, global or domain 1's, while it
// is in force. unsure: a pause send of the caller's failed, so its
// receive may still land; the lift is then sent whatever the state
// reads, the admin's account chain orders it after that send, and
// Settlement may refuse it. Returns whether it sent a lift.
export async function liftSubmitPause(ctx: Ctx, admin: KeyPair, global: boolean, unsure: boolean): Promise<boolean> {
  const api = ctx.zenon.embedded.settlement
  const paused = async () => {
    const state = await api.getPauseState()
    const scope = global ? state.global : state.domains.find((d) => d.domainId === DOMAIN_ID)
    return scope?.submitPaused ?? false
  }
  const inForce = await paused()
  if (!inForce && !unsure) return false
  const tx = api.pause(global ? 0 : DOMAIN_ID, global, settlement.PauseScope.PAUSE_SUBMIT, false)
  await send(admin, tx, unsure ? "either" : true)
  const name = global ? "global" : "domain"
  if (await paused()) throw new Error(`the ${name} submit pause is still in force after the lift`)
  console.log(`ok cleanup: ${name} submit pause lifted`)
  return true
}

export type PauseScopeName = "submit" | "relay"
// One scope of a pause state, as getPauseState reports it.
export interface ScopeState {
  paused: boolean
  endHeight: number
}

// The lowest height at which Settlement accepts a set of a scope that
// these states cover, or null while one of them is in force.
// Settlement refuses a set from a state's end height until
// PAUSE_COOLDOWN momentums later. The end height is the lift height, or
// the set height plus the maximum pause duration for a pause that
// lapsed, and 0 for a scope never set.
export function pauseSettableAt(covering: ScopeState[]): number | null {
  let at = 0
  for (const state of covering) {
    if (state.paused) return null
    if (state.endHeight !== 0) at = Math.max(at, state.endHeight + PAUSE_COOLDOWN)
  }
  return at
}

// Waits until a block received at the height lies the confirmation
// depth behind the frontier, where an executor that decides from a
// confirmed height sees it. Returns that frontier height.
export async function waitConfirmed(height: number): Promise<number> {
  const at = height + CONFIRMATION_DEPTH
  await waitHeight(at)
  return at
}

// Runs the sends an executor hold makes, then waits until the frontier
// they ended at is confirmed. The executor reads only confirmed
// momenta and builds a batch from the inputs it can read, so restarted
// after this it sees every held input at once.
export async function confirmHeld<T>(body: () => Promise<T>): Promise<T> {
  const value = await body()
  await waitConfirmed((await Zenon.getInstance().ledger.getFrontierMomentum()).height)
  return value
}

// Waits until Settlement accepts a set of the scope: global covers the
// global state only, a domain set also domain 1's.
export async function waitPauseSettable(ctx: Ctx, global: boolean, scope: PauseScopeName): Promise<void> {
  const state = await ctx.zenon.embedded.settlement.getPauseState()
  const of = (s: { submitPaused: boolean; relayPaused: boolean; submitEndHeight: number; relayEndHeight: number }): ScopeState =>
    scope === "submit" ? { paused: s.submitPaused, endHeight: s.submitEndHeight } : { paused: s.relayPaused, endHeight: s.relayEndHeight }
  const covering: ScopeState[] = []
  if (state.global !== null) covering.push(of(state.global))
  const domain = state.domains.find((d) => d.domainId === DOMAIN_ID)
  if (!global && domain !== undefined) covering.push(of(domain))
  const at = pauseSettableAt(covering)
  if (at === null) throw new Error(`the ${scope} pause is already in force`)
  if (at > (await ctx.zenon.ledger.getFrontierMomentum()).height) {
    console.log(`ok waiting out the ${scope} pause cooldown until momentum ${at}`)
    await waitHeight(at)
  }
}

export interface Tracked {
  at(tag: TagName): Promise<ReceiptResult>
}

const TAGS: TagName[] = ["pending", "latest", "finalized"]

export function track(ctx: Ctx, label: string, sendHash: Hash, expect: (r: ReceiptResult) => void): Tracked {
  const slots = TAGS.map(() => {
    let resolve!: (r: ReceiptResult) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<ReceiptResult>((res, rej) => {
      resolve = res
      reject = rej
    })
    // Without a caller waiting yet, a rejection must not raise unhandledRejection.
    promise.catch(() => {})
    return { promise, resolve, reject }
  })

  const check = async (r: ReceiptResult, seenAtLatest: bigint | undefined): Promise<void> => {
    if (r.tag === "pending") assert.equal(r.verified, false, `${label} receipt at pending is verified`)
    else assert.equal(r.verified, true, `${label} receipt at ${r.tag} is not verified`)
    try {
      await ctx.gateway.verifyReceipt(sendHash.toString(), r)
    } catch (e) {
      throw new Error(`${label} receipt at ${r.tag}: ${message(e)}`)
    }
    if (r.tag === "finalized") assert.equal(r.batchId, seenAtLatest, `${label} batch id changed between latest and finalized`)
    if (r.tag !== "pending") {
      const where = `${label} receipt at ${r.tag}: batch ${r.batchId}`
      const entry = await ctx.zenon.embedded.settlement.getBatch(DOMAIN_ID, batchNumber(r.batchId))
      assert.ok(entry !== null, `${where} has no Settlement entry`)
      const daHash = entry.daHash.toString()
      const hexBundle: unknown = (await ctx.gateway.getBundle(daHash)).bundle
      assert.ok(typeof hexBundle === "string" && /^(?:[0-9a-fA-F]{2})*$/.test(hexBundle), `${where} bundle is not hex`)
      const bundle = Buffer.from(hexBundle, "hex")
      assert.equal(Buffer.from(sha3(bundle)).toString("hex"), daHash, `${where} bundle hash`)
    }
    expect(r)
  }

  const poll = async () => {
    let seen = -1
    let latestBatch: bigint | undefined
    try {
      for (;;) {
        let r: ReceiptResult | undefined
        try {
          r = (await ctx.gateway.getReceipt(sendHash.toString())).unverified
        } catch (e) {
          if (!(e instanceof NotFoundError)) throw e
        }
        if (r !== undefined) {
          const index = TAGS.indexOf(r.tag)
          const was = seen < 0 ? "not seen" : TAGS[seen]
          if (index < seen) throw new Error(`${label} receipt went back from ${was} to ${r.tag}`)
          if (index > seen) {
            if (index !== seen + 1) throw new Error(`${label} receipt went from ${was} to ${r.tag}`)
            await check(r, latestBatch)
            if (r.tag === "latest") latestBatch = r.batchId
            seen = index
            console.log(`ok ${label} receipt at ${r.tag}: ${r.receipt.status}, batch ${r.batchId}`)
            slots[index].resolve(r)
            if (r.tag === "finalized") return
          }
        }
        await sleep(2000)
      }
    } catch (e) {
      for (const slot of slots) slot.reject(e)
    }
  }
  void poll()

  const timeouts: Record<TagName, number> = {
    pending: 180_000,
    latest: 300_000,
    finalized: Number(WITHDRAWAL_DELAY) * 10_000 + 180_000,
  }
  const tracked: Tracked = {
    at(tag) {
      let timer: NodeJS.Timeout
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} receipt at ${tag}: timed out after ${timeouts[tag] / 1000} s`)),
          timeouts[tag],
        )
      })
      return Promise.race([slots[TAGS.indexOf(tag)].promise, timeout]).finally(() => clearTimeout(timer))
    },
  }
  trackers.push(tracked)
  return tracked
}

export function depositTo(
  ctx: Ctx,
  label: string,
  contractId: Hash,
  amount: bigint,
  expect: (r: ReceiptResult) => void,
  token: TokenStandard = ZNN_ZTS,
): Promise<Tracked> {
  return step(label, async () => {
    const tx = ctx.zenon.embedded.settlement.deposit(DOMAIN_ID, contractId, PLASMA_LIMIT, token, amount)
    return track(ctx, label, (await send(user, tx)).hash, expect)
  })
}

export type Variant = "vault" | "vault-testhook"
export type Artifact = Variant | "counter" | "counter-v2"
export interface Vault {
  iface: ContractInterface
  codeHash: string
  contractId: Hash
  deployFee: bigint // the ZNN the finalize send attaches
}

// Reads a contract build from zeno-contract-sdk-rs's examples and
// checks its module against the hash file beside it.
export async function loadArtifact(name: Artifact): Promise<{ module: Buffer; iface: ContractInterface; codeHash: string }> {
  const example = name.startsWith("counter") ? "counter" : "vault"
  const dir = path.join(SOURCE_ROOT, `zeno/zeno-contract-sdk-rs/examples/${example}/artifacts`)
  const read = (suffix: string) =>
    readFile(path.join(dir, `${name}.${suffix}`)).catch(() => {
      throw new Error(`${example} artifacts not found at ${dir}; run scripts/devnet.sh up first`)
    })
  const module = await read("wasm")
  const hashes = JSON.parse((await read("hashes.json")).toString())
  const iface = parseInterface(JSON.parse((await read("interface.json")).toString()))
  const codeHash = Buffer.from(sha3(module)).toString("hex")
  assert.equal(codeHash, hashes.code_hash, `${name} module hash differs from ${name}.hashes.json`)
  return { module, iface, codeHash }
}

// Stages payload as a chunked input to WASM_DEPLOYER from user and
// sends the finalize, which is the domain's input. A live record of
// the same payload resumes. Returns the finalize's send hash and fee.
export async function stageChunked(ctx: Ctx, label: string, payload: Uint8Array): Promise<{ hash: Hash; fee: bigint }> {
  const settlementApi = ctx.zenon.embedded.settlement
  const prices = await settlementApi.getPeripheryConfig()
  if (prices === null) throw new Error("periphery prices not set; run scripts/devnet.sh config")

  const plan = settlement.planChunkedInput(payload, { znnPerByteOfPayload: prices.znnPerByteOfPayload }, 0)
  const live = async () => {
    const record = await settlementApi.getChunkedInputRecord(DOMAIN_ID, user.address, plan.payloadHash)
    return record !== null && !record.isExpired ? record : null
  }
  const resuming = (await live()) !== null

  // The start and the chunks only stage the payload on Settlement; the
  // finalize is the domain's input, so only it has a receipt.
  await step(`${label} started`, async () => {
    if (resuming) {
      console.log(`ok resuming the live chunked-input record for ${plan.payloadHash}`)
      return
    }
    await send(
      user,
      settlementApi.chunkedInputStart(DOMAIN_ID, WASM_DEPLOYER, PLASMA_LIMIT, plan.payloadHash, plan.totalSize, plan.chunkCount),
    )
  })

  await step(`${label} sent ${plan.chunkCount} chunks`, async () => {
    for (const chunk of plan.chunks) {
      await send(
        user,
        settlementApi.chunkedInputChunk(DOMAIN_ID, plan.payloadHash, chunk.index, chunk.chunkHash, chunk.data),
        resuming ? "either" : true,
      )
    }
  })

  await step(`all ${plan.chunkCount} chunks held by Settlement`, async () => {
    const record = await live()
    assert.ok(record !== null, "no live chunked-input record")
    assert.equal(record.receivedCount, plan.chunkCount, "chunks held by Settlement")
  })

  const { hash } = await step(`${label} finalize sent`, () =>
    send(user, settlementApi.chunkedInputFinalize(DOMAIN_ID, plan.payloadHash, plan.fee)),
  )
  await step(`${label} chunked-input record cleared`, async () => {
    assert.equal(
      await settlementApi.getChunkedInputRecord(DOMAIN_ID, user.address, plan.payloadHash),
      null,
      "chunked-input record after finalize",
    )
  })
  return { hash, fee: plan.fee }
}

// Stages a DEPLOY payload and tracks its finalize to SUCCESS.
export async function deployPayload(ctx: Ctx, label: string, payload: Uint8Array): Promise<{ contractId: Hash; fee: bigint }> {
  const { hash, fee } = await stageChunked(ctx, label, payload)
  const finalize = track(ctx, `${label} finalize`, hash, (r) => {
    expectStatus(r, "SUCCESS")
    assert.notEqual(r.receipt.contractId, "00".repeat(32), "deploy contractId")
  })
  const contractId = Hash.parse((await finalize.at("pending")).receipt.contractId)
  await step(`deployed ${label} as ${contractId}`, async () => {})
  return { contractId, fee }
}

export async function deployContract(ctx: Ctx, name: Artifact, metadata: ContractMetadata): Promise<Vault> {
  const { module, iface, codeHash } = await loadArtifact(name)
  // The DEPLOY payload to WASM_DEPLOYER, after the interface and size
  // checks.
  const payload = await step(`${name} artifacts verified (code hash ${codeHash})`, async () =>
    prepareDeploy(module, metadata, iface, {
      interfaceEncodings: ctx.contracts.interfaceEncodings,
      maxChunkedPayload: RUNTIME_CONFIG.maxChunkedPayload,
    }),
  )
  const { contractId, fee } = await deployPayload(ctx, name, payload)
  return { iface, codeHash, contractId, deployFee: fee }
}

export function deployVault(ctx: Ctx, variant: Variant): Promise<Vault> {
  return deployContract(ctx, variant, IMMUTABLE_METADATA)
}

export async function buyStorage(ctx: Ctx, target: { contractId: Hash }, bytes: bigint): Promise<Tracked> {
  const api = ctx.zenon.embedded.settlement
  return step(`buy ${bytes} bytes of storage`, async () => {
    const prices = await api.getPeripheryConfig()
    if (prices === null) throw new Error("periphery prices not set; run scripts/devnet.sh config")
    const { hash } = await send(user, api.buyStorage(DOMAIN_ID, target.contractId, bytes, bytes * prices.znnPerByteOfState))
    return track(ctx, `buy ${bytes} bytes`, hash, (r) => {
      expectStatus(r, "SUCCESS")
      assert.equal(r.receipt.contractId, target.contractId.toString(), "buyStorage contractId")
    })
  })
}

export async function balanceAt(ctx: Ctx, vault: Vault, account: Address, tag: Tag, asset: Hash = ZNN_ASSET): Promise<bigint | null> {
  const key = zenoSelectorV1.storageKey(vault.iface, "balances", [l1Caller(account).getBytes(), asset.getBytes()])
  const read = verified(await ctx.contracts.storage(vault.contractId.toString(), Buffer.from(key).toString("hex"), tag), 1)
  if (!read.present || read.value === null) return null
  return zenoSelectorV1.decodeStorageValue(vault.iface, "balances", Buffer.from(read.value, "hex")) as bigint
}

// Returns the result of a read proven against the root Settlement
// accepted, with the given number of proofs.
export function verified<T>(read: RootChecked<ReadAnswer<T>>, proofs: number): T {
  const { check } = read
  assert.ok(
    check.proofs === proofs && check.pathsChecked && check.rootChecked,
    `read not verified: proofs ${check.proofs} (want ${proofs}), pathsChecked ${check.pathsChecked}, rootChecked ${check.rootChecked}`,
  )
  if ("unverified" in read) throw new Error("read not verified: the answer is the gateway's")
  assert.ok(read.result !== null, `the ${read.view} view carries no proven result`)
  return read.result
}

export function events(iface: ContractInterface, r: ReceiptResult): DecodedEvent[] {
  return r.events.map((e) => {
    const event = zenoSelectorV1.decodeEvent(iface, e.topics, Buffer.from(e.data, "hex"))
    if (event === null) throw new Error(`unknown event with topic ${e.topics[0]} in receipt of ${r.sendHash}`)
    return event
  })
}

export function expectDeposited(vault: Vault, r: ReceiptResult, amount: bigint, asset: Hash = ZNN_ASSET): void {
  expectStatus(r, "SUCCESS")
  const [event, ...rest] = events(vault.iface, r)
  assert.ok(event !== undefined && rest.length === 0 && event.name === "Deposited", "receipt holds exactly one Deposited event")
  assert.equal(event.fields.amount, amount, "Deposited amount")
  // A vault interface that types the field bytes32 decodes it as bytes,
  // one that types it assetId as hex.
  const eventAsset = event.fields.asset
  const assetHex = eventAsset instanceof Uint8Array ? Buffer.from(eventAsset).toString("hex") : eventAsset
  assert.equal(assetHex, asset.toString(), "Deposited asset")
  assert.equal(event.fields.account, l1Caller(user.address).toString(), "Deposited account")
}

export function expectRefund(r: ReceiptResult, recipient: Address, amount: bigint): void {
  assert.equal(r.outbox.length, 1, `outbox items of ${r.sendHash}`)
  const item = r.outbox[0]
  assert.equal(item.kind, "L1_WITHDRAWAL", "refund kind")
  assert.equal(item.sourceContract, "00".repeat(32), "refund sourceContract")
  assert.equal(item.recipient, recipient.toString(), "refund recipient")
  assert.equal(item.assetId, ZNN_ASSET.toString(), "refund assetId")
  assert.equal(item.amount, amount.toString(), "refund amount")
}

export type WithdrawalState = "unprocessed" | "queued" | "released"

export async function withdrawalState(ctx: Ctx, outboxId: string): Promise<WithdrawalState> {
  const api = ctx.zenon.embedded.settlement
  if (!(await api.isOutboxProcessed(Hash.parse(outboxId)))) return "unprocessed"
  for (let page = 0; ; page++) {
    const queue = await api.getReleaseQueue(DOMAIN_ID, page, RPC_MAX_PAGE_SIZE)
    if (queue.list.some((e) => e.outboxId.toString() === outboxId)) return "queued"
    if (queue.list.length < RPC_MAX_PAGE_SIZE) return "released"
  }
}

export async function relayTemplate(ctx: Ctx, outboxId: string): Promise<{ tx: AccountBlockTemplate; batchId: bigint }> {
  const proof = await ctx.gateway.getOutboxProof(outboxId)
  if ("unverified" in proof) throw new Error(`the outbox proof of ${outboxId} is not checked against Settlement's root`)
  const message = Buffer.from(proof.message, "hex")
  const inclusionProof = Buffer.from(proof.inclusionProof, "hex")
  // The relay is bound to the id through the proven message bytes
  // alone; the gateway's decoded copy of the message is not read. The
  // message is a withdrawal or a burn, the two kinds Settlement relays.
  const decoded = decodeOutboxMessage(message)
  const rebuiltId = settlement.outboxId(DOMAIN_ID, proof.batchId, decoded.inputIndex, decoded.outboxIndex)
  assert.equal(rebuiltId.toString(), outboxId, "outbox id rebuilt from the proven message")
  const root = settlement.outboxProofRoot(message, inclusionProof).toString()
  assert.equal(root, proof.outboxRoot, "outbox root rebuilt from the proof")
  const batch = await ctx.zenon.embedded.settlement.getBatch(DOMAIN_ID, batchNumber(proof.batchId))
  assert.equal(root, batch?.outboxRoot.toString(), `outbox root Settlement holds for batch ${proof.batchId}`)
  return {
    tx: ctx.zenon.embedded.settlement.relayMessage(DOMAIN_ID, proof.batchId, message, inclusionProof),
    batchId: proof.batchId,
  }
}

// Returns totalReleased read while the withdrawal was not yet released.
export async function relay(ctx: Ctx, label: string, outboxId: string): Promise<bigint> {
  const api = ctx.zenon.embedded.settlement
  const info = await api.getAssetInfo(DOMAIN_ID, ZNN_ASSET)
  if (info === null) throw new Error(`domain ${DOMAIN_ID} ZNN asset info not found`)
  if ((await withdrawalState(ctx, outboxId)) === "released") {
    throw new Error(`${label}: withdrawal ${outboxId} was released before the flow read totalReleased; re-run the flow`)
  }
  const { tx, batchId } = await step(
    `${label}: outbox ${outboxId} rebuilt from the proven message and its root matches Settlement's`,
    () => relayTemplate(ctx, outboxId),
  )
  await step(`${label}: batch ${batchId} finalized on Settlement`, () =>
    waitFor(`batch ${batchId} to finalize on Settlement`, Number(WITHDRAWAL_DELAY) * 10_000 + 300_000, async () =>
      (await api.getBatch(DOMAIN_ID, batchNumber(batchId)))?.isFinalized ? true : undefined,
    ),
  )
  await registerRelay(ctx, label, outboxId, tx)
  await conservation(`${label} relay`)
  return info.totalReleased
}

// Sends the relay unless another sender registered the outbox first.
// After the send, Settlement must hold the outbox as processed, whether
// this flow's relay was accepted or another sender's relay came first.
export async function registerRelay(ctx: Ctx, label: string, outboxId: string, tx: AccountBlockTemplate): Promise<void> {
  const api = ctx.zenon.embedded.settlement
  const processed = () => api.isOutboxProcessed(Hash.parse(outboxId))
  if (await processed()) {
    console.log(`ok ${label}: registered by another sender`)
    return
  }
  const { accepted } = await send(user, tx, "either")
  if (accepted) {
    if (!(await processed())) {
      throw new Error(`${label}: RelayMessage was accepted but the outbox ${outboxId} is not processed`)
    }
    console.log(`ok ${label}: registered by this flow`)
  } else if (await processed()) {
    console.log(`ok ${label}: registered by another sender`)
  } else {
    throw new Error(`${label}: RelayMessage was rejected and the outbox ${outboxId} is not processed`)
  }
}

// Sends pairs until the two sends of one pair are confirmed at the same
// momentum height, where Settlement orders them by the tie-break of the
// canonical key. Returns every send and that pair.
export async function pairInOneMomentum<T>(
  sendPair: () => Promise<[T, T]>,
  heightOf: (sent: T) => Promise<number>,
  maxPairs = 3,
): Promise<{ sent: T[]; pair: [T, T] }> {
  const sent: T[] = []
  for (let i = 0; i < maxPairs; i++) {
    const pair = await sendPair()
    sent.push(...pair)
    const [a, b] = await Promise.all(pair.map(heightOf))
    if (a === b) return { sent, pair }
  }
  throw new Error(`no pair landed in one momentum in ${maxPairs} attempts; the tie-break was not exercised`)
}

export async function release(ctx: Ctx, label: string, outboxId: string, amount: bigint, releasedBefore: bigint): Promise<void> {
  const api = ctx.zenon.embedded.settlement
  const first = await withdrawalState(ctx, outboxId)
  if (first === "unprocessed") throw new Error(`${label}: withdrawal is ${first}, want queued or released`)
  let accepted = false
  if (first === "queued") {
    accepted = (await send(user, api.releaseWithdrawals(DOMAIN_ID), "either")).accepted
    await waitFor(`withdrawal ${outboxId} to be released`, 180_000, async () =>
      (await withdrawalState(ctx, outboxId)) === "released" ? true : undefined,
    )
  }
  const after = await api.getAssetInfo(DOMAIN_ID, ZNN_ASSET)
  assert.ok(
    after !== null && after.totalReleased >= releasedBefore + amount,
    `${label}: totalReleased grew by less than ${amount}`,
  )
  console.log(`ok ${label}: released by ${accepted ? "this flow" : "another sender"}`)
  await conservation(`${label} release`)
}
