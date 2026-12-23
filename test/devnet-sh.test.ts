import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "devnet.sh")
const hold = "setInterval(() => {}, 1e9)"
const pin = "0123456789abcdef0123456789abcdef01234567"

// Prefix of every bash script: sources the function part of devnet.sh,
// then points every path it uses at scratch dirs, so no function
// reaches the real checkouts. console_cmd is evaluated again from the
// script's own line with $console under $TMP. Each dummy console is
// killed at exit only while it still runs the command line this test
// launched.
const prelude = `
source "$FUNCS"
set +e
root="$TMP/root"; src="$TMP/src"
zeno="$TMP/zeno"; zenon="$TMP/zenon"; console="$zeno/zeno-console"; state="$TMP/state"
eval "$(grep '^console_cmd=' "$FUNCS")"
own="node $console/node_modules/vite/bin/vite.js --host 127.0.0.1 --port 36003 --strictPort"
mkdir -p "$state"
pids=""
stop_if() { [ "$(ps -ww -p "$1" -o command= 2>/dev/null)" = "$2" ] && kill -TERM "$1" 2>/dev/null; return 0; }
trap 'for p in $pids; do stop_if "$p" "$own"; done' EXIT
dummy() {
  (cd "$console" && exec node "$console/node_modules/vite/bin/vite.js" --host 127.0.0.1 --port 36003 --strictPort) &
  d=$!
  pids="$pids $d"
  sleep 1
  echo "$d" >"$state/console.pid"
}
gone() { kill -0 "$1" 2>/dev/null && echo alive || echo gone; }
`

function scratch(t: TestContext): { tmp: string; funcs: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devnet-sh-"))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const src = fs.readFileSync(script, "utf8")
  const cut = src.search(/^case "\$\{1:-\}" in/m)
  assert.ok(cut > 0, "devnet.sh has no command dispatch to cut at")
  const funcs = path.join(tmp, "functions.sh")
  fs.writeFileSync(funcs, src.slice(0, cut))
  return { tmp, funcs }
}

// A zeno-console checkout and install, with vite.js running body.
function makeConsole(tmp: string, viteBody: string): void {
  const c = path.join(tmp, "zeno", "zeno-console")
  fs.mkdirSync(path.join(c, "node_modules", "vite", "bin"), { recursive: true })
  fs.writeFileSync(path.join(c, "node_modules", "vite", "bin", "vite.js"), viteBody + "\n")
  fs.writeFileSync(path.join(c, "node_modules", ".package-lock.json"), "{}\n")
  fs.writeFileSync(path.join(c, "package.json"), "{}\n")
  fs.writeFileSync(path.join(c, "package-lock.json"), "{}\n")
}

// The checkouts preflight requires, with builds of zeno-client-ts and
// the SDK unless builds is false.
function makeCheckouts(tmp: string, builds = true): void {
  for (const d of ["zenon/go-zenon", "zeno/zeno-executor", "zeno/zeno-contract-sdk-rs"]) {
    fs.mkdirSync(path.join(tmp, d), { recursive: true })
  }
  if (builds) {
    makeClient(tmp)
    makeSdk(tmp)
  }
}

// A zeno-client-ts checkout with a package.json and a built dist/.
function makeClient(tmp: string): void {
  const c = path.join(tmp, "zeno", "zeno-client-ts")
  fs.mkdirSync(path.join(c, "dist", "gateway"), { recursive: true })
  fs.writeFileSync(path.join(c, "package.json"), '{"name":"zeno-client","version":"0.0.0-local"}\n')
  fs.writeFileSync(path.join(c, "dist", "index.js"), "export const client = 1\n")
  fs.writeFileSync(path.join(c, "dist", "gateway", "client.d.ts"), "export {}\n")
}

// A znn-typescript-sdk checkout with a built dist/.
function makeSdk(tmp: string): void {
  const s = path.join(tmp, "zenon", "znn-typescript-sdk")
  fs.mkdirSync(path.join(s, "dist"), { recursive: true })
  fs.writeFileSync(path.join(s, "dist", "index.js"), "export const sdk = 1\n")
}

// The devnet root with package.json and a lock that pins both packages.
function makeRoot(tmp: string): string {
  const r = path.join(tmp, "root")
  fs.mkdirSync(r, { recursive: true })
  fs.writeFileSync(path.join(r, "package.json"), "{}\n")
  const lock = {
    packages: {
      "node_modules/zeno-client": { resolved: "git+ssh://git@github.com/Zeno-L2/zeno-client-ts.git#abcdef0123456789abcdef0123456789abcdef01" },
      "node_modules/znn-typescript-sdk": { resolved: "git+ssh://git@github.com/digitalSloth/znn-typescript-sdk.git#1234567890abcdef1234567890abcdef12345678" },
    },
  }
  fs.writeFileSync(path.join(r, "package-lock.json"), JSON.stringify(lock) + "\n")
  return r
}

function makeGitConsole(tmp: string, viteBody: string): void {
  makeConsole(tmp, viteBody)
  const c = path.join(tmp, "zeno", "zeno-console")
  execFileSync("git", ["init", "-q"], { cwd: c })
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "--allow-empty", "-qm", "init"], { cwd: c })
}

type Stub = "docker" | "npx" | "curl" | "git" | "lsof"

// $TMP/bin with stub docker, npx, curl, git and lsof scripts. Each
// records "<name> <args>" in $TMP/calls.log, then runs its body, if
// any.
function makeBin(tmp: string, bodies: Partial<Record<Stub, string>> = {}): void {
  const bin = path.join(tmp, "bin")
  fs.mkdirSync(bin, { recursive: true })
  for (const name of ["docker", "npx", "curl", "git", "lsof"] as const) {
    const f = path.join(bin, name)
    fs.writeFileSync(f, `#!/bin/bash\nprintf '%s\\n' "${name} $*" >>"$TMP/calls.log"\n${bodies[name] ?? ""}\nexit 0\n`)
    fs.chmodSync(f, 0o755)
  }
}

// Runs prelude + body in bash. ZENO_DEVNET_LOCAL is removed from the
// inherited environment, so only a test that sets it runs in local
// mode.
function run(tmp: string, funcs: string, body: string, env: Record<string, string> = {}): string {
  const inherited: NodeJS.ProcessEnv = { ...process.env }
  delete inherited.ZENO_DEVNET_LOCAL
  const r = spawnSync("bash", ["-c", prelude + body], {
    env: { ...inherited, TMP: tmp, FUNCS: funcs, ...env },
    encoding: "utf8",
    timeout: 60_000,
  })
  assert.equal(r.status, 0, `bash failed: ${r.stderr}`)
  return r.stdout
}

// A git repository with one commit per content, oldest first.
function upstream(tmp: string, ...contents: string[]): { dir: string; commits: string[] } {
  const dir = path.join(tmp, "upstream")
  fs.mkdirSync(dir)
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim()
  git("init", "-q")
  const commits = contents.map((c) => {
    fs.writeFileSync(path.join(dir, "file.txt"), c + "\n")
    git("add", "file.txt")
    git("-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", c)
    return git("rev-parse", "HEAD")
  })
  return { dir, commits }
}

function writeSources(tmp: string, line: string): void {
  fs.mkdirSync(path.join(tmp, "root"), { recursive: true })
  fs.writeFileSync(path.join(tmp, "root", "sources.txt"), `# path url commit\n\n${line}\n`)
}

function parse(out: string): Record<string, string> {
  const m: Record<string, string> = {}
  for (const line of out.split("\n")) {
    const i = line.indexOf("=")
    if (i > 0) m[line.slice(0, i)] = line.slice(i + 1)
  }
  return m
}

test("console_pid rejects a process whose command line is not the console's", (t) => {
  const { tmp, funcs } = scratch(t)
  makeConsole(tmp, hold)
  const m = parse(run(tmp, funcs, `
bash -c 'exec -a vite sleep 300' &
sp=$!
sleep 1
echo "$sp" >"$state/console.pid"
console_pid >/dev/null; echo "other=$?"
kill -TERM "$sp"
dummy
out="$(console_pid)"; echo "own=$?"
echo "ownpid=$([ "$out" = "$d" ] && echo same || echo differs)"
`))
  assert.equal(m.other, "1")
  assert.equal(m.own, "0")
  assert.equal(m.ownpid, "same")
})

test("console_pid rejects another checkout's console", (t) => {
  const { tmp, funcs } = scratch(t)
  makeConsole(tmp, hold)
  const other = path.join(tmp, "other", "zeno-console", "node_modules", "vite", "bin")
  fs.mkdirSync(other, { recursive: true })
  fs.writeFileSync(path.join(other, "vite.js"), hold + "\n")
  const m = parse(run(tmp, funcs, `
node "$TMP/other/zeno-console/node_modules/vite/bin/vite.js" --host 127.0.0.1 --port 36003 --strictPort &
op=$!
sleep 1
echo "$op" >"$state/console.pid"
console_pid >/dev/null; echo "other=$?"
kill -TERM "$op"
dummy
console_pid >/dev/null; echo "own=$?"
`))
  assert.equal(m.other, "1")
  assert.equal(m.own, "0")
})

test("preflight rejects a local console install older than package.json or package-lock.json", (t) => {
  const { tmp, funcs } = scratch(t)
  makeCheckouts(tmp)
  makeConsole(tmp, hold)
  const out = run(tmp, funcs, `
docker() { return 1; }
touch -t 202601010000 "$console/node_modules/.package-lock.json"
msg="$(preflight 2>&1)"; echo "stale=$?"; echo "stalemsg=$msg"
touch "$console/node_modules/.package-lock.json"
msg="$(preflight 2>&1)"; echo "fresh=$?"; echo "freshmsg=$msg"
`, { ZENO_DEVNET_LOCAL: "1" })
  const m = parse(out)
  assert.equal(m.stale, "1")
  assert.match(m.stalemsg ?? "", /zeno-console has no install, or one older than its package.json or package-lock.json/)
  assert.equal(m.fresh, "0")
  assert.equal(m.freshmsg, "")
})

test("preflight installs a stale pinned console with npm ci", (t) => {
  const { tmp, funcs } = scratch(t)
  makeCheckouts(tmp)
  makeConsole(tmp, hold)
  const m = parse(run(tmp, funcs, `
docker() { return 1; }
npm() { echo "npm=$* in $(basename "$PWD")"; touch "$console/node_modules/.package-lock.json"; }
touch -t 202601010000 "$console/node_modules/.package-lock.json"
preflight; echo "status=$?"
`))
  assert.equal(m.npm, "ci in zeno-console")
  assert.equal(m.status, "0")
})

// Stubs for the parts of up that the install tests do not exercise.
const upStubs = `
preflight() { :; }
repo_line() { echo "repo_$1=$2"; }
compose() { :; }
console_start() { :; }
npm() { echo "npm=$* in $(basename "$PWD")"; mkdir -p "$root/node_modules"; touch "$root/node_modules/.package-lock.json"; }
`

test("up in pinned mode installs a missing devnet install with npm ci", (t) => {
  const { tmp, funcs } = scratch(t)
  makeRoot(tmp)
  const m = parse(run(tmp, funcs, upStubs + `
up --no-config; echo "first=$?"
echo "again=$(up --no-config | grep -c '^npm=')"
`))
  assert.equal(m.npm, "ci in root")
  assert.equal(m.first, "0")
  assert.equal(m.again, "0")
})

test("up in pinned mode reinstalls a stale devnet install", (t) => {
  const { tmp, funcs } = scratch(t)
  makeRoot(tmp)
  const m = parse(run(tmp, funcs, upStubs + `
mkdir -p "$root/node_modules"
touch -t 202601010000 "$root/node_modules/.package-lock.json"
up --no-config; echo "rc=$?"
`))
  assert.equal(m.npm, "ci in root")
  assert.equal(m.rc, "0")
})

test("up in pinned mode reinstalls an install whose SDK is a link", (t) => {
  const { tmp, funcs } = scratch(t)
  makeRoot(tmp)
  makeSdk(tmp)
  const m = parse(run(tmp, funcs, upStubs + `
mkdir -p "$root/node_modules"
touch "$root/node_modules/.package-lock.json"
ln -s "$zenon/znn-typescript-sdk" "$root/node_modules/znn-typescript-sdk"
up --no-config; echo "rc=$?"
`))
  assert.equal(m.npm, "ci in root")
  assert.equal(m.rc, "0")
})

test("up prints the pinned package commits", (t) => {
  const { tmp, funcs } = scratch(t)
  makeRoot(tmp)
  const out = run(tmp, funcs, upStubs + `
mkdir -p "$root/node_modules"
touch "$root/node_modules/.package-lock.json"
up --no-config
`)
  const lines = out.split("\n")
  assert.ok(lines.includes("zeno-client: pinned abcdef0"), out)
  assert.ok(lines.includes("znn-typescript-sdk: pinned 1234567"), out)
  assert.ok(!lines.some((l) => l.startsWith("npm=")), out)
})

test("up in local mode refuses a missing devnet install", (t) => {
  const { tmp, funcs } = scratch(t)
  makeRoot(tmp)
  makeCheckouts(tmp)
  makeConsole(tmp, hold)
  const m = parse(run(tmp, funcs, upStubs + `
msg="$(up --no-config 2>&1)"; echo "rc=$?"
echo "msg=$(echo "$msg" | tail -n 1)"
echo "npm=$(echo "$msg" | grep -c '^npm=')"
echo "overlay=$([ -e "$console/node_modules/zeno-client" ] && echo present || echo absent)"
`, { ZENO_DEVNET_LOCAL: "1" }))
  assert.equal(m.rc, "1")
  assert.equal(m.msg, "zeno-devnet has no install; run: npm ci")
  assert.equal(m.npm, "0")
  assert.equal(m.overlay, "absent")
})

test("up in local mode overlays the local packages", (t) => {
  const { tmp, funcs } = scratch(t)
  makeRoot(tmp)
  makeCheckouts(tmp)
  makeConsole(tmp, hold)
  const out = run(tmp, funcs, upStubs + `
mkdir -p "$root/node_modules/tsx" "$root/node_modules/zeno-client/dist" "$root/node_modules/znn-typescript-sdk"
echo old >"$root/node_modules/zeno-client/dist/old.js"
mkdir -p "$TMP/elsewhere"; echo kept >"$TMP/elsewhere/file"
ln -s "$TMP/elsewhere" "$console/node_modules/znn-typescript-sdk"
up --no-config; echo "rc=$?"
for d in root console; do
  [ "$d" = root ] && nm="$root/node_modules" || nm="$console/node_modules"
  i="$nm/zeno-client/dist/index.js"
  echo "$d.copy=$([ -f "$i" ] && [ ! -L "$i" ] && [ ! -L "$nm/zeno-client" ] && cmp -s "$i" "$zeno/zeno-client-ts/dist/index.js" && echo yes || echo no)"
  echo "$d.pkg=$(cmp -s "$nm/zeno-client/package.json" "$zeno/zeno-client-ts/package.json" && echo same || echo differs)"
  echo "$d.old=$([ -e "$nm/zeno-client/dist/old.js" ] && echo present || echo absent)"
  echo "$d.sdk=$([ -L "$nm/znn-typescript-sdk" ] && readlink "$nm/znn-typescript-sdk")"
done
echo "target=$(cat "$TMP/elsewhere/file")"
echo "sdkpath=$zenon/znn-typescript-sdk"
`, { ZENO_DEVNET_LOCAL: "1" })
  const m = parse(out)
  assert.equal(m.rc, "0", out)
  for (const d of ["root", "console"]) {
    assert.equal(m[`${d}.copy`], "yes")
    assert.equal(m[`${d}.pkg`], "same")
    assert.equal(m[`${d}.old`], "absent")
    assert.equal(m[`${d}.sdk`], m.sdkpath)
  }
  assert.equal(m.target, "kept")
  assert.equal(m.npm, undefined)
  assert.equal(m["repo_zeno-client-ts"], path.join(tmp, "zeno", "zeno-client-ts"))
  assert.equal(m["repo_znn-typescript-sdk"], path.join(tmp, "zenon", "znn-typescript-sdk"))
})

test("local_packages fails when the copy differs from the build", (t) => {
  const { tmp, funcs } = scratch(t)
  makeRoot(tmp)
  makeCheckouts(tmp)
  const m = parse(run(tmp, funcs, `
mkdir -p "$root/node_modules"
cp() { command cp "$@"; case "$*" in */dist) echo extra >"$root/node_modules/zeno-client/dist/extra.js" ;; esac; }
msg="$(local_packages "$root" 2>&1)"; echo "rc=$?"; echo "msg=$msg"
`, { ZENO_DEVNET_LOCAL: "1" }))
  assert.equal(m.rc, "1")
  assert.match(m.msg ?? "", new RegExp(`^${path.join(tmp, "root")}: `))
  assert.match(m.msg ?? "", /zeno-client/)
})

test("preflight in local mode requires builds of zeno-client-ts and the SDK", (t) => {
  const { tmp, funcs } = scratch(t)
  makeCheckouts(tmp, false)
  makeConsole(tmp, hold)
  const m = parse(run(tmp, funcs, `
docker() { return 1; }
msg="$(preflight 2>&1)"; echo "none=$?"; echo "nonemsg=$msg"
mkdir -p "$zeno/zeno-client-ts/dist"; touch "$zeno/zeno-client-ts/dist/index.js"
msg="$(preflight 2>&1)"; echo "client=$?"; echo "clientmsg=$msg"
mkdir -p "$zenon/znn-typescript-sdk/dist"; touch "$zenon/znn-typescript-sdk/dist/index.js"
msg="$(preflight 2>&1)"; echo "both=$?"; echo "bothmsg=$msg"
`, { ZENO_DEVNET_LOCAL: "1" }))
  assert.equal(m.none, "1")
  assert.equal(m.nonemsg, `zeno-client-ts has no build; run: cd ${path.join(tmp, "zeno", "zeno-client-ts")} && npx tsc`)
  assert.equal(m.client, "1")
  assert.equal(m.clientmsg, `znn-typescript-sdk has no build; run: cd ${path.join(tmp, "zenon", "znn-typescript-sdk")} && npx tsc`)
  assert.equal(m.both, "0")
  assert.equal(m.bothmsg, "")
})

test("fetch_sources fetches each pinned commit once", (t) => {
  const { tmp, funcs } = scratch(t)
  const { dir, commits } = upstream(tmp, "pinned")
  const commit = commits[0] ?? ""
  writeSources(tmp, `zeno/demo file://${dir} ${commit}`)
  const m = parse(run(tmp, funcs, `
echo "first=$(fetch_sources | tr '\\n' ' ')"
echo "head=$(git -C "$src/zeno/demo" rev-parse HEAD)"
echo "second=$(fetch_sources | tr '\\n' ' ')"
`))
  assert.equal(m.first, `fetching zeno/demo at ${commit.slice(0, 12)} `)
  assert.equal(m.head, commit)
  assert.equal(m.second, "")
})

test("fetch_sources moves a clean checkout to a new pin", (t) => {
  const { tmp, funcs } = scratch(t)
  const { dir, commits } = upstream(tmp, "old", "new")
  const [oldPin = "", newPin = ""] = commits
  writeSources(tmp, `zeno/demo file://${dir} ${oldPin}`)
  const m = parse(run(tmp, funcs, `
fetch_sources >/dev/null
printf '# path url commit\\nzeno/demo file://${dir} ${newPin}\\n' >"$root/sources.txt"
fetch_sources >/dev/null; echo "rc=$?"
echo "head=$(git -C "$src/zeno/demo" rev-parse HEAD)"
echo "file=$(cat "$src/zeno/demo/file.txt")"
`))
  assert.equal(m.rc, "0")
  assert.equal(m.head, newPin)
  assert.equal(m.file, "new")
})

test("fetch_sources refuses a changed checkout and leaves it unchanged", (t) => {
  const { tmp, funcs } = scratch(t)
  const { dir, commits } = upstream(tmp, "pinned")
  writeSources(tmp, `zeno/demo file://${dir} ${commits[0]}`)
  const m = parse(run(tmp, funcs, `
fetch_sources >/dev/null
echo changed >"$src/zeno/demo/file.txt"
msg="$(fetch_sources 2>&1)"; echo "rc=$?"; echo "msg=$msg"
echo "file=$(cat "$src/zeno/demo/file.txt")"
`))
  const d = path.join(tmp, "src", "zeno", "demo")
  assert.equal(m.rc, "1")
  assert.equal(m.msg, `${d} has local changes; move them out or delete ${d}, then rerun`)
  assert.equal(m.file, "changed")
})

test("fetch_sources refuses a pin that is not a commit id", (t) => {
  const { tmp, funcs } = scratch(t)
  makeBin(tmp)
  for (const bad of ["main", "0123456", pin.toUpperCase()]) {
    writeSources(tmp, `zeno/demo https://example.invalid/demo.git ${bad}`)
    const m = parse(run(tmp, funcs, `
PATH="$TMP/bin:$PATH"
msg="$(fetch_sources 2>&1)"; echo "rc=$?"; echo "msg=$msg"
echo "dir=$([ -e "$src/zeno/demo" ] && echo present || echo absent)"
`))
    assert.equal(m.rc, "1", bad)
    assert.equal(m.msg, `sources.txt: zeno/demo pins ${bad}, not a 40-character commit id`)
    assert.equal(m.dir, "absent")
  }
  assert.ok(!fs.existsSync(path.join(tmp, "calls.log")), "git was called")
})

test("fetch_sources fails when the fetched checkout is not at the pin", (t) => {
  const { tmp, funcs } = scratch(t)
  makeBin(tmp, { git: `case "$*" in *"rev-parse HEAD") echo ${"f".repeat(40)} ;; esac` })
  writeSources(tmp, `zeno/demo https://example.invalid/demo.git ${pin}`)
  const m = parse(run(tmp, funcs, `
PATH="$TMP/bin:$PATH"
msg="$(fetch_sources 2>&1)"; echo "rc=$?"
echo "msg=$(echo "$msg" | grep -v '^fetching')"
`))
  assert.equal(m.rc, "1")
  assert.equal(m.msg, `zeno/demo is at ${"f".repeat(40)} after the fetch, not at its pin ${pin}`)
})

test("fetch_sources stops at a failed fetch under errexit", (t) => {
  const { tmp, funcs } = scratch(t)
  makeBin(tmp, { git: `case "$*" in *" fetch "*) exit 1 ;; esac` })
  writeSources(tmp, `zeno/demo https://example.invalid/demo.git ${pin}`)
  const m = parse(run(tmp, funcs, `
PATH="$TMP/bin:$PATH"
( set -e; fetch_sources >/dev/null 2>&1 ); echo "rc=$?"
echo "fetch=$(grep -c ' fetch ' "$TMP/calls.log")"
echo "checkout=$(grep -c ' checkout ' "$TMP/calls.log")"
`))
  assert.notEqual(m.rc, "0")
  assert.equal(m.fetch, "1")
  assert.equal(m.checkout, "0")
})

test("preflight and status fail with a message when lsof is missing", (t) => {
  const { tmp, funcs } = scratch(t)
  makeCheckouts(tmp)
  makeConsole(tmp, hold)
  fs.mkdirSync(path.join(tmp, "empty-bin"))
  const m = parse(run(tmp, funcs, `
docker() { return 1; }
msg="$(PATH="$TMP/empty-bin"; preflight 2>&1)"; echo "pre=$?"; echo "premsg=$msg"
msg="$(PATH="$TMP/empty-bin"; status 2>&1)"; echo "status=$?"; echo "statusmsg=$msg"
`))
  const line = "lsof is not installed; scripts/devnet.sh uses it to find the process listening on port 36003"
  assert.equal(m.pre, "1")
  assert.match(m.premsg ?? "", /lsof is not installed/)
  assert.equal(m.status, "1")
  assert.equal(m.statusmsg, line)
})

test("console_start keeps a console recorded at the current version", (t) => {
  const { tmp, funcs } = scratch(t)
  makeGitConsole(tmp, hold)
  const m = parse(run(tmp, funcs, `
port_listeners() { echo "$$"; }
dummy
console_version >"$state/console.started"
out="$(console_start 2>&1)"; echo "rc=$?"; echo "out=$out"
echo "dummy=$(gone "$d")"
`))
  assert.equal(m.rc, "0")
  assert.equal(m.out, "console already running")
  assert.equal(m.dummy, "alive")
})

test("console_start restarts a console recorded at another version", (t) => {
  const { tmp, funcs } = scratch(t)
  makeGitConsole(tmp, hold)
  const m = parse(run(tmp, funcs, `
port_listeners() { echo "$$"; }
zeros="0000000000000000000000000000000000000000 $(cksum <"$console/node_modules/.package-lock.json")"
dummy
echo "$zeros" >"$state/console.started"
now="$(console_version)"
out="$(console_start 2>&1)"; echo "rc=$?"
echo "restart=$(echo "$out" | grep -c "console (pid $d) was started at zeno-console $zeros; now $now; restarting")"
echo "port=$(echo "$out" | grep -c "port 36003 is in use by pid $$")"
echo "dummy=$(gone "$d")"
echo "files=$([ -e "$state/console.pid" ] || [ -e "$state/console.started" ] && echo present || echo absent)"
`))
  assert.equal(m.rc, "1")
  assert.equal(m.restart, "1")
  assert.equal(m.port, "1")
  assert.equal(m.dummy, "gone")
  assert.equal(m.files, "absent")
})

test("console_start restarts a console whose installed packages changed", (t) => {
  const { tmp, funcs } = scratch(t)
  makeGitConsole(tmp, hold)
  const m = parse(run(tmp, funcs, `
port_listeners() { echo "$$"; }
dummy
console_version >"$state/console.started"
echo '{"changed":1}' >"$console/node_modules/.package-lock.json"
out="$(console_start 2>&1)"; echo "rc=$?"
echo "restart=$(echo "$out" | grep -c restarting)"
echo "dummy=$(gone "$d")"
`))
  assert.equal(m.rc, "1")
  assert.equal(m.restart, "1")
  assert.equal(m.dummy, "gone")
})

test("console_start restarts a console with no recorded version", (t) => {
  const { tmp, funcs } = scratch(t)
  makeGitConsole(tmp, hold)
  const m = parse(run(tmp, funcs, `
port_listeners() { echo "$$"; }
dummy
rm -f "$state/console.started"
out="$(console_start 2>&1)"; echo "rc=$?"
echo "text=$(echo "$out" | grep -c "an unrecorded commit and install")"
echo "dummy=$(gone "$d")"
`))
  assert.equal(m.rc, "1")
  assert.equal(m.text, "1")
  assert.equal(m.dummy, "gone")
})

test("console_start records the version and reports a console that exits", (t) => {
  const { tmp, funcs } = scratch(t)
  makeGitConsole(tmp, "process.exit(0)")
  const m = parse(run(tmp, funcs, `
port_listeners() { :; }
out="$(console_start 2>&1)"; echo "rc=$?"
echo "exited=$(echo "$out" | grep -c "console exited")"
echo "recorded=$([ "$(cat "$state/console.started")" = "$(console_version)" ] && echo yes || echo no)"
`))
  assert.equal(m.rc, "1")
  assert.equal(m.exited, "1")
  assert.equal(m.recorded, "yes")
})

// A docker stub for status: the running services come from
// $TMP/running, the containers are c1 and c2, and c2's inspect line
// comes from $TMP/c2.
const statusDocker = `case "$*" in
  *"ps --status running --services"*) cat "$TMP/running" 2>/dev/null ;;
  *" ps -q") printf '%s\\n' c1 c2 ;;
  "inspect "*" c1") echo "/znnd-devnet-rpc 127.0.0.1 127.0.0.1" ;;
  "inspect "*" c2") cat "$TMP/c2" ;;
esac`
const allServices = "pillar pillar2 pillar3 rpc observer explorer executor gateway"

// Stubs that report a running dummy console as listening and OK.
function statusBin(tmp: string): void {
  makeBin(tmp, { docker: statusDocker, lsof: `cat "$TMP/state/console.pid"`, curl: "echo 200" })
  makeConsole(tmp, hold)
  fs.mkdirSync(path.join(tmp, "root"), { recursive: true })
}

test("status reports a port off loopback", (t) => {
  const { tmp, funcs } = scratch(t)
  statusBin(tmp)
  const m = parse(run(tmp, funcs, `
PATH="$TMP/bin:$PATH"
dummy
printf '%s\\n' ${allServices} >"$TMP/running"
echo "/zeno-devnet-gateway-1 127.0.0.1" >"$TMP/c2"
out="$(status)"; echo "loop=$?"; echo "loopok=$(echo "$out" | grep -cx 'ok ports')"
echo "/zeno-devnet-gateway-1 0.0.0.0 ::" >"$TMP/c2"
out="$(status)"; echo "off=$?"; echo "fails=$(echo "$out" | grep '^FAIL' | tr '\\n' '|')"
echo "offok=$(echo "$out" | grep -c '^ok ports')"
`))
  assert.equal(m.loop, "0")
  assert.equal(m.loopok, "1")
  assert.equal(m.off, "1")
  assert.equal(m.fails, "FAIL ports: zeno-devnet-gateway-1 publishes on 0.0.0.0|FAIL ports: zeno-devnet-gateway-1 publishes on ::|")
  assert.equal(m.offok, "0")
})

test("status reports a container that is not running", (t) => {
  const { tmp, funcs } = scratch(t)
  statusBin(tmp)
  const m = parse(run(tmp, funcs, `
PATH="$TMP/bin:$PATH"
dummy
printf '%s\\n' ${allServices.replace(" gateway", "")} >"$TMP/running"
echo "/zeno-devnet-gateway-1 127.0.0.1" >"$TMP/c2"
out="$(status)"; echo "rc=$?"; echo "fails=$(echo "$out" | grep '^FAIL' | tr '\\n' '|')"
`))
  assert.equal(m.rc, "1")
  assert.equal(m.fails, "FAIL container gateway: not running|")
})

test("wipe removes only project zeno-devnet and the state directory", (t) => {
  const { tmp, funcs } = scratch(t)
  makeBin(tmp)
  const m = parse(run(tmp, funcs, `
PATH="$TMP/bin:$PATH"
echo x >"$state/console.log"
mkdir -p "$TMP/sibling"; echo kept >"$TMP/sibling/file"
wipe; echo "rc=$?"
echo "docker=$(grep '^docker ' "$TMP/calls.log")"
echo "state=$([ -e "$state" ] && echo present || echo absent)"
echo "sibling=$(cat "$TMP/sibling/file")"
`))
  assert.equal(m.rc, "0")
  assert.equal(m.docker, `docker compose -p zeno-devnet -f ${path.join(tmp, "root", "docker-compose.yml")} --profile sync --profile replacement down -v`)
  assert.equal(m.state, "absent")
  assert.equal(m.sibling, "kept")
})

test("configure fails when the gateway never reports OK", (t) => {
  const { tmp, funcs } = scratch(t)
  makeBin(tmp, { curl: "echo '{}'" })
  fs.mkdirSync(path.join(tmp, "root"))
  const m = parse(run(tmp, funcs, `
PATH="$TMP/bin:$PATH"
sleep() { :; }
msg="$(configure 2>&1)"; echo "rc=$?"; echo "msg=$(echo "$msg" | tail -n 1)"
echo "npx=$(grep '^npx ' "$TMP/calls.log")"
echo "curls=$(grep -c '^curl ' "$TMP/calls.log")"
`))
  assert.equal(m.rc, "1")
  assert.equal(m.msg, "gateway not OK after 5 minutes; last body: {}")
  assert.equal(m.npx, "npx tsx src/cli.ts configure")
  assert.equal(m.curls, "150")
})

test("up and config fetch and install nothing when Docker does not answer", (t) => {
  const { tmp, funcs } = scratch(t)
  makeBin(tmp, { docker: "exit 1" })
  fs.mkdirSync(path.join(tmp, "root", "scripts"), { recursive: true })
  fs.copyFileSync(script, path.join(tmp, "root", "scripts", "devnet.sh"))
  writeSources(tmp, `zeno/demo https://example.invalid/demo.git ${pin}`)
  for (const command of ["up", "up --no-config", "config"]) {
    const m = parse(run(tmp, funcs, `
PATH="$TMP/bin:$PATH"
rm -f "$TMP/calls.log"
msg="$(bash "$TMP/root/scripts/devnet.sh" ${command} 2>&1)"; echo "rc=$?"; echo "msg=$msg"
echo "calls=$(cut -d ' ' -f 1,2 "$TMP/calls.log" | tr '\n' '|')"
`))
    assert.equal(m.rc, "1", command)
    assert.equal(m.msg, "Docker does not answer; install or start it, then rerun", command)
    assert.equal(m.calls, "docker version|", command)
  }
})

test("status says that Docker does not answer, not that each container is down", (t) => {
  const { tmp, funcs } = scratch(t)
  statusBin(tmp)
  makeBin(tmp, { docker: "exit 1", lsof: "exit 0" })
  const m = parse(run(tmp, funcs, `
PATH="$TMP/bin:$PATH"
msg="$(status 2>&1)"; echo "rc=$?"; echo "msg=$msg"
`))
  assert.equal(m.rc, "1")
  assert.equal(m.msg, "Docker does not answer; install or start it, then rerun")
})

test("status and down fetch nothing", (t) => {
  const { tmp, funcs } = scratch(t)
  makeBin(tmp, { docker: statusDocker })
  fs.mkdirSync(path.join(tmp, "root", "scripts"), { recursive: true })
  fs.copyFileSync(script, path.join(tmp, "root", "scripts", "devnet.sh"))
  writeSources(tmp, `zeno/demo https://example.invalid/demo.git ${pin}`)
  const m = parse(run(tmp, funcs, `
PATH="$TMP/bin:$PATH"
bash "$TMP/root/scripts/devnet.sh" status >/dev/null 2>&1
bash "$TMP/root/scripts/devnet.sh" down >/dev/null 2>&1; echo "down=$?"
echo "fetch=$(grep -c '^git .* fetch ' "$TMP/calls.log")"
echo "status=$(grep -c 'ps --status running --services' "$TMP/calls.log")"
echo "compose_down=$(grep -c ' down$' "$TMP/calls.log")"
`))
  assert.equal(m.fetch, "0")
  assert.equal(m.status, "1")
  assert.equal(m.compose_down, "1")
  assert.equal(m.down, "0")
})
