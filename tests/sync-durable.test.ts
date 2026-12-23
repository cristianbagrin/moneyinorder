import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { bucket, objects } from './fake-r2'
import { emptyDB, live, type DB } from '../src/lib/types'
import { merge } from '../src/lib/merge'

// The sync state saved on a device may only claim what the budget saved on that device holds. An upload updates
// the server's revision (or adds a change) from what this tab holds in memory; if the budget then isn't saved here
// (IndexedDB failing, the journal full, the app killed before its save ran) and the sync state still is, a
// reopened app believes it has that upload, never downloads it, and its next snapshot drops it from the server.
// (Found by the chaos test: seeds 127, 149, 243, 255, 348 and 396 at 400 steps.)

const env = vi.hoisted(() => ({ kv: new Map<string, unknown>() }))
vi.mock('idb-keyval', () => ({
  get: async (k: string) => env.kv.get(k),
  set: async (k: string, v: unknown) => void env.kv.set(k, structuredClone(v)),
  update: async (k: string, f: (v: unknown) => unknown) => void env.kv.set(k, structuredClone(f(env.kv.get(k)))),
}))

type Mods = { sync: typeof import('../src/lib/sync'); S: typeof import('../src/lib/store') }

/** A device whose saved budget is `disk.db`: written on each flush, unless saving fails. */
interface Disk {
  kv: Map<string, unknown>
  db: DB
  failing: boolean
}

/** Open the app on a device: the budget as saved there, and the sync state saved there. */
async function open(disk: Disk): Promise<Mods> {
  vi.resetModules()
  env.kv = disk.kv
  const m = { sync: await import('../src/lib/sync'), S: await import('../src/lib/store') }
  m.S.replaceDB(structuredClone(disk.db))
  let pending: DB | null = null
  m.S.setPersistence({
    save(db) {
      pending = db
    },
    async flush() {
      if (disk.failing) return false
      if (pending) disk.db = structuredClone(pending)
      pending = null
      return true
    },
  })
  return m
}

const CODE = 'ABCDE-FGHJK-MNPQR-STUVW'
const names = (db: DB) => live(db.groups).map((g) => g.name)

/** What the server holds: the snapshot merged with every change (opened with the budget's key). */
async function onServer(m: Mods): Promise<DB> {
  const { id, key } = await m.sync.derive(CODE)
  const res = await m.sync.pullVault(id)
  return (await m.sync.openReply(await res.json(), key)) ?? emptyDB()
}

beforeAll(async () => {
  const { vault } = await import('../worker/vault')
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true })
  Object.assign(globalThis, {
    window: new EventTarget(),
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
    BroadcastChannel: undefined,
  })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const id = url.split('/').pop()!
    return vault(new Request('http://local' + url, { method: init.method ?? 'GET', headers: init.headers, body: init.body }), id, bucket)
  })
})
beforeEach(() => {
  objects.clear()
})

describe('the sync state saved on a device claims only what its saved budget holds', () => {
  for (const how of ['a change (POST)', 'a snapshot (PUT)'] as const) {
    it(`after uploading ${how} the device couldn't save`, async () => {
      const disk: Disk = { kv: new Map(), db: emptyDB(), failing: false }
      const a = await open(disk)
      a.S.addGroup('Saved')
      await a.sync.enableSync(CODE)
      expect(a.sync.syncStatus()).toMatchObject({ state: 'idle', dirty: false })

      // An edit, then saving on the device fails; the sync uploads it all the same.
      disk.failing = true
      a.S.addGroup('Uploaded, not saved here')
      if (how === 'a snapshot (PUT)') {
        // a log long enough that this upload folds it into a new snapshot
        const { id } = await a.sync.derive(CODE)
        for (let i = 0; i < 30; i++) objects.set(`vault-changes/${id}/${i.toString(16).padStart(16, '0')}`, { ...objects.get(`vaults/${id}`)! })
      }
      await a.sync.syncNow()
      expect(a.sync.syncStatus().dirty).toBe(false)
      expect(names(await onServer(a))).toContain('Uploaded, not saved here')
      expect(names(disk.db)).not.toContain('Uploaded, not saved here')

      // The app is killed and opened again (saving works again): it gets back what it uploaded.
      disk.failing = false
      const b = await open(disk)
      await b.sync.initSync()
      expect(names(b.S.getDB())).toContain('Uploaded, not saved here')

      // And its next snapshot keeps it on the server.
      for (let i = 0; i < 60; i++) b.S.addGroup(`More ${i}`)
      await b.sync.syncNow()
      const server = await onServer(b)
      expect(names(server)).toContain('Uploaded, not saved here')
      expect(names(merge(server, b.S.getDB()))).toEqual(names(server))
    })
  }

  it('once the budget is saved, the sync state claims the upload (nothing downloaded again)', async () => {
    const disk: Disk = { kv: new Map(), db: emptyDB(), failing: false }
    const a = await open(disk)
    await a.sync.enableSync(CODE)
    a.S.addGroup('Saved and uploaded')
    await a.sync.syncNow()
    const saved = disk.kv.get('sync') as { rev: string; seen: string[] }
    expect(saved.seen).toEqual(a.sync.syncConfig()!.seen)
    expect(saved.seen.length).toBe(1)
    expect(saved.rev).toBe(a.sync.syncConfig()!.rev)
  })
})
