import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const noCompose = spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status !== 0
const skip = noCompose ? "docker compose is not available" : false

// The shape of go-zenon's devnet compose file: its fixed container
// and network names, its built images, and host ports that follow the
// DEVNET_* variables.
const goZenonCompose = `
services:
  pillar:
    build:
      context: .
      dockerfile: docker/devnet/Dockerfile
    image: go-zenon-devnet:latest
    container_name: znnd-devnet-pillar
    ports:
      - "\${DEVNET_BIND_ADDRESS:-127.0.0.1}:\${DEVNET_PILLAR_HTTP_PORT:-35991}:35997"
    networks: [devnet]
  pillar2:
    image: go-zenon-devnet:latest
    container_name: znnd-devnet-pillar2
    networks: [devnet]
  pillar3:
    image: go-zenon-devnet:latest
    container_name: znnd-devnet-pillar3
    networks: [devnet]
  rpc:
    image: go-zenon-devnet:latest
    container_name: znnd-devnet-rpc
    ports:
      - "\${DEVNET_BIND_ADDRESS:-127.0.0.1}:\${DEVNET_HTTP_PORT:-35997}:35997"
      - "\${DEVNET_BIND_ADDRESS:-127.0.0.1}:\${DEVNET_WS_PORT:-35998}:35998"
    networks: [devnet]
  observer:
    image: go-zenon-devnet:latest
    container_name: znnd-devnet-observer
    networks: [devnet]
  syncnode:
    image: go-zenon-devnet:latest
    container_name: znnd-devnet-syncnode
    profiles: [sync]
    ports:
      - "\${DEVNET_BIND_ADDRESS:-127.0.0.1}:\${DEVNET_SYNC_HTTP_PORT:-35999}:35997"
      - "\${DEVNET_BIND_ADDRESS:-127.0.0.1}:\${DEVNET_SYNC_WS_PORT:-36001}:35998"
    networks: [devnet]
  explorer:
    build:
      context: .
      dockerfile: docker/explorer/Dockerfile
    image: go-zenon-devnet-explorer:latest
    container_name: znnd-devnet-explorer
    ports:
      - "\${DEVNET_BIND_ADDRESS:-127.0.0.1}:36000:80"
    networks: [devnet]
networks:
  devnet:
    name: znnd-devnet
    driver: bridge
`

const goZenonServices = ["pillar", "pillar2", "pillar3", "rpc", "observer", "syncnode", "explorer"]

interface Port {
  host_ip?: string
  published?: string
  target: number
}

interface Service {
  image?: string
  profiles?: string[]
  ports?: Port[]
  pids_limit?: number
  volumes?: { type: string; source: string; target: string; read_only?: boolean }[]
  secrets?: { source: string; target?: string }[]
  build?: { args?: Record<string, string>; additional_contexts?: Record<string, string> }
}

// A source tree with go-zenon's compose file and .git directory and a
// zeno-executor directory, laid out as ZENO_DEVNET_SRC expects.
function fixture(t: TestContext): string {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "devnet-compose-"))
  t.after(() => fs.rmSync(src, { recursive: true, force: true }))
  const gz = path.join(src, "zenon-network", "go-zenon")
  fs.mkdirSync(path.join(gz, ".git"), { recursive: true })
  fs.mkdirSync(path.join(src, "zeno", "zeno-executor"), { recursive: true })
  fs.writeFileSync(path.join(gz, "docker-compose.yml"), goZenonCompose)
  return src
}

// Runs docker compose config for this repository's compose file with
// every profile, in an environment free of the caller's Compose and
// devnet variables.
function config(env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const base: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(COMPOSE_|DEVNET_|ZENO_DEVNET_|EXECUTOR_)/.test(k)) continue
    base[k] = v
  }
  const r = spawnSync(
    "docker",
    ["compose", "-p", "zeno-devnet", "-f", "docker-compose.yml", "--profile", "sync", "--profile", "replacement", "config", "--format", "json"],
    { cwd: root, env: { ...base, ...env }, encoding: "utf8", timeout: 60_000 },
  )
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

function services(t: TestContext, env: Record<string, string> = {}): { src: string; svc: Record<string, Service> } {
  const src = fixture(t)
  const r = config({ ZENO_DEVNET_SRC: src, EXECUTOR_KEY: "aa", EXECUTOR_B_KEY: "bb", EXECUTOR_DEV2_KEY: "cc", ...env })
  assert.equal(r.status, 0, `docker compose config failed: ${r.stderr}`)
  return { src, svc: (JSON.parse(r.stdout) as { services: Record<string, Service> }).services }
}

test("every published port is on loopback when the shell binds 0.0.0.0", { skip }, (t) => {
  const { svc } = services(t, { DEVNET_BIND_ADDRESS: "0.0.0.0" })
  const published = Object.entries(svc).flatMap(([name, s]) => (s.ports ?? []).map((p) => ({ name, ...p })))
  assert.ok(published.length >= 6, `expected the devnet's published ports, got ${JSON.stringify(published)}`)
  for (const p of published) assert.equal(p.host_ip, "127.0.0.1", `${p.name} publishes ${p.published} on ${p.host_ip}`)
})

test("the devnet's host ports ignore go-zenon's port variables", { skip }, (t) => {
  const { svc } = services(t, {
    DEVNET_PILLAR_HTTP_PORT: "45991",
    DEVNET_HTTP_PORT: "45997",
    DEVNET_WS_PORT: "45998",
    DEVNET_SYNC_HTTP_PORT: "45999",
  })
  const ports = (name: string) => (svc[name]?.ports ?? []).map((p) => `${p.published}:${p.target}`).sort()
  assert.deepEqual(ports("pillar"), ["35991:35997"])
  assert.deepEqual(ports("rpc"), ["35997:35997", "35998:35998"])
  assert.deepEqual(ports("explorer"), ["36000:80"])
  assert.deepEqual(ports("gateway"), ["35999:35999"])
  assert.deepEqual(ports("gateway-b"), ["36002:35999"])
  assert.deepEqual(ports("gateway-dev2"), ["36004:35999"])
})

test("gateway-dev2 publishes its port on loopback", { skip }, (t) => {
  const { svc } = services(t)
  assert.deepEqual(
    (svc["gateway-dev2"]?.ports ?? []).map((p) => `${p.host_ip}:${p.published}:${p.target}`),
    ["127.0.0.1:36004:35999"],
  )
})

test("executor-dev2 and gateway-dev2 run only under the replacement profile", { skip }, (t) => {
  const { svc } = services(t)
  assert.deepEqual(svc["executor-dev2"]?.profiles, ["replacement"])
  assert.deepEqual(svc["gateway-dev2"]?.profiles, ["replacement"])
})

test("executor-dev2 and gateway-dev2 hold their own state and executor-dev2's config and key", { skip }, (t) => {
  const { svc } = services(t)
  const mounts = (name: string) =>
    (svc[name]?.volumes ?? []).map((v) => `${v.type === "bind" ? path.relative(root, v.source) : v.source}:${v.target}${v.read_only ? ":ro" : ""}`)
  assert.deepEqual(mounts("executor-dev2"), [
    "executor-dev2-data:/var/lib/executor",
    "config/executor-dev2.json:/etc/executor/executor.json:ro",
  ])
  assert.deepEqual(mounts("gateway-dev2"), [
    "executor-dev2-data:/var/lib/executor:ro",
    "gateway-dev2-data:/var/lib/gateway",
    "config/gateway.json:/etc/gateway/gateway.json:ro",
  ])
  assert.deepEqual(
    (svc["executor-dev2"]?.secrets ?? []).map((s) => s.source),
    ["executor_dev2_key"],
  )
})

test("the sync node publishes no host port and keeps its profile", { skip }, (t) => {
  const { svc } = services(t)
  assert.ok(svc.syncnode, "syncnode is missing from the config")
  assert.deepEqual(svc.syncnode.ports ?? [], [])
  assert.deepEqual(svc.syncnode.profiles, ["sync"])
})

test("go-zenon's services run under the devnet's own image names", { skip }, (t) => {
  const { svc } = services(t)
  for (const name of goZenonServices) {
    const want = name === "explorer" ? "zeno-devnet-explorer:latest" : "zeno-devnet-znnd:latest"
    assert.equal(svc[name]?.image, want, `${name} image`)
  }
  const built = goZenonServices.filter((name) => svc[name]?.build !== undefined)
  assert.deepEqual(built, ["pillar", "explorer"])
})

test("the executors allow 1536 processes", { skip }, (t) => {
  const { svc } = services(t)
  assert.equal(svc.executor?.pids_limit, 1536)
  assert.equal(svc["executor-b"]?.pids_limit, 1536)
  assert.equal(svc["executor-dev2"]?.pids_limit, 1536)
})

test("the executor and gateway images build with the devnet tag and go-zenon's git directory", { skip }, (t) => {
  const { src, svc } = services(t)
  const git = path.join(src, "zenon-network", "go-zenon", ".git")
  for (const name of ["executor", "gateway", "executor-b", "gateway-b", "executor-dev2", "gateway-dev2"]) {
    assert.deepEqual(svc[name]?.build?.args, { GO_BUILD_TAGS: "devnet" }, `${name} build args`)
    assert.equal(svc[name]?.build?.additional_contexts?.["go-zenon-git"], git, `${name} go-zenon-git context`)
  }
})

test("compose refuses to run without ZENO_DEVNET_SRC", { skip }, () => {
  const r = config({ EXECUTOR_KEY: "aa", EXECUTOR_B_KEY: "bb", EXECUTOR_DEV2_KEY: "cc" })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /run the devnet through scripts\/devnet\.sh/)
})
