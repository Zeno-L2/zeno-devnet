# zeno-devnet

One command brings up a local Zeno devnet: go-zenon's devnet nodes and explorer, the WASM executor and its gateway, and the zeno-console dev server. The bring-up also registers the executor and configures the network, so the devnet is ready to use when the command returns.

## Sources

The devnet runs the commits `sources.txt` pins: go-zenon, zeno-executor, zeno-console and zeno-contract-sdk-rs. `up` and `config` fetch each one into `.sources/<path>` when it is missing or at another commit, so a clone of this repository runs on its own. They refuse a checkout under `.sources/` with local changes and never reset it. `status`, `down` and `wipe` fetch nothing.

To run your own checkouts while developing the system, set `ZENO_DEVNET_LOCAL=1` on every command, for example `ZENO_DEVNET_LOCAL=1 scripts/devnet.sh up`. The devnet then uses the checkouts beside this one, in this layout:

```
<root>/zeno/zeno-devnet
<root>/zeno/zeno-executor
<root>/zeno/zeno-console
<root>/zeno/zeno-contract-sdk-rs
<root>/zeno/zeno-client-ts
<root>/zenon-network/go-zenon          (the settlement branch)
<root>/zenon-network/znn-typescript-sdk (the settlement branch)
```

Local mode also runs the local zeno-client-ts and znn-typescript-sdk:

- It needs an existing devnet install (`npm ci` once) and builds of both packages (`npx tsc` in each). `up` refuses a missing install or build and installs nothing.
- `up` copies zeno-client-ts's `package.json` and built `dist/` into the devnet's and the console's `node_modules`, and links the SDK checkout there.
- `up` checks the copy against the build, and leaves `package.json` and the lock unchanged.

To move the devnet to new commits, edit `sources.txt` and run `scripts/devnet.sh up`.

## Prerequisites

- Docker with Compose 2.24.4 or later. The compose file includes go-zenon's with an override file that uses `!override` and `!reset`, which need that release.
- Node `^22.23.0 || ^24.17.0 || >=26.1.0`, git, curl and lsof. Go is not needed on the host. The range is zeno-client's `engines.node`: Node 22.23.0, 24.17.0 and 26.1.0 are the first releases whose bundled undici caps a WebSocket message at 128 MiB by default, which bounds zeno-client's gateway WebSocket transport.
- HTTPS access to github.com. With the pinned sources, `up` installs the devnet's packages with `npm ci`, which fetches the GitHub dependencies over HTTPS, so no GitHub SSH key is needed. `scripts/devnet.sh` fetches the `sources.txt` repositories over HTTPS too.
- With `ZENO_DEVNET_LOCAL=1`, `npm install` in your `zeno-console` checkout. Run it again after its `package.json` or `package-lock.json` changes; `up` refuses an older install. With the pinned sources, `up` installs the console itself, and reinstalls the devnet's packages when its `package.json` or lock is newer than the install, or when local mode left its packages linked.
- These host ports free: 35991, 35997, 35998, 35999, 36000 and 36003, 36002 for `flow:executor-replacement` and 36004 for `flow:round-robin`. The devnet runs its own nodes on znnd's default RPC ports, 35997 and 35998, so run it on a machine with no other node, never on a pillar or another production host. The gateway allows only the devnet console's origin, `http://127.0.0.1:36003`.
- A development machine. The devnet runs its own and the console's JavaScript dependencies on the host, with your user's access to Docker and your files: `npm ci` in pinned mode, and `tsx` and the Vite dev server in both modes.

## Commands

| Command | What it does |
|---|---|
| `scripts/devnet.sh up` | Builds the images, starts the nodes and the explorer, starts the console, configures the network, starts the executor and the gateway, then runs `status`. |
| `scripts/devnet.sh up --no-config` | Same, without configuration or the executor and gateway. Register the executor by hand through the console's Admin area, or run `config` later. |
| `scripts/devnet.sh config` | Sends only the configuration that is missing, starts the executor and gateway, waits for the gateway, then runs `status`. It also creates `executor-b`, `gateway-b`, `executor-dev2` and `gateway-dev2` and leaves them stopped. |
| `scripts/devnet.sh status` | One `ok` or `FAIL` line per check: each container, the console, the node, the configuration, the conservation check (counter consistency for domain 1 ZNN and the fee counters, and Settlement's balance against what it owes) and the gateway. It also checks that every port the project's containers publish is on `127.0.0.1`. Exits 1 on any `FAIL`. |
| `scripts/devnet.sh down` | Stops the console and the containers. The chain survives, so the next `up` resumes it. |
| `scripts/devnet.sh wipe` | Stops the console, removes the Compose project `zeno-devnet` with its volumes, and deletes `.devnet/`. It keeps `.sources/`. |

`up` and `config` are idempotent: a configured devnet receives no transactions, and an interrupted configuration completes on the next run.

A cold `up` takes about 20 minutes (image builds about 8, node start and console about 3, configuration about 7, the gateway's first sync about 2). A re-run takes a few minutes.

## Configuration the bring-up applies

1. Fuses 10,000 QSR for the admin, executor and user accounts and for pillar `dev1`'s producer.
2. Registers domain 1 (WASM, execution, attestation, round-robin proposer policy, delay finality) with the Phase 1 runtimeConfig and a zero genesis state root.
3. Registers the executor address for pillar `dev1`, sent by `dev1`'s producer (index 0).
4. Approves the best-effort DA mode when the domain holds other modes. Registering the domain approves it already.
5. Sets the ZNN asset limit.
6. Sets the byte prices and the fallback delay `T` of 15 momentums.

The admin delay is 12 momentums, so the time-challenged items take two sends about 2 minutes apart.

## Topology and endpoints

| Service | Endpoint |
|---|---|
| Node HTTP RPC | `http://127.0.0.1:35997` |
| Node WebSocket | `ws://127.0.0.1:35998` |
| Pillar 1 HTTP RPC | `http://127.0.0.1:35991` |
| Gateway | `http://127.0.0.1:35999` |
| Gateway B | `http://127.0.0.1:36002`, served only while `flow:executor-replacement` runs |
| Gateway dev2 | `http://127.0.0.1:36004`, served only while `flow:round-robin` runs |
| Console | `http://127.0.0.1:36003` |
| Explorer | `http://localhost:36000` |

go-zenon's compose file fixes its container and network names, so one devnet runs at a time. `up` refuses to start while another Compose project owns `znnd-devnet-pillar`.

- zeno-executor's `scripts/devnet-test.sh` starts go-zenon's devnet under the same container and network names. Never run the two at once.
- go-zenon's nodes and explorer run as images `zeno-devnet-znnd` and `zeno-devnet-explorer`, so go-zenon's own devnet images stay untouched. They publish on `127.0.0.1` only, and go-zenon's `DEVNET_*` variables do not move their ports.
- The sync node publishes no host port in this project. The gateway owns 35999.
- The executors and gateways read only the `rpc` node, which keeps every state-tree version (`StateTreeArchive` in go-zenon's `docker/devnet/rpc/config.json`). A gateway proves admitted inputs at historical heights, so any node a gateway reads needs it. A default node keeps about 2 days.
- A devnet created before the smt-v2 state tree and the current Settlement layouts cannot continue on this build. Run `scripts/devnet.sh wipe`, then `up`. A devnet whose domain 1 was registered with another runtime-upgrade delay or proposer policy also needs `wipe`, then `up`.

`docker-compose.yml` includes go-zenon's compose file with `docker/go-zenon.override.yml` over it, which renames go-zenon's images and pins its ports, and adds `executor` and `gateway`, and `executor-b`, `gateway-b`, `executor-dev2` and `gateway-dev2` under the `replacement` profile. The gateway runs as uid 9999.

### Privileged mode

The executor service runs as root, privileged and with a private cgroup. This is for the local devnet only. Inside the container it gives the supervisor what worker isolation needs: root, to run each domain's worker as its own uid (`10000 + domainId`) so contract code cannot reach the submission key, and a delegated cgroup v2 subtree, to set each worker's memory and CPU limits. Privileged mode also lets the supervisor give each worker its own network namespace.

The devnet's znnd nodes accept requests from any web origin and every devnet key is public, so any page open in your browser can publish transactions signed with those keys and deploy WASM that the executor's worker runs; reaching your machine from there still needs an escape from the WASM runtime, then from the worker's uid, cgroup and network namespace, then from the privileged container.

A testnet or mainnet executor needs the same things, not a privileged container:

- **On the host:** run the executor as root under systemd, with `Delegate=yes` on its unit.
- **In a container:** run as root with the `SETUID`, `SETGID` and `SYS_ADMIN` capabilities (`SYS_ADMIN` creates the network namespaces), and a delegated cgroup v2 subtree with the `memory`, `cpu` and `pids` controllers and a `pids.max` of at least 1024 per worker plus 256.

Run it on its own server, not on the pillar's node: the pillar nominates an executor address, separate from its producer address, and the executor holds only that address's key.

Without full isolation (no root, no delegable cgroup v2, or no network namespace) the executor exits with status 78 unless its config sets `allowUnisolatedWorkers`. Its `supervisor: enforcement: limits <on|off>, uids <on|off>, netns <on|off>` log line says what is enforced. See [Isolation](https://github.com/Zeno-L2/zeno-executor/blob/main/docs/executor.md#isolation) in the executor's docs.

## Direct Compose commands

The `executor_key`, `executor_b_key` and `executor_dev2_key` secrets come from the environment, so every direct command needs the index 3 seed in `EXECUTOR_KEY`, the index 10 seed in `EXECUTOR_B_KEY` and the index 11 seed in `EXECUTOR_DEV2_KEY`. Without them Compose cannot create the secrets. It also needs `ZENO_DEVNET_SRC`, the folder that holds the sources: `.sources/` here, or the `<root>` of [Sources](#sources) with `ZENO_DEVNET_LOCAL=1`. Compose refuses to run without it. The `environment:` secret source holds a public devnet seed and is for the devnet only. A deployment gives the executor its key through a file or an external secret.

```sh
ZENO_DEVNET_SRC="$PWD/.sources" \
  EXECUTOR_KEY=bd2b1f4b42334f923064f466ed5590379498585b2dd4e42152db0e5ddbe2023e \
  EXECUTOR_B_KEY=94b472df6365ac1365b4989d7e37961b4a620eb352d57941140d70bcc10c1804 \
  EXECUTOR_DEV2_KEY=a4b3e8b6bbecf51a198a646623ef31f44e7a93ef9a7de44f5f1c7c654c240a5e \
  docker compose -p zeno-devnet -f docker-compose.yml logs executor gateway
```

## Constants

`src/devnet.ts` exports these.

| Name | Value | Reason |
|---|---|---|
| `COMPOSE_PROJECT` | `zeno-devnet` | the only project `wipe` touches |
| `NODE_URL`, `NODE_WS_URL` | `http://127.0.0.1:35997`, `ws://127.0.0.1:35998` | go-zenon devnet public RPC node |
| `PILLAR_URL` | `http://127.0.0.1:35991` | pillar 1 HTTP RPC |
| `GATEWAY_URL` | `http://127.0.0.1:35999` | the gateway's published port |
| `GATEWAY_B_URL` | `http://127.0.0.1:36002` | gateway-b's published port |
| `GATEWAY_DEV2_URL` | `http://127.0.0.1:36004` | gateway-dev2's published port |
| `CONSOLE_URL`, `EXPLORER_URL` | `http://127.0.0.1:36003`, `http://localhost:36000` | the dev server and go-zenon's explorer |
| `CHAIN_ID` | `69` | devnet `ChainIdentifier`, also the network id |
| `DOMAIN_ID` | `1` | the WASM domain |
| `STF_SPEC_HASH` | `00…01` (32 bytes) | the workers' config value, equal to `config/executor.json`; Settlement derives the domain's own `stfSpecHash` from `DOMAIN_FIELDS` |
| `RUNTIME_CONFIG` | zeno-executor's `codec.Phase1RuntimeConfig()` | the bounds the executor's metering version 1 is sized for; `DOMAIN_FIELDS` registers domain 1 with it and a zero genesis state root |
| `RAISED_RUNTIME_CONFIG` | `RUNTIME_CONFIG` with `maxInputGas` `200_000_000n` | the config `flow:runtime-config` raises domain 1 to through `RAISED_DOMAIN_FIELDS` and restores from; the bring-up and every flow accept either |
| `PILLAR_NAME` | `dev1` | genesis pillar 1 |
| `WITHDRAWAL_DELAY` | `30n` | the devnet build's `WithdrawalDelayMin`; a longer delay makes every flow's finality wait impractical |
| `RUNTIME_UPGRADE_DELAY` | `60n` | the devnet build's `MinRuntimeUpgradeDelay`, at least the withdrawal delay; `flow:runtime-config` waits it twice |
| `MAX_BATCH_WITHDRAWAL` | `100_000_000_000n` (1,000 ZNN) | far above test amounts, inside the 1,000,000 ZNN ceiling |
| `ZNN_PER_BYTE_OF_PAYLOAD`, `ZNN_PER_BYTE_OF_STATE` | `1_000n` each | inside the bounds [1, 10^8]; a 256 KiB deploy payload costs about 2.6 ZNN |
| `FEE_EPOCH_MOMENTUMS` | `60` | the devnet build's `FeeEpochMomentums`; the primary changes with each fee epoch |
| `PROPOSER_POLICY` | `ROUND_ROBIN` (3) | domain 1's registered policy; Settlement rotates the primary over the executor set under any policy, and a registration never changes it |
| `FALLBACK_DELAY` | `15n` | `T`, the devnet build's `FallbackDelayMax`, which zeno-executor's devnet suite also uses |
| `FUSE_QSR` | `1_000_000_000_000n` (10,000 QSR) | covers sends above the PoW plasma limit, such as deploy chunks |
| `CONFIRMATION_DEPTH` | `3` | equals both config files |
| `ADMIN_DELAY` | `12` | devnet `MinAdministratorDelay`; covers the 6-momentum soft delay too |
| `MNEMONIC` | go-zenon `docker/devnet/README.md` | public, devnet only |

## Accounts

The public devnet mnemonic derives these accounts (key indices in `ACCOUNTS`).

| Name | Index | Address | Role |
|---|---|---|---|
| `producer` | 0 | `z1qq9n7fpaqd8lpcljandzmx4xtku9w4ftwyg0mq` | pillar `dev1`'s block producer; registers the executor |
| `admin` | 1 | `z1qq6eg8n43g032hanpsfp02qcdmv7zfj3y2lt5d` | network administrator |
| `executor` | 3 | `z1qp3yph55qgresyytz83anynr2f4z39x2z3ej3e` | the executor's submission key |
| `producerDev2` | 4 | `z1qz9zr5c7a0p8qljvrwt2cy5j99w98c5myrn2un` | pillar `dev2`'s block producer; registers executor-dev2 |
| `user` | 8 | `z1qpeet8dcjg0m6x6m3tg437wnc42aa2nez2fzth` | funded user, fused |
| `recipient` | 9 | `z1qqcam4ycu0ta8333hx38r5j2z3ry9jjfxkc7t5` | funded recipient |
| `executorB` | 10 | `z1qqp22leuqa32un6vegg8ty40vkdupgf7negvv0` | executor-b's submission key |
| `executorDev2` | 11 | `z1qrscuds7v2lxe5uugy94lcum9wx2wjdkf6jh8s` | executor-dev2's submission key |

Index 3 belongs to the executor, index 10 to executor-b and index 11 to executor-dev2. Nothing here sends from index 3. Only the attack flows send from index 10 and 11, and only while that executor's container is stopped, which the flow checks first. Index 0 is `dev1`'s producer, and only `configure` and `flow:executor-replacement` send from it. Index 4 is `dev2`'s producer, and only `flow:round-robin` sends from it.

## Console

The dev server runs on the host at `http://127.0.0.1:36003`, the only console origin the gateway allows, started and stopped through `.devnet/console.pid`. Its log is `.devnet/console.log`. `up` restarts the server when the zeno-console commit or its install changed since the server started (`.devnet/console.started`).

One-time browser setup:

1. Install the nom-webwallet extension: in the `nom-webwallet` checkout run `npm install` and `npm run build:extension`, then load `dist-extension/` unpacked in Chrome or Edge developer mode.
2. In the wallet, open Settings, then Network. Set chain id 69, network id 69 and node `ws://localhost:35998`.
3. In the console, open the network indicator and set the same chain id, network id and node.
4. The gateway `http://127.0.0.1:35999` and domain 1 are the console defaults. Check them in the network indicator and Settings, because a browser that saved other settings keeps them.
5. Import the mnemonic into the wallet to sign. Never send from index 3.
6. Connect the index 1 account, the network administrator, to open the Admin area.
7. The wallet's grant and the console's saved settings are kept per origin. A browser that used the console at another origin, such as `http://localhost:36003` or port 5173, grants the wallet and sets the console's network again at `http://127.0.0.1:36003`.

## Attaching scripts

Scripts in this repo import `src/devnet.ts`: the constants, `keyPair`, `connect`, `sendAndWait`, `waitFor`, `waitHeight` and `readConfiguration`. Every value is fixed before run time (endpoints by the compose files, keys by the public mnemonic, the domain id by the registration), so there is no generated record. Run `scripts/devnet.sh status` before acting on a running devnet.

## Flows

Twenty-one end-to-end flows run against the running devnet. Every flow that needs a contract deploys its own: a vault from `zeno-contract-sdk-rs/examples/vault/artifacts/` or a counter from `zeno-contract-sdk-rs/examples/counter/artifacts/` in the sources (each checked against the hash file there), or the burn module that `flows/burn-module.ts` builds in code. So a flow passes again on the same chain. Force-inclusion, executor-replacement, runtime-config, pause and round-robin need none.

| Command | What it checks |
|---|---|
| `npm run flow:deploy-quota` | Chunked deploy and finalize, `BuyStorage`, a deposit refused one byte short of the quota and accepted after the last byte, and verified contract and balance reads. |
| `npm run flow:upgrade` | An owner-upgradeable counter is deployed and incremented, upgraded to counter-v2 with its count kept, and decremented. Its owner transfers ownership to `recipient` (index 9), and the old owner's upgrade back is then `UNAUTHORIZED`. Each step reads the verified contract view. |
| `npm run flow:deposit` | A plain `Deposit`: the `totalDeposited` delta, the `Deposited` event and the verified balance. |
| `npm run flow:token-deposit` | A `Deposit` of `user`'s own token `ZDEV`, issued on the first run and reused after: the `Deposited` event names its asset, `totalDeposited` grows, Settlement holds the asset uncapped, and the verified balance. |
| `npm run flow:call-refund` | A payable `CallL2` that keeps part of the payment and refunds the rest, then relays and releases the refund to L1. Uses the test-hook build, the only one with a payable method. |
| `npm run flow:withdrawal` | An L2 to L1 withdrawal: outbox item, proof, finalization, `RelayMessage` and `ReleaseWithdrawals`. |
| `npm run flow:burn` | A payable `CallL2` to the burn module emits an `L1_BURN` of 200 of the 300 ZNN it claims; after the relay, exactly one `RelayMessage` on Settlement's chain was accepted, and it burned the 200 ZNN at the Token contract. |
| `npm run flow:force-inclusion` | Pairs of deposits that Settlement accepts while the executor is stopped, up to 3 pairs until both deposits of one pair land in a single momentum, then that pair executed in canonical order. |
| `npm run flow:worker-crash` | The domain worker is killed, the supervisor restarts it, and the domain keeps finalizing. |
| `npm run flow:crash-recovery` | The executor container is killed with an accepted, unfinalized batch above a finalized one, then recovers and finalizes it. |
| `npm run flow:executor-replacement` | A second executor (account index 10, its own volume and gateway) catches up, takes over domain 1 and finalizes a deposit; the original executor then takes back over, rebuilds executor-b's batches and finalizes a deposit. |
| `npm run flow:runtime-config` | Domain 1's `max_input_gas` is raised from 100,000,000 to 200,000,000 through Settlement's time challenge: a `CallL2` with 150,000,000 input gas is refused before, admitted after (`VALIDATION_FAILED`, verified at `latest` and `finalized`), and refused again once the Phase 1 config is restored. The executor neither restarts nor halts, and the gateway head stays `OK`. |
| `npm run flow:pause` | Submit and relay pause and unpause, and what each blocks. |
| `npm run flow:fees` | Deploy and `BuyStorage` fees accrue, the global relay pause holds their epoch through an `Update`, the epochs settle (30% burned, 70% credited), and `CollectReward` pays the credit to `admin`, refused while the global relay pause is set. |
| `npm run flow:round-robin` | Pillar dev2's executor (account index 11, its own volume and gateway) joins the executor set, then two rounds in which each executor follows the other's batches across a fee epoch change with no restart, then dev1's executor sends in dev2's turn through the fallback. |
| `npm run flow:attack-inputs` | A `CallL2` one gas unit over domain 1's `max_input_gas`, and one with 1 ZNN and a payload one byte over `max_call_payload`, are refused at the receive (the second refunded exactly) beside an accepted control at both limits; a `CallL2` with input gas 2^63 and one with a 15,361-byte payload are refused at publish. |
| `npm run flow:attack-runtime` | A contract that writes the reserved owner key `00 04` ends `UNAUTHORIZED` with no events and no outbox; an owner-upgradeable counter's ownership moves from `admin` to `user`, and the new owner's upgrade to counter-v2 succeeds. |
| `npm run flow:attack-submit` | With dev1's executor stopped over one held input, a `SubmitBatch` Settlement would accept from an entitled sender is refused from executor-dev2 out of turn, from `user`, and from the deregistered executor-b; in dev2's turn it is refused with the last batch's id, and under domain 1's submit pause. The batch cursor and the last batch stay unchanged. |
| `npm run flow:attack-relay` | Two withdrawals in one batch with the executor stopped: a relay before finality, a forged message and a corrupted proof are refused; under domain 1's relay pause a relay and a release are refused; a second relay of a processed message is refused; both are then relayed and released. |
| `npm run flow:custody` | A withdrawal one base unit over ZNN's per-batch cap ends `RUNTIME_FAULT`; two withdrawals that together exceed the cap are cut into two batches each within it and released for exactly their amounts; an honest call refund stays within its batch's deposit credit; a second `CollectReward` and one with no reward are refused. |
| `npm run flow:attack-pause` | Under domain 1's submit pause a `Deposit` is refused and refunded, a non-admin lift is refused, and setting it again is refused, and so is setting it within its cooldown after the lift. A `SetPeripheryConfig` time challenge cannot complete before its due height, under a global submit pause past that height, or straight after the pause lifts. |

Each attack flow sends an attack and requires Settlement or the runtime to refuse it with the exact reason. A refusal at publish is read from the node's error text. A refused receive carries no reason on chain, so the flow reads it from the line the producing pillar logs (`returned-error=` in `/root/.znn/log/zenon.log`, through `docker exec` into the three pillar containers), bound to both the send and the receive hash. Each attack is built so that its own check is the first one it meets: the `SubmitBatch` attacks carry a commitment built to pass every later check from an entitled sender, and the relay attacks run while the executor is stopped and their messages are unprocessed. The attack flows run alongside dev2's executor-set member. They send from index 10 and 11 only while executor-b and executor-dev2 are stopped, and check that before each send. A failure that reads `ATTACK ACCEPTED` means Settlement or the runtime accepted an attack: the flow stops the executor container, sends nothing more and leaves the devnet up for diagnosis. `REFUSED BY ANOTHER CHECK` means the attack was refused with another reason than its own check's.

`npm run flows` runs all twenty-one as separate processes and stops at the first failure. Each flow takes 6 to 18 minutes, mostly the 30-momentum withdrawal delay, with token-deposit and burn about 12. Upgrade takes about 20 minutes, runtime-config about 30, the fee flow 20 to 70 minutes, the pause flow about 25, and executor-replacement takes about 15 minutes plus executor-b's first catch-up from genesis on a chain it has not seen. That catch-up has no time limit and fails only when gateway-b reaches no new batch for 10 minutes. Round-robin takes about 30 to 60 minutes plus executor-dev2's first catch-up, with the same limit. Of the attack flows, attack-inputs takes about 7 minutes, attack-runtime about 18, attack-relay about 16, and attack-pause about 5, or up to 15 while a pause cooldown runs out. Custody takes about 30 minutes, up to 70 when it must drain a queued fee epoch first. Attack-submit takes about 35 minutes, up to 70 while it waits for dev1's and then dev2's turn, with dev1's executor stopped for up to about 35. All twenty-one take about 5.5 to 7.5 hours, plus about 20 minutes for a cold `up`.

Output is one `ok <check>` line per check, including each receipt at `pending`, `latest` and `finalized`, then `PASS <name> in <m>m<s>s` and exit 0, or `FAIL <detail>` and `FAIL <name> after <m>m<s>s` and exit 1. At every tag, zeno-client's `verifyReceipt` binds each receipt to its send, domain and sender through the node's copy of the send block; at `latest` and `finalized` it also checks the receipt against the batch Settlement accepted (receipt root, leaf, input, return data, event and outbox roots, outbox ids, and finality at `finalized`), and the flow checks that the gateway's bundle hashes to the batch's `daHash`. After every step a conservation check requires `totalReleased + pendingWithdrawalReserve <= totalDeposited` for domain 1 and ZNN, the only pair the bring-up configures. The same check requires `totalFeesBurned + totalFeesCredited <= totalFeesCollected` and `totalRewardsCollected <= totalFeesCredited`. It also requires Settlement's L1 balance of each token (ZNN, `user`'s `ZDEV` when issued, and every token Settlement holds) to cover what it owes: `totalDeposited - totalReleased` over every domain, plus for ZNN the unpaid fees `totalFeesCollected - totalFeesBurned - totalRewardsCollected`. `scripts/devnet.sh status` runs the same check and prints each token's surplus, Settlement's balance less what it owes. The attack flows also require that surplus to stay unchanged from the flow's first check, so a payout the counters do not record fails even when an earlier surplus would cover it.

Rules:

1. Run one flow at a time. Send nothing from account index 8 while a flow runs, and send no Settlement input to any domain from any account: the flows assert exact `totalDeposited` deltas, and force-inclusion asserts the exact growth of Settlement's global received-input count.
2. The executor relays and releases finalized withdrawals itself. The flows send `RelayMessage` and `ReleaseWithdrawals` as soon as Settlement allows, usually first. When the executor wins, the line reads "by another sender" and the step still passes.

The executor-control flows act only on the `zeno-devnet` project's executor container, through plain `docker`. Force-inclusion stops it for about a minute, crash-recovery kills it for about 30 seconds, and worker-crash kills only the worker process. Each flow starts the executor again when it ends or fails. Every flow starts an executor it finds stopped, so after Ctrl-C the next flow or `scripts/devnet.sh config` starts it.

The pause flow stops the executor twice, for about 1 minute and about 12 minutes. It holds domain 1's batches for about 2 minutes (submit pause) and its relays and releases for about 7 minutes, then about 1 minute (relay pause). It sets the relay pause again only after its 60-momentum cooldown. A domain relay pause stops that domain's relays and releases only. The flow clears both pauses when it ends or fails. After Ctrl-C, the next `npm run flow:pause` clears a pause left set, and so does the console's Admin view.

The fee flow first waits for the fee epoch queue to empty, up to about 35 minutes after another flow. On a node without the devnet fee-epoch override (`FeeEpochMomentums` 60), this wait times out naming the build when earlier epochs are queued, and otherwise the `fee epoch queued` step fails at once naming the build. It collects dev1's Settlement reward to `admin` (index 1) at the start and end, so nothing else should collect it meanwhile. Only a global relay pause halts fee settlement and `CollectReward`, and it also stops every domain's relays and releases. The flow sets it for up to about 15 minutes, waits out its cooldown (about 10 minutes), then sets it for about 1 minute, and clears it when it ends, fails or gets Ctrl-C. After Ctrl-C the flow takes about 30 seconds to clear the pause before exiting. A second Ctrl-C exits at once; the next `flow:fees` then clears the pause, and it lapses 420 momentums after it was set.

The executor-replacement flow stops the original executor for about 15 minutes, with executor-b registered for about 10 of them. While executor-b is registered, gateway A on port 35999, and the console with it, reports domain 1 as `SYNCING`; it returns to `OK` once the original executor rebuilds executor-b's batches. On a pass, a failure or the first Ctrl-C the flow restores the original registration, starts the original executor, waits for it to catch up and stops executor-b and gateway-b, which takes up to about 10 minutes. Every flow refuses to start while executor-b runs. After a second Ctrl-C, a kill or a restore failure, run `scripts/devnet.sh config`: it re-registers the original executor, starts it, and stops executor-b and gateway-b. When executor-b halts at its catch-up, its volume holds a batch Settlement did not accept; remove its state with the three commands below, then run the flow again. When the original executor halts rebuilding executor-b's batches, the two builds disagree, which is a defect: `scripts/devnet.sh wipe`, then `up`.

```sh
ZENO_DEVNET_SRC="$PWD/.sources" \
  EXECUTOR_KEY=bd2b1f4b42334f923064f466ed5590379498585b2dd4e42152db0e5ddbe2023e \
  EXECUTOR_B_KEY=94b472df6365ac1365b4989d7e37961b4a620eb352d57941140d70bcc10c1804 \
  EXECUTOR_DEV2_KEY=a4b3e8b6bbecf51a198a646623ef31f44e7a93ef9a7de44f5f1c7c654c240a5e \
  docker compose -p zeno-devnet -f docker-compose.yml --profile replacement rm -sf executor-b gateway-b
docker volume rm zeno-devnet_executor-b-data zeno-devnet_gateway-b-data && scripts/devnet.sh config
```

The round-robin flow registers pillar dev2's executor (index 11) from dev2's producer (index 4), starts executor-dev2 and gateway-dev2 and waits for them to catch up. Each of its two rounds stops the coming primary's executor, so the other executor cuts two inputs into two batches while a submit pause (domain 1's in round 1, the global one in round 2) holds them back; the stopped executor restarts and cuts both inputs into one batch, and the pause lifts under a primary whose batches Settlement accepts. The other executor re-cuts its batches into the winner's, and round 2 requires the other winner, so each executor follows the other once. A fallback round then stops executor-dev2, and dev1's executor sends in dev2's turn once the fallback opens. On a pass or a failure the flow lifts a submit pause it set, stops executor-dev2 and gateway-dev2 and starts dev1's executor. After Ctrl-C, `scripts/devnet.sh config` stops executor-dev2 and gateway-dev2, and a submit pause the flow set lapses 420 momentums after it was set.

Settlement never removes an executor-set member, so after the round-robin flow dev2's member takes every other fee epoch as primary, and every flow except the attack flows refuses to start. Run it before the attack flows; to run the other flows again, run `scripts/devnet.sh wipe`, then `up`. The attack flows leave refused `SubmitBatch` sends on the account chains of index 10 and 11, so `flow:executor-replacement` and `flow:round-robin` need a fresh chain after them.

The attack flows cover the Zeno attacks in the external resilience report by mrstockholmz, in the repository `mrstockholmz/zenon-resilience-lab` (`results/phase-26-zeno-attacks`), that a devnet can drive. The report's deposits before the spork and its one-release-per-momentum case are not run here.

The attacks on a batch's content from an entitled executor are not driven live, because an accepted one would halt domain 1. go-zenon's unit tests in `vm/embedded/implementation/settlement_test.go` cover them:

- `TestAcceptBatch_RejectsAndWritesNothing`: a replayed or skipped batch id, a wrong `preStateRoot`, an unregistered domain, an unapproved DA mode, an input gap, and a last input not yet assigned, below the first, or in another domain;
- `TestAcceptBatch_CreditBoundedByDeposits`: a deposit credit above the deposits;
- `TestRegisterWithdrawal_ContractCap` and `TestRegisterWithdrawal_RefundCapIsDepositCredit`: the per-batch withdrawal cap and the refund bound.
