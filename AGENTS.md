# AGENTS.md

One-command local devnet for Zeno: go-zenon's devnet nodes, the executor and gateway containers, and the zeno-console dev server. See README.md for setup and the constants.

## Commands

- `scripts/devnet.sh up [--no-config]`, `config`, `status`, `down`, `wipe`.
- `npm run typecheck`: type-check `src/`, `flows/` and `test/`.
- `npm test`: the unit tests in `test/` (Node's test runner through tsx).
- `npm run flow:<deploy-quota|upgrade|deposit|token-deposit|call-refund|withdrawal|burn|force-inclusion|worker-crash|crash-recovery|executor-replacement|runtime-config|pause|fees|round-robin|attack-inputs|attack-runtime|attack-submit|attack-relay|custody|attack-pause>`: one end-to-end flow against the running devnet (6 to 30 minutes each, fees, custody and attack-submit up to 70, round-robin up to 60 plus executor-dev2's catch-up). `npm run flows` runs all twenty-one in order and stops at the first failure.
- `npx tsx src/cli.ts <configure|status>`: the configuration and the status checks that `devnet.sh` calls.

## Layout

- `docker-compose.yml`: project `zeno-devnet`; includes go-zenon's compose file with `docker/go-zenon.override.yml`, which renames go-zenon's images and pins its ports to `127.0.0.1`, and adds `executor` and `gateway`, and `executor-b`, `gateway-b`, `executor-dev2` and `gateway-dev2` under the `replacement` profile.
- `config/executor.json`, `config/executor-b.json`, `config/executor-dev2.json`, `config/gateway.json`: mounted into the containers; gateway-b and gateway-dev2 mount `config/gateway.json`.
- `scripts/devnet.sh`: bring-up, console process, teardown.
- `.github/workflows/ci.yml`: on push to `main` and on pull requests, `npm ci`, `npm run typecheck` and `npm test`.
- `src/devnet.ts`: constants, accounts and helpers; the interface scripts attach with.
- `src/cli.ts`: `configure` and `status`.
- `flows/`: the end-to-end flows; `lib.ts` holds the shared runner, receipt tracker and withdrawal helpers.
- `sources.txt`: the pinned commits of the repositories the devnet runs, fetched into `.sources/`. `ZENO_DEVNET_LOCAL=1` uses the sibling checkouts instead (see README.md); there are no submodules.

## Rules

1. Every key here is a public devnet key. It never runs on another network.
2. `wipe` only ever targets Compose project `zeno-devnet`.
3. The console process is stopped only through `.devnet/console.pid`, never by port or name.
4. `src/devnet.ts` is the attach interface. Its `STF_SPEC_HASH` (the workers' value), `CONFIRMATION_DEPTH` and executor addresses (`executor`, `executorB`, `executorDev2`) match `config/*.json`.
5. Index 3 belongs to the executor, index 10 to executor-b and index 11 to executor-dev2. Nothing else sends from index 3. Only the attack flows send from index 10 and 11, and only while that executor's container is stopped. Index 0 is pillar `dev1`'s producer; only `configure` and `flow:executor-replacement` send from it. Index 4 is pillar `dev2`'s producer; only `flow:round-robin` sends from it.

## Gotchas

- A direct `docker compose` command needs `EXECUTOR_KEY=<index 3 seed>`, `EXECUTOR_B_KEY=<index 10 seed>` and `EXECUTOR_DEV2_KEY=<index 11 seed>` in its environment, or Compose cannot create the secrets, and `ZENO_DEVNET_SRC` (`<this repo>/.sources`, or the local root with `ZENO_DEVNET_LOCAL=1`), or Compose refuses to run.
- go-zenon's compose fixes container and network names, so another Compose project owning `znnd-devnet-*` (even stopped) blocks `up`. zeno-executor's `scripts/devnet-test.sh` uses the same container and network names.
- Local mode needs `npx tsc` in zeno-client-ts and znn-typescript-sdk after their checkouts change: `up` copies and links their builds, not their sources, and refuses a copy that differs from the build.
- A cold `rpc` node stays at height 1 until the pillars pass the libp2p spork height; `config` waits for it to reach the frontier.
- Run one flow at a time and send nothing from index 8 meanwhile: two writers on one account chain collide. Also send no Settlement input to any domain from any account: the flows assert exact `totalDeposited` deltas, and force-inclusion asserts the exact growth of Settlement's global received-input count.
- Ctrl-C while an executor-control flow has the executor down leaves it stopped and `scripts/devnet.sh status` prints `FAIL container executor`; the next flow or `scripts/devnet.sh config` starts it.
- `flow:fees` clears its global relay pause on Ctrl-C, but a second Ctrl-C or a kill can leave it set, which stops fee settlement, `CollectReward` and every domain's relays and releases; the next `flow:fees` clears it, and it lapses 420 momentums after it was set.
- Every flow refuses to start while executor-b runs; `flow:executor-replacement` restores the original executor on a pass, a failure or Ctrl-C. After a second Ctrl-C or a kill, `scripts/devnet.sh config` restores it, and README.md's Flows section covers a halted executor-b.
- Settlement never removes an executor-set member: after `flow:round-robin` pillar dev2's member rotates domain 1's primary for good, and every flow except the attack flows refuses to start. Run it just before the attack flows, and `scripts/devnet.sh wipe`, then `up`, to run the others again.
- A refused receive's reason is not on chain or in any RPC: the attack flows read it from the producing pillar's `returned-error=` line in `/root/.znn/log/zenon*.log` through `docker exec ... grep`, bound to the send and the receive hash.
- A flow failure holding `ATTACK ACCEPTED` is a finding, not a flow defect: the flow has stopped the executor and skipped its cleanup, so leave the devnet up and fix nothing. `REFUSED BY ANOTHER CHECK` is never loosened either.
- The attack flows leave refused `SubmitBatch` sends on the account chains of index 10 and 11, so `flow:executor-replacement` and `flow:round-robin` need a fresh chain (`wipe`, then `up`) after them.
