#!/usr/bin/env bash
# Brings the zeno devnet up and down: go-zenon's devnet nodes, the executor and
# gateway containers, and the zeno-console dev server.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The source root holds each repository at its sources.txt path: .sources/,
# filled with the pinned commits, or with ZENO_DEVNET_LOCAL=1 the folder that
# holds zeno/zeno-devnet, so the devnet runs the checkouts beside this one.
if [ "${ZENO_DEVNET_LOCAL:-}" = 1 ]; then
  src="$(cd "$root/../.." && pwd)"
else
  src="$root/.sources"
fi
export ZENO_DEVNET_SRC="$src"
zeno="$src/zeno"
zenon="$src/zenon-network"
console="$zeno/zeno-console"
state="$root/.devnet"
# The console gets its own port on 127.0.0.1, the only origin the
# gateway allows. Its command names this checkout's Vite by absolute
# path, so console_pid never takes another checkout's console for
# its own.
console_port=36003
console_cmd=(node "$console/node_modules/vite/bin/vite.js" --host 127.0.0.1 --port "$console_port" --strictPort)

# bd2b1f4b42334f923064f466ed5590379498585b2dd4e42152db0e5ddbe2023e
# is the public seed of devnet account index 3, for the devnet
# only, never for any other network.
export EXECUTOR_KEY=bd2b1f4b42334f923064f466ed5590379498585b2dd4e42152db0e5ddbe2023e

# 94b472df6365ac1365b4989d7e37961b4a620eb352d57941140d70bcc10c1804
# is the public seed of devnet account index 10, for the devnet
# only, never for any other network.
export EXECUTOR_B_KEY=94b472df6365ac1365b4989d7e37961b4a620eb352d57941140d70bcc10c1804

# a4b3e8b6bbecf51a198a646623ef31f44e7a93ef9a7de44f5f1c7c654c240a5e
# is the public seed of devnet account index 11, for the devnet
# only, never for any other network.
export EXECUTOR_DEV2_KEY=a4b3e8b6bbecf51a198a646623ef31f44e7a93ef9a7de44f5f1c7c654c240a5e

compose() {
  docker compose -p zeno-devnet -f "$root/docker-compose.yml" "$@"
}

usage() {
  echo "usage: scripts/devnet.sh <up [--no-config]|config|status|down|wipe>" >&2
}

console_pid() {
  local pid
  [ -f "$state/console.pid" ] || return 1
  pid="$(cat "$state/console.pid")"
  [ -n "$pid" ] || return 1
  [ "$(ps -ww -p "$pid" -o command= 2>/dev/null)" = "${console_cmd[*]}" ] || return 1
  echo "$pid"
}

# Prints the PIDs listening on the console port, on any address.
port_listeners() {
  lsof -nP -iTCP:"$console_port" -sTCP:LISTEN -t 2>/dev/null || true
}

# Fails with a message when lsof, which port_listeners needs, is missing.
require_lsof() {
  command -v lsof >/dev/null 2>&1 || { echo "lsof is not installed; scripts/devnet.sh uses it to find the process listening on port $console_port" >&2; return 1; }
}

# Fails with a message when the Docker daemon does not answer.
require_docker() {
  docker version --format '{{.Server.Version}}' >/dev/null 2>&1 || { echo "Docker does not answer; install or start it, then rerun" >&2; return 1; }
}

# True when the console process this repo started is alive and listens
# on the console port.
console_listening() {
  local pid
  pid="$(console_pid)" || return 1
  port_listeners | grep -qx "$pid"
}

# Puts each repository sources.txt lists at its pinned commit under
# .sources/, fetching only the ones that are missing or at another
# commit. A pin must be a full commit id, and a checkout with local
# changes is refused, never reset.
fetch_sources() {
  local path url commit dir head
  while read -r path url commit; do
    case "$path" in "" | "#"*) continue ;; esac
    if ! [[ "$commit" =~ ^[0-9a-f]{40}$ ]]; then
      echo "sources.txt: $path pins $commit, not a 40-character commit id" >&2
      return 1
    fi
    dir="$src/$path"
    if [ -d "$dir/.git" ]; then
      if [ -n "$(git -C "$dir" status --porcelain)" ]; then
        echo "$dir has local changes; move them out or delete $dir, then rerun" >&2
        return 1
      fi
      if [ "$(git -C "$dir" rev-parse HEAD 2>/dev/null)" = "$commit" ]; then
        continue
      fi
    fi
    echo "fetching $path at ${commit:0:12}"
    mkdir -p "$dir" || return 1
    git -C "$dir" init -q || return 1
    git -C "$dir" fetch -q --depth 1 "$url" "$commit" || return 1
    git -C "$dir" -c advice.detachedHead=false checkout -q --force FETCH_HEAD || return 1
    git -C "$dir" clean -qfd || return 1
    head="$(git -C "$dir" rev-parse HEAD)"
    if [ "$head" != "$commit" ]; then
      echo "$path is at $head after the fetch, not at its pin $commit" >&2
      return 1
    fi
  done <"$root/sources.txt"
}

# Fetches the pinned sources, unless ZENO_DEVNET_LOCAL=1 selects the local checkouts.
sources() {
  [ "${ZENO_DEVNET_LOCAL:-}" = 1 ] || fetch_sources
}

# True when zeno-console has no install, or one older than its package files.
console_stale() {
  [ ! -f "$console/node_modules/vite/bin/vite.js" ] ||
    [ "$console/package.json" -nt "$console/node_modules/.package-lock.json" ] ||
    [ "$console/package-lock.json" -nt "$console/node_modules/.package-lock.json" ]
}

# True when the devnet has no install, or one older than its package
# files.
devnet_stale() {
  [ ! -f "$root/node_modules/.package-lock.json" ] ||
    [ "$root/package.json" -nt "$root/node_modules/.package-lock.json" ] ||
    [ "$root/package-lock.json" -nt "$root/node_modules/.package-lock.json" ]
}

# Replaces zeno-client and znn-typescript-sdk in <dir>/node_modules with
# the local builds: a copy of zeno-client-ts's package.json and dist/,
# and a link to the SDK checkout. The copied client resolves
# znn-typescript-sdk from <dir>/node_modules, so one SDK copy serves
# both. <dir>'s package.json and lock stay unchanged.
local_packages() {
  local dir="$1" nm="$1/node_modules" client="$zeno/zeno-client-ts" sdk="$zenon/znn-typescript-sdk"
  rm -rf "$nm/zeno-client" "$nm/znn-typescript-sdk" || return 1
  mkdir -p "$nm/zeno-client" || return 1
  cp "$client/package.json" "$nm/zeno-client/package.json" || return 1
  cp -R "$client/dist" "$nm/zeno-client/dist" || return 1
  ln -s "$sdk" "$nm/znn-typescript-sdk" || return 1
  if ! cmp -s "$client/package.json" "$nm/zeno-client/package.json" || ! diff -rq "$client/dist" "$nm/zeno-client/dist" >/dev/null; then
    echo "$dir: node_modules/zeno-client differs from the build in $client" >&2
    return 1
  fi
  if [ "$(readlink "$nm/znn-typescript-sdk")" != "$sdk" ]; then
    echo "$dir: node_modules/znn-typescript-sdk does not link to $sdk" >&2
    return 1
  fi
}

# Prints "<name>: pinned <commit>" from the devnet's lock.
pinned_line() {
  local sha
  sha="$(node -e '
const lock = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
const entry = lock.packages["node_modules/" + process.argv[2]] || {}
process.stdout.write((entry.resolved || "").split("#")[1] || "unknown")
' "$root/package-lock.json" "$1")"
  echo "$1: pinned ${sha:0:7}"
}

preflight() {
  require_lsof || return 1
  local p owner
  for p in "$zenon/go-zenon" "$zeno/zeno-executor" "$console" "$zeno/zeno-contract-sdk-rs"; do
    [ -d "$p" ] || { echo "missing checkout: $p" >&2; return 1; }
  done
  if [ "${ZENO_DEVNET_LOCAL:-}" = 1 ]; then
    for p in "$zeno/zeno-client-ts" "$zenon/znn-typescript-sdk"; do
      [ -f "$p/dist/index.js" ] || { echo "$(basename "$p") has no build; run: cd $p && npx tsc" >&2; return 1; }
    done
  fi
  if console_stale; then
    if [ "${ZENO_DEVNET_LOCAL:-}" = 1 ]; then
      echo "zeno-console has no install, or one older than its package.json or package-lock.json; run: cd $console && npm install" >&2
      return 1
    fi
    (cd "$console" && npm ci) || return 1
  fi
  owner="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' znnd-devnet-pillar 2>/dev/null || true)"
  if [ -n "$owner" ] && [ "$owner" != "zeno-devnet" ]; then
    echo "container znnd-devnet-pillar belongs to Compose project '$owner'; stop that devnet first" >&2
    return 1
  fi
}

# Prints the zeno-console commit and a checksum of its installed packages.
console_version() {
  echo "$(git -C "$console" rev-parse HEAD) $(cksum <"$console/node_modules/.package-lock.json")"
}

console_start() {
  local pid i other recorded current
  if pid="$(console_pid)"; then
    recorded="$(cat "$state/console.started" 2>/dev/null || true)"
    current="$(console_version)"
    if [ "$recorded" = "$current" ]; then
      echo "console already running"
      return 0
    fi
    echo "console (pid $pid) was started at zeno-console ${recorded:-an unrecorded commit and install}; now $current; restarting"
    console_stop
  fi
  other="$(port_listeners | head -n 1)"
  if [ -n "$other" ]; then
    echo "port $console_port is in use by pid $other ($(ps -p "$other" -o command= | cut -c1-100)); stop it first, the gateway allows only the console on $console_port" >&2
    return 1
  fi
  mkdir -p "$state"
  console_version >"$state/console.started"
  (cd "$console" && exec nohup "${console_cmd[@]}") >"$state/console.log" 2>&1 &
  pid=$!
  echo "$pid" >"$state/console.pid"
  for i in $(seq 1 60); do
    if ! kill -0 "$pid" 2>/dev/null; then
      tail -n 20 "$state/console.log" >&2
      echo "console exited; port $console_port may be in use" >&2
      return 1
    fi
    if console_listening && curl -sf -o /dev/null "http://127.0.0.1:$console_port/"; then
      echo "console running at http://127.0.0.1:$console_port (pid $pid, log $state/console.log)"
      return 0
    fi
    sleep 1
  done
  echo "console did not answer on http://127.0.0.1:$console_port within 60 s" >&2
  return 1
}

console_stop() {
  local pid i
  if pid="$(console_pid)"; then
    kill -TERM "$pid" 2>/dev/null || true
    for i in $(seq 1 10); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
  fi
  rm -f "$state/console.pid" "$state/console.started"
}

configure() {
  local body i
  (cd "$root" && npx tsx src/cli.ts configure)
  compose --profile replacement create executor-b gateway-b executor-dev2 gateway-dev2
  compose --profile replacement stop executor-b gateway-b executor-dev2 gateway-dev2
  compose up -d executor gateway
  for i in $(seq 1 150); do
    body="$(curl -s -H 'Content-Type: application/json' \
      -d '{"jsonrpc":"2.0","id":1,"method":"zeno_getHead","params":[1]}' http://127.0.0.1:35999 || true)"
    case "$body" in
      *'"status":"OK"'*) echo "gateway OK"; return 0 ;;
    esac
    sleep 2
  done
  echo "gateway not OK after 5 minutes; last body: $body" >&2
  return 1
}

status() {
  require_lsof || return 1
  require_docker || return 1
  local failed=0 ports=ok running svc id name ips ip
  running="$(compose ps --status running --services 2>/dev/null || true)"
  for svc in pillar pillar2 pillar3 rpc observer explorer executor gateway; do
    if printf '%s\n' "$running" | grep -qx "$svc"; then
      echo "ok container $svc"
    else
      echo "FAIL container $svc: not running"
      failed=1
    fi
  done
  # Every host IP a container of this project publishes on must be
  # loopback.
  for id in $(compose ps -q 2>/dev/null || true); do
    read -r name ips <<<"$(docker inspect -f '{{.Name}}{{range $p, $b := .NetworkSettings.Ports}}{{range $b}} {{.HostIp}}{{end}}{{end}}' "$id" 2>/dev/null || true)"
    for ip in $ips; do
      if [ "$ip" != 127.0.0.1 ]; then
        echo "FAIL ports: ${name#/} publishes on $ip"
        ports=fail
        failed=1
      fi
    done
  done
  [ "$ports" = ok ] && echo "ok ports"
  if console_listening && [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$console_port/" || true)" = 200 ]; then
    echo "ok console"
  else
    echo "FAIL console: the process started by this repo is not running, not listening on $console_port or not answering"
    failed=1
  fi
  (cd "$root" && npx tsx src/cli.ts status) || failed=1
  return "$failed"
}

wipe() {
  console_stop
  compose --profile sync --profile replacement down -v
  rm -rf "$state"
}

repo_line() {
  local branch
  branch="$(git -C "$2" branch --show-current)"
  echo "$1: ${branch:-pinned} $(git -C "$2" rev-parse --short HEAD)"
}

up() {
  local config=1
  case "${1:-}" in
    "") ;;
    --no-config) config=0 ;;
    *) usage; return 2 ;;
  esac
  preflight
  echo "sources: $src"
  repo_line go-zenon "$zenon/go-zenon"
  repo_line zeno-executor "$zeno/zeno-executor"
  repo_line zeno-console "$console"
  repo_line zeno-contract-sdk-rs "$zeno/zeno-contract-sdk-rs"
  if [ "${ZENO_DEVNET_LOCAL:-}" = 1 ]; then
    repo_line zeno-client-ts "$zeno/zeno-client-ts"
    repo_line znn-typescript-sdk "$zenon/znn-typescript-sdk"
    # Local mode never installs: it overlays the local builds on the
    # existing installs of the devnet and the console.
    [ -d "$root/node_modules/tsx" ] || { echo "zeno-devnet has no install; run: npm ci" >&2; return 1; }
    local_packages "$root" || return 1
    local_packages "$console" || return 1
  else
    pinned_line zeno-client
    pinned_line znn-typescript-sdk
    # A linked SDK is an install that local mode left behind.
    if devnet_stale || [ -L "$root/node_modules/znn-typescript-sdk" ]; then
      (cd "$root" && npm ci) || return 1
    fi
  fi
  compose --profile replacement build
  compose up -d pillar pillar2 pillar3 rpc observer explorer
  console_start
  if [ "$config" = 0 ]; then
    echo "configuration skipped; scripts/devnet.sh config registers the executor and starts it with its gateway"
    return 0
  fi
  configure
  status
}

# Docker comes first: without it, up would fetch and install for minutes
# and then fail.
case "${1:-}" in
  up | config) require_docker; sources ;;
esac

case "${1:-}" in
  up) shift; up "$@" ;;
  config) configure; status ;;
  status) status ;;
  down) console_stop; compose --profile sync --profile replacement down ;;
  wipe) wipe ;;
  *) usage; exit 2 ;;
esac
