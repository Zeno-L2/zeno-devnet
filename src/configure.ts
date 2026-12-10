import { ZNN_ZTS, settlement, type AccountBlockTemplate, type Hash, type KeyPair, type Zenon } from "znn-typescript-sdk"
import {
  ADMIN_DELAY,
  DOMAIN_FIELDS,
  DOMAIN_ID,
  FALLBACK_DELAY,
  FUSE_QSR,
  MAX_BATCH_WITHDRAWAL,
  ZNN_PER_BYTE_OF_PAYLOAD,
  ZNN_PER_BYTE_OF_STATE,
  domainRegistration,
  keyPair,
  type Configuration,
  type Item,
} from "./devnet.js"

export interface ConfigureIo {
  read(): Promise<Configuration>
  send(kp: KeyPair, tx: AccountBlockTemplate): Promise<{ hash: Hash; receiveHeight: number; accepted: boolean }>
  // The scopes of unexpired time challenges: Settlement's method name,
  // then "/" and the domain and asset where the method has them.
  pendingChallenges(): Promise<string[]>
  waitHeight(height: number): Promise<void>
  log(line: string): void
}

interface Challenged {
  item: Item
  label: string
  // The scope of its challenge, as Settlement names it.
  scope: string
  build: () => AccountBlockTemplate
}

// Sends the configuration items in missing. Every send must be
// accepted, except a first challenged send that Settlement refuses
// because the same challenge is still pending from an earlier run.
export async function applyConfiguration(api: Zenon["embedded"], missing: Item[], io: ConfigureIo): Promise<void> {
  const want = new Set<Item>(missing)
  const admin = keyPair("admin")
  const refused = (label: string, hash: Hash) => new Error(`${label} was refused by Settlement (send ${hash})`)
  const send = async (label: string, kp: KeyPair, tx: AccountBlockTemplate): Promise<number> => {
    const { hash, receiveHeight, accepted } = await io.send(kp, tx)
    if (!accepted) throw refused(label, hash)
    io.log(`${label} received at momentum ${receiveHeight}`)
    return receiveHeight
  }

  for (const name of ["admin", "executor", "user", "producer"] as const) {
    if (!want.has(`fuse:${name}`)) continue
    const kp = name === "user" ? keyPair("user") : admin
    await send(`fuse ${name}`, kp, api.plasma.fuse(keyPair(name).address, FUSE_QSR))
  }

  if (want.has("domain") || want.has("domainStatus")) {
    await send("registerDomain", admin, api.settlement.registerDomain(domainRegistration(DOMAIN_FIELDS)))
  }

  // Settlement takes an executor registration only from the pillar's
  // block producer, and the registration is not time-challenged.
  if (want.has("executor")) {
    await send("registerExecutor", keyPair("producer"), api.settlement.registerExecutor(keyPair("executor").address))
  }

  const assetId = settlement.assetIdFromZts(ZNN_ZTS)
  const challenged: Challenged[] = [
    {
      item: "daModes",
      label: "setApprovedDAModes",
      scope: `SetApprovedDAModes/${DOMAIN_ID}`,
      build: () => api.settlement.setApprovedDAModes(DOMAIN_ID, [settlement.DAMode.BEST_EFFORT]),
    },
    {
      item: "asset",
      label: "setAssetConfig",
      scope: `SetAssetConfig/${DOMAIN_ID}/${assetId}`,
      build: () => api.settlement.setAssetConfig(DOMAIN_ID, assetId, MAX_BATCH_WITHDRAWAL),
    },
    {
      item: "prices",
      label: "setPeripheryConfig",
      scope: "SetPeripheryConfig",
      build: () => api.settlement.setPeripheryConfig(ZNN_PER_BYTE_OF_PAYLOAD, ZNN_PER_BYTE_OF_STATE, FALLBACK_DELAY),
    },
  ]
  const first = challenged.filter((c) => want.has(c.item))
  let highest = 0
  for (const c of first) {
    const { hash, receiveHeight, accepted } = await io.send(admin, c.build())
    if (accepted) {
      io.log(`${c.label} received at momentum ${receiveHeight}`)
    } else {
      // Settlement refuses a repeat of a pending challenge as not yet
      // due. Only the challenge with this send's own scope excuses it.
      const pending = await io.pendingChallenges()
      if (!pending.includes(c.scope)) throw refused(c.label, hash)
      io.log(`${c.label} already pending`)
    }
    highest = Math.max(highest, receiveHeight)
  }

  if (first.length > 0) {
    await io.waitHeight(highest + ADMIN_DELAY + 2)
    const again = new Set((await io.read()).missing)
    for (const c of first) {
      if (again.has(c.item)) await send(`${c.label} (confirm)`, admin, c.build())
    }
  }
}
