// Signing in with the shared account, and everything that hangs on it: the keys, the recovery key, and the
// move of a budget from the old Money in Order accounts.
//
//   1. The email and password go to account.cristianbagrin.com (login, or signup), which hands back a session.
//   2. The account's keyring (`@account/keyring`, see account-keyring.ts) gives the master key (MK): opened with
//      the password, or with the MK this device holds, or with the account's recovery key. The first app to need
//      it makes it, and shows its recovery key: one key for the whole account, in every app.
//   3. This app's keyring (`@mio/keyring`) gives the data key (DK) under MK. A keyring from before MK (v 1, under
//      the password and Money in Order's own recovery key) is opened the old way and moved under MK: the MK wrap
//      is added and read back before the old wraps go (see settle). The DK never changes, nor does the budget.
//   4. No keyring for this app yet: the budget of an old Money in Order account for this email moves over (see
//      migrate), or, without one, this device's budget becomes the account's.
//
// Every keyring write names the version it read (`if`): the account refuses it when another device or app wrote
// in between, and the step starts over from what is there now.
//
// A sign-in can need a second answer from the person (another password, a recovery key): `step` says which, and
// the flow waits in `ctx` (in memory only) for it.

import { get, set } from 'idb-keyval'
import * as A from './account'
import * as AK from './account-keyring'
import * as K from './keys'
import { hasNews, merge } from './merge'
import { getDB, persistNow, replaceDB, swapDB } from './store'
import * as S from './sync'
import { emptyDB, type DB } from './types'

export type Step =
  /**
   * signed in and syncing; `recovery` is a new recovery key to show (for the whole account); `covered`: this
   * budget's keys moved under the account's recovery key, which already existed
   */
  | { kind: 'done'; recovery?: string; covered?: boolean }
  /** this email has an account already (when creating one) */
  | { kind: 'exists' }
  /** the old Money in Order account took this password, but the shared account for the email has another one */
  | { kind: 'account-password' }
  /** an old Money in Order account exists for this email, under another password */
  | { kind: 'old-password' }
  /** the password doesn't open the keys and this device doesn't hold them; `old`: Money in Order's own key from before */
  | { kind: 'recovery'; old?: boolean }
  | { kind: 'cancelled' }
  /**
   * something to tell the person: a wrong password, a lock, no connection. `confirm: 'new-password'`: this device
   * is still signed in to an old Money in Order account, and the password typed opens neither that account nor a
   * shared one. It may be a typo, or a new password for the shared account: only `withNewPassword`, with the
   * password typed again, makes it the account's.
   */
  | { kind: 'fail'; message: string; confirm?: 'new-password' }

/**
 * Why `replace` is asked (it answers whether to go on):
 *   - undefined: the account's budget replaces the one on this device.
 *   - 'unrelated': this device is still on an old Money in Order account, and the account's budget is another one
 *     (started without the old budget). The account's budget replaces this device's; the old one stays in the old
 *     account's vault, with everything this device had (saved there first).
 *   - 'empty': the account has a key for a budget but no budget uploaded: this device's budget becomes it.
 */
export type ReplaceWhy = 'unrelated' | 'empty'
export type Replace = (why?: ReplaceWhy) => boolean

interface Ctx {
  email: string
  /** the shared account's password, as just checked by a successful sign-in */
  password: string
  token: string
  replace: Replace
  /** a password typed that may be the old Money in Order account's */
  oldPassword?: string
  /** the person chose to go on without the old account's budget */
  skipOld?: boolean
  /** recovery keys typed so far (the account's, maybe Money in Order's own from before) */
  keys: string[]
  /** what the last step asked */
  asked?: Step
}

let ctx: Ctx | null = null
/** An unfinished sign-in waiting on `step`'s answer. */
let started: { email: string; password: string; replace: Replace } | null = null

const fail = (message: string): Step => ({ kind: 'fail', message })
const WRONG = 'That email and password don’t match'
const OFFLINE = 'Couldn’t reach the server. Check your connection and try again'
const CHANGED = 'Your account changed on another device just now. Sign in again'
const NOT_A_KEY = 'That doesn’t look like a recovery key. It has 26 letters and digits'
const WRONG_KEY = 'That recovery key doesn’t open this account'
const TOO_MANY = A.TOO_MANY

class Stop extends Error {
  constructor(readonly step: Step) {
    super('stop')
  }
}

function failed(r: A.Fail): Step {
  if (r.code === 'wrong') return fail(WRONG)
  if (r.status === 429) return fail(TOO_MANY)
  return fail(r.message)
}

/** A request to Money in Order's own server, with a time limit. */
const api = (url: string, init: RequestInit = {}) => fetch(url, { cache: 'no-store', ...init, signal: AbortSignal.timeout(30_000) })

/** A reply from Money in Order's server that is an answer (not too many tries, nor a server failure). */
function answered(res: Response): Response {
  if (res.status === 429) throw new Stop(fail(TOO_MANY))
  if (res.status >= 500) throw new Stop(fail(OFFLINE))
  return res
}

/** Forget an unfinished sign-in (the person went back). */
export function cancelSignIn() {
  ctx = null
  started = null
}

/** Run a step; a Stop is its answer, anything else a connection problem. */
async function guard(run: () => Promise<Step>): Promise<Step> {
  try {
    return await run()
  } catch (e) {
    if (e instanceof Stop) return e.step
    console.error(e)
    return fail(OFFLINE)
  }
}

/**
 * Sign in (or, with `create`, make the account) and start syncing. `replace` is asked before an account's budget
 * replaces the one on this device.
 */
export async function signIn(email: string, password: string, opts: { create?: boolean; replace?: Replace } = {}): Promise<Step> {
  email = S.normalizeEmail(email)
  const replace = opts.replace ?? (() => true)
  ctx = null
  started = { email, password, replace }
  return guard(async () => {
    const auth = opts.create ? await A.signup(email, password) : await A.login(email, password)
    if (!auth.ok) {
      if (opts.create && auth.code === 'exists') return { kind: 'exists' }
      if (auth.code !== 'wrong') return failed(auth)
      // Maybe an old Money in Order account with this password, and no shared account (or one with another password).
      // Only the password typed counts here: on a device still signed in to the old account, a typo must not
      // become the shared account's password just because this device opens the old budget anyway.
      const old = await oldAccount(email, password, false)
      if (!old.vault) return (await holdsOld(email)) ? { kind: 'fail', message: WRONG, confirm: 'new-password' } : fail(WRONG)
      const made = await A.signup(email, password)
      if (!made.ok) return made.code === 'exists' ? { kind: 'account-password' } : failed(made)
      ctx = { email, password, token: made.token, replace, keys: [] }
      return afterAuth()
    }
    ctx = { email, password, token: auth.token, replace, keys: [] }
    return afterAuth()
  })
}

/**
 * The password of a sign-in that asked `confirm: 'new-password'`, typed again: it becomes the shared account's
 * password, and this device's old budget moves over.
 */
export async function withNewPassword(password: string): Promise<Step> {
  const s = started
  if (!s) return fail('Start again')
  if (password !== s.password) return fail('The passwords don’t match')
  return guard(async () => {
    const made = await A.signup(s.email, password)
    // A shared account exists after all: the password was just wrong.
    if (!made.ok) return made.code === 'exists' ? fail(WRONG) : failed(made)
    ctx = { email: s.email, password, token: made.token, replace: s.replace, keys: [] }
    return afterAuth()
  })
}

/** The shared account's own password, when it differs from the old Money in Order one just typed. */
export async function withAccountPassword(password: string): Promise<Step> {
  if (!started) return fail('Start again')
  return guard(async () => {
    const auth = await A.login(started!.email, password)
    if (!auth.ok) return auth.code === 'wrong' ? fail('That isn’t the password of your account') : failed(auth)
    ctx = { email: started!.email, password, token: auth.token, replace: started!.replace, oldPassword: started!.password, keys: [] }
    return afterAuth()
  })
}

/** The old Money in Order account's password, when it differs from the shared account's; null to go on without it. */
export async function withOldPassword(password: string | null): Promise<Step> {
  if (!ctx) return fail('Start again')
  if (password === null) ctx.skipOld = true
  else ctx.oldPassword = password
  return guard(afterAuth)
}

/** A recovery key, when the password no longer opens the keys. */
export async function withRecoveryKey(text: string): Promise<Step> {
  const c = ctx
  if (!c) return fail('Start again')
  if (!AK.parseRecovery(text) && !K.parseRecoveryKey(text)) return fail(NOT_A_KEY)
  const asked = c.asked
  c.keys.push(text)
  const step = await guard(afterAuth)
  // Asked the same again: this key opened nothing new.
  if (step.kind === 'recovery' && asked?.kind === 'recovery' && !!step.old === !!asked.old) {
    c.keys.pop()
    return fail(WRONG_KEY)
  }
  return step
}

// ---------------------------------------------------------------- the keys

/** The keys a sign-in ends with: this budget's data key, and the account's master key (null: the password and
 * this device couldn't open it, but this device holds the data key, so it keeps syncing). */
interface Keys {
  dk: Uint8Array
  created: number
  mk: Uint8Array | null
  /** a recovery key to show: the account's, just made (or made earlier and not saved yet) */
  recovery?: string
  /** this sign-in moved Money in Order's keyring from its own recovery key to the account's */
  moved?: boolean
}

const RETRY = Symbol('retry')
const DRAFT = 'mio-recovery-draft'

/**
 * A recovery key just made, kept on this device before the keyring holding it is written: if the sign-in stops
 * right after (a closed tab, no connection), the next one still shows it.
 */
async function keepDraft(email: string, key: string | undefined) {
  await set(DRAFT, key ? { email, key } : undefined)
}

async function draftFor(email: string): Promise<string | null> {
  const d = (await get(DRAFT)) as { email: string; key: string } | undefined
  return d?.email === email ? d.key : null
}

/**
 * Get this budget's keys, making or moving keyrings as needed, until both the account's keyring and this app's
 * are as they should be. `fresh` is the data key to keep when this app has no keyring yet (a new budget, or one
 * moved from an old account); without it, no keyring gives null.
 */
async function settle(c: Ctx, fresh?: { dk: Uint8Array; created: number }): Promise<Keys | Step | null> {
  for (let i = 0; i < 4; i++) {
    const r = await settleOnce(c, fresh)
    if (r !== RETRY) return r
  }
  return fail(CHANGED)
}

async function settleOnce(c: Ctx, fresh?: { dk: Uint8Array; created: number }): Promise<Keys | Step | null | typeof RETRY> {
  const [app, acct] = await Promise.all([A.readKeyring(c.token), A.readAccountRing(c.token)])
  if (!app.ok) return failed(app)
  if (!acct.ok) return failed(acct)
  const held = S.syncConfig()
  const mine = held?.email === c.email ? held : null
  let ar = acct.ring

  // 1. The master key: the password, or this device's copy, or a recovery key.
  let mk: Uint8Array | null = null
  let fixPassword = false
  if (ar) {
    mk = await AK.openWithPassword(ar, c.password)
    if (!mk) {
      const copy = mine?.mk ? AK.unb64(mine.mk) : null
      if (copy && (await AK.keyId(copy)) === ar.id) mk = copy
      for (const key of c.keys) mk ??= await AK.openWithRecovery(ar, key)
      // The password changed (a reset by email, say): it opens the account's keys again from now on.
      fixPassword = !!mk
    }
  }

  // 2. The data key.
  const ring = app.ring
  let dk: Uint8Array | null = null
  let created: number
  if (ring) {
    created = ring.created
    const box = mk && ar ? K.masterWrap(ring, ar.id) : null
    if (box) dk = await K.openMasterWrap(mk!, box)
    if (!dk && K.isKeyring(ring)) dk = await K.unlockWithPassword(ring, c.password)
    if (!dk && mine?.ring === ring.created) dk = K.dkOf(mine.code)
    if (!dk && K.isKeyring(ring)) {
      for (const key of c.keys) {
        const rk = K.parseRecoveryKey(key)
        if (!dk && rk) dk = await K.unlockWithRecovery(ring, rk)
      }
    }
    if (!dk) {
      if (ar && !mk) return ask({ kind: 'recovery' })
      // Opened with the account's keys, but this budget's keyring is still under Money in Order's own from before.
      if (K.isKeyring(ring)) return ask({ kind: 'recovery', old: !!ar })
      return fail('Your synced budget is locked with keys your account no longer has. Sign in on a device that still syncs it')
    }
  } else {
    if (!fresh) return null
    // A new keyring goes under the account's master key, so that has to open first.
    if (ar && !mk) return ask({ kind: 'recovery' })
    dk = fresh.dk
    created = fresh.created
  }
  // The data key opened, but not the account's keys: this device keeps syncing; Settings asks for the recovery key.
  if (ar && !mk) return { dk, created, mk: null }

  // 3. The account's keyring: made by the first app that needs it, or its password wrap renewed.
  let recovery: string | undefined
  if (!ar) {
    const made = await AK.createAccountRing(c.password)
    await keepDraft(c.email, made.recovery)
    const w = await A.writeAccountRing(c.token, made.ring, acct.s)
    if (!w.ok) return failed(w)
    if (!w.written) {
      // Another app or device made it first: use theirs.
      await keepDraft(c.email, undefined)
      return RETRY
    }
    const back = await A.readAccountRing(c.token)
    if (!back.ok) return failed(back)
    if (back.ring?.id !== made.ring.id) return RETRY
    ar = back.ring
    mk = made.mk
    recovery = made.recovery
  } else if (fixPassword) {
    const w = await A.writeAccountRing(c.token, await AK.rewrapAccountPassword(ar, mk!, c.password), acct.s)
    if (!w.ok) return failed(w)
    if (!w.written) return RETRY
  }
  if (!recovery) {
    // A key made earlier and not saved yet is shown again, while it is still the account's.
    const draft = await draftFor(c.email)
    if (draft && (await AK.isCurrentRecovery(ar, draft))) recovery = draft
    else if (draft) await keepDraft(c.email, undefined)
  }

  // 4. This app's keyring under the master key. A keyring from before gets the new wrap next to its old ones
  //    first; they go only once the new one reads back.
  const v1 = !!ring && K.isKeyring(ring)
  if (!ring || !K.isMasterRing(ring) || ring.mkid !== ar.id) {
    let s = app.s
    if (ring && K.isKeyring(ring) && !K.masterWrap(ring, ar.id)) {
      const step1 = { ...ring, mkid: ar.id, mk: await AK.wrapAppKey(mk!, K.APP, dk) }
      const w = await A.writeKeyring(c.token, step1, s)
      if (!w.ok) return failed(w)
      if (!w.written) return RETRY
      const back = await A.readKeyring(c.token)
      if (!back.ok) return failed(back)
      const box = back.ring ? K.masterWrap(back.ring, ar.id) : null
      if (!box || K.hex((await K.openMasterWrap(mk!, box)) ?? new Uint8Array()) !== K.hex(dk)) return RETRY
      s = back.s
    }
    const w = await A.writeKeyring(c.token, await K.masterRing(dk, mk!, ar.id, created), s)
    if (!w.ok) return failed(w)
    if (!w.written) return RETRY
    const back = await A.readKeyring(c.token)
    if (!back.ok) return failed(back)
    const box = back.ring && K.isMasterRing(back.ring) ? K.masterWrap(back.ring, ar.id) : null
    if (!box || K.hex((await K.openMasterWrap(mk!, box)) ?? new Uint8Array()) !== K.hex(dk)) return RETRY
  }
  return { dk, created, mk, recovery, moved: v1 }
}

/** Ask the person, and remember what was asked. */
function ask(step: Step): Step {
  if (ctx) ctx.asked = step
  return step
}

const isStep = (r: Keys | Step | null): r is Step => !!r && 'kind' in r

/** What the sync settings keep of these keys. */
const kept = (k: Keys, token: string): Pick<S.SyncConfig, 'token' | 'ring' | 'pending' | 'mk' | 'replaced'> => ({
  token,
  ring: k.created,
  mk: k.mk ? AK.b64(k.mk) : undefined,
  pending: k.recovery,
  replaced: k.recovery && k.moved ? true : undefined,
})

const done = (k: Keys): Step => ({ kind: 'done', recovery: k.recovery, ...(k.moved && !k.recovery ? { covered: true } : {}) })

// ---------------------------------------------------------------- the steps

async function afterAuth(): Promise<Step> {
  const c = ctx!
  const k = await settle(c)
  if (isStep(k)) return k
  if (k) return joinBudget(k)
  // No keyring: an old Money in Order account's budget moves over, or this device's budget starts the account.
  const old = c.skipOld ? null : await oldAccount(c.email, c.oldPassword ?? c.password)
  if (old?.vault) return migrate(old)
  if (old?.known && !c.oldPassword) return { kind: 'old-password' }
  if (old?.known && c.oldPassword) return fail('That isn’t the password of your old Money in Order account')
  return create()
}

/** Sync the budget of a data key on this device. */
async function joinBudget(k: Keys): Promise<Step> {
  const c = ctx!
  const code = K.codeOf(k.dk)
  const extra = kept(k, c.token)
  const held = S.syncConfig()
  if (held?.code === code) {
    ctx = null
    started = null
    await S.updateAccount({ ...extra, email: c.email })
    void S.syncNow()
    return done(k)
  }
  let why: ReplaceWhy | undefined
  if (held?.email === c.email && !K.dkOf(held.code)) {
    // A device of the same account still on its old secret: when its budget is the one that moved here, its edits
    // merge in. Otherwise the account's budget is another one, and merging would mix two budgets.
    if ((await oldLink(held.code, k.dk)) === 'moved') {
      ctx = null
      started = null
      await S.enableSync(code, c.email, extra)
      return done(k)
    }
    why = 'unrelated'
  }
  ctx = null
  started = null
  const r = await S.join(code, c.email, () => c.replace(why), extra)
  if (r === 'cancelled') return { kind: 'cancelled' }
  if (r === 'error') return fail(OFFLINE)
  // A keyring without a vault (its first upload never finished, on a version from before uploads came first): this
  // device's budget fills it, if the person agrees.
  if (r === 'empty') {
    if (!c.replace('empty')) return { kind: 'cancelled' }
    await S.enableSync(code, c.email, extra)
  }
  return done(k)
}

/**
 * How the old account's vault of a device still on its old secret relates to the budget of `dk`: 'moved' when it
 * moved there (a note pointing at `dk`, or a move that stopped before its note: then the note is written now, so
 * the account's other old devices follow too). Otherwise 'other', once everything this device holds is saved in
 * the old vault (or where it moved to), so that nothing is lost when the account's budget replaces it here.
 */
async function oldLink(secret: string, dk: Uint8Array): Promise<'moved' | 'other'> {
  const oldKeys = await S.derive(secret)
  const res = answered(await S.pullVault(oldKeys.id))
  if (res.status !== 200 && res.status !== 404) throw new Stop(fail(OFFLINE))
  const reply = res.status === 200 ? ((await res.json()) as S.VaultReply) : null
  if (reply?.moved) {
    const to = await K.openMoved(reply.moved, secret)
    if (to && K.hex(to) === K.hex(dk)) return 'moved'
    // Moved to a key the account doesn't hold: this device's edits go there.
    if (to) await saveInto(await K.vaultKeys(to))
    else await saveInto(oldKeys)
    return 'other'
  }
  const remote = reply ? ((await S.openReply(reply, oldKeys.key)) ?? emptyDB()) : emptyDB()
  if (hasNews(emptyDB(), remote) && (await vaultHolds(dk, [remote]))) {
    const note = answered(await api(`/api/vault/${oldKeys.id}/moved`, { method: 'PUT', body: await K.sealMoved(dk, secret) }))
    if (note.ok) return 'moved'
    if (note.status !== 409) throw new Stop(fail(OFFLINE))
    if (K.hex((await movedTo(oldKeys.id, secret)) ?? new Uint8Array()) === K.hex(dk)) return 'moved'
    throw new Stop(fail(CHANGED))
  }
  await saveInto(oldKeys, reply)
  return 'other'
}

/** Save everything this device holds into a vault, merged with what it has. */
async function saveInto(keys: { id: string; key: CryptoKey }, reply?: S.VaultReply | null) {
  if (reply === undefined) {
    const res = answered(await S.pullVault(keys.id))
    if (res.status !== 200 && res.status !== 404) throw new Stop(fail(OFFLINE))
    reply = res.status === 200 ? ((await res.json()) as S.VaultReply) : null
  }
  const remote = reply ? await S.openReply(reply, keys.key) : null
  const put = answered(
    await api(`/api/vault/${keys.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain', 'X-Base-Rev': reply?.rev ?? 'new', 'X-Covers': (reply?.changes ?? []).join(',') },
      body: await S.seal(remote ? merge(getDB(), remote) : getDB(), keys.key),
    }),
  )
  // Written to meanwhile (or moved): start over from what is there now.
  if (put.status === 412 || put.status === 410) throw new Stop(fail(CHANGED))
  if (!put.ok) throw new Stop(fail(OFFLINE))
}

/** The data key an old vault's note points at. */
async function movedTo(id: string, secret: string): Promise<Uint8Array | null> {
  const res = answered(await api(`/api/vault/${id}/moved`))
  return res.ok ? K.openMoved(await res.text(), secret) : null
}

/** Upload a budget as the first snapshot of a new data key's vault; a step when that failed. */
async function uploadNew(dk: Uint8Array, data: DB): Promise<Step | null> {
  const keys = await K.vaultKeys(dk)
  const put = answered(
    await api(`/api/vault/${keys.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain', 'X-Base-Rev': 'new' },
      body: await S.seal(data, keys.key),
    }),
  )
  return put.ok ? null : fail(OFFLINE)
}

/** Remove the vault of a data key no keyring holds (made here, then not used). */
async function dropVault(dk: Uint8Array) {
  const keys = await K.vaultKeys(dk)
  await api(`/api/vault/${keys.id}`, { method: 'DELETE' }).catch(() => {})
}

/**
 * Make `dk`, whose vault was just uploaded, this app's key in the account. Its vault goes again when that
 * doesn't happen: a question for the person, a failure, or another device's key that got there first (returned,
 * to join instead).
 */
async function claim(c: Ctx, dk: Uint8Array): Promise<Keys | Step> {
  const created = Date.now()
  let k: Keys | Step | null
  try {
    k = await settle(c, { dk, created })
  } catch (e) {
    await dropUnclaimed(c, dk, created)
    throw e
  }
  if (k && !isStep(k)) {
    if (K.hex(k.dk) !== K.hex(dk)) await dropVault(dk)
    return k
  }
  await dropUnclaimed(c, dk, created)
  return k ?? fail(OFFLINE)
}

/**
 * A claim that stopped part way: the keyring may name `dk` already (written, then the read-back failed). Its
 * vault goes only when the keyring surely doesn't: none, or another one (each keyring carries when its key was
 * made). When that can't be read, the vault stays: an unused one harms nothing, a keyring without its budget does.
 */
async function dropUnclaimed(c: Ctx, dk: Uint8Array, created: number) {
  const now = await A.readKeyring(c.token).catch(() => null)
  if (!now?.ok) return
  if (now.ring && now.ring.created === created) return
  await dropVault(dk)
}

/**
 * A new data key for this device's budget: the first device of this account in Money in Order. The budget is
 * uploaded and read back before the keyring names the key, so a device that finds the keyring always finds the
 * budget too.
 */
async function create(): Promise<Step> {
  const c = ctx!
  const dk = K.newDataKey()
  const data = getDB()
  const up = await uploadNew(dk, data)
  if (up) return up
  if (!(await vaultHolds(dk, [data]))) {
    await dropVault(dk)
    return fail('Couldn’t upload your budget. Nothing changed. Try again')
  }
  const k = await claim(c, dk)
  if (isStep(k)) return k
  // Another device made one at the same moment: use that one.
  if (K.hex(k.dk) !== K.hex(dk)) return joinBudget(k)
  ctx = null
  started = null
  await S.enableSync(K.codeOf(k.dk), c.email, kept(k, c.token))
  return done(k)
}

// ---------------------------------------------------------------- moving from the old accounts

interface Old {
  /** the old vault's reply, when this password (or the secret this device holds) opens it */
  vault?: S.VaultReply
  secret?: string
  /** an old account exists for this email */
  known: boolean
}

/**
 * The old Money in Order account for this email: its budget if the password (or, with `held`, the secret this
 * device holds) opens it.
 */
async function oldAccount(email: string, password: string, held = true): Promise<Old> {
  const cfg = S.syncConfig()
  const secrets = [...(held && cfg?.email === email && !K.dkOf(cfg.code) ? [cfg.code] : []), await S.legacySecret(email, password)]
  for (const secret of [...new Set(secrets)]) {
    const { id } = await S.derive(secret)
    const res = answered(await S.pullVault(id))
    if (res.status === 200) return { vault: (await res.json()) as S.VaultReply, secret, known: true }
    if (res.status !== 404) throw new Stop(fail(OFFLINE))
  }
  const known = answered(await api(await S.legacyEmailUrl(email), { method: 'HEAD' }))
  if (known.status !== 200 && known.status !== 404) throw new Stop(fail(OFFLINE))
  return { known: known.status === 200 }
}

/** This device is still signed in to the old Money in Order account of this email, and its vault is there. */
async function holdsOld(email: string): Promise<boolean> {
  const cfg = S.syncConfig()
  if (cfg?.email !== email || K.dkOf(cfg.code)) return false
  const res = answered(await S.pullVault((await S.derive(cfg.code)).id))
  if (res.status !== 200 && res.status !== 404) throw new Stop(fail(OFFLINE))
  return res.status === 200
}

/** Everything `have` holds is in `got` too. */
const holds = (got: DB, have: DB) => !hasNews(got, have)

/**
 * Move an old account's budget into a new vault under a new data key, verify it reads back whole, make the key
 * this app's in the account, and only then retire the old vault (a note next to it: the new key, for the old
 * secret; the old data stays). The note never points at a key the account doesn't hold: when another device's key
 * got there first, the old vault stays as it is and this device joins that budget (asking first).
 * Every step can run again after an interruption: a vault that already moved gives back the key it moved to.
 */
async function migrate(old: Old): Promise<Step> {
  const c = ctx!
  const secret = old.secret!
  const oldKeys = await S.derive(secret)
  const remote = (await S.openReply(old.vault!, oldKeys.key)) ?? emptyDB()
  const moved = old.vault!.moved ? await K.openMoved(old.vault!.moved, secret) : null
  const held = S.syncConfig()
  // This device synced that old account (or already followed its move): the same budget, maybe with edits not
  // uploaded yet.
  const same = held?.code === secret || (!!moved && held?.code === K.codeOf(moved))
  if (!same && !c.replace()) return { kind: 'cancelled' }
  const data = same ? merge(getDB(), remote) : remote

  if (moved) {
    // Moved already (here before an interruption, or by another device): the keyring should name that key.
    const k = await settle(c, { dk: moved, created: Date.now() })
    if (isStep(k)) return k
    if (!k) return fail(OFFLINE)
    if (K.hex(k.dk) !== K.hex(moved)) return joinBudget(k)
    return finishMove(k, same, data, remote)
  }

  const dk = K.newDataKey()
  const up = await uploadNew(dk, data)
  if (up) return up
  // Read it back: the old vault is retired only once the new one holds everything.
  if (!(await vaultHolds(dk, [remote, data]))) {
    await dropVault(dk)
    return fail('Couldn’t move your budget safely. Nothing changed. Try again')
  }
  // The keyring first: the account's other old devices follow the note, so it may only point at the account's key.
  const k = await claim(c, dk)
  if (isStep(k)) return k
  if (K.hex(k.dk) !== K.hex(dk)) return joinBudget(k)
  const note = answered(await api(`/api/vault/${oldKeys.id}/moved`, { method: 'PUT', body: await K.sealMoved(dk, secret) }))
  if (note.status === 409) {
    // Another device (a version from before the keyring came first) moved it meanwhile: the account holds this
    // device's key, so its budget is the account's; the old devices follow the other note.
    const other = await movedTo(oldKeys.id, secret)
    if (!other || K.hex(other) !== K.hex(dk)) console.error('the old budget moved to another key too')
  } else if (!note.ok) {
    // The keyring names the new budget already; signing in again finishes the move (see oldLink).
    return fail(OFFLINE)
  }
  return finishMove(k, same, data, remote)
}

async function finishMove(k: Keys, same: boolean, data: DB, remote: DB): Promise<Step> {
  const c = ctx!
  if (same) replaceDB(data)
  else swapDB(data)
  await persistNow()
  ctx = null
  started = null
  await S.enableSync(K.codeOf(k.dk), c.email, kept(k, c.token))
  // The budget as this device now syncs it holds everything the old account had.
  if (!(await vaultHolds(k.dk, [remote]))) console.error('moved budget is missing records')
  return done(k)
}

/** The vault of a data key holds every record of each of these budgets. */
async function vaultHolds(dk: Uint8Array, budgets: DB[]): Promise<boolean> {
  const keys = await K.vaultKeys(dk)
  const res = answered(await S.pullVault(keys.id))
  if (res.status !== 200) return false
  const got = await S.openReply((await res.json()) as S.VaultReply, keys.key)
  return !!got && budgets.every((b) => holds(got, b))
}

// ---------------------------------------------------------------- signed in

export type KeyStep =
  | { kind: 'done'; recovery?: string; covered?: boolean }
  | { kind: 'password' }
  | { kind: 'recovery'; old?: boolean }
  | { kind: 'fail'; message: string }

/**
 * Put this device on the account's keys (its master key): a device signed in before the account had one, or since
 * the password changed. Needs the password; after a reset by email also the recovery key. May make the account's
 * recovery key (shown as `recovery`), when no app has made one yet.
 */
export async function switchToAccountKeys(password: string, recovery?: string): Promise<KeyStep> {
  const held = S.syncConfig()
  const dk = K.dkOf(held?.code)
  if (!held?.email || !dk) return { kind: 'fail', message: 'Sign in first' }
  if (recovery !== undefined && !AK.parseRecovery(recovery) && !K.parseRecoveryKey(recovery)) return { kind: 'fail', message: NOT_A_KEY }
  try {
    const auth = await A.login(held.email, password)
    if (!auth.ok) return { kind: 'fail', message: auth.code === 'wrong' ? 'That password isn’t right' : auth.message }
    const c: Ctx = { email: held.email, password, token: auth.token, replace: () => true, keys: recovery ? [recovery] : [] }
    // A device that moved from an old account on its own, before any keyring: its budget's keyring is made now.
    const k = await settle(c, { dk, created: held.ring ?? Date.now() })
    if (isStep(k)) {
      if (k.kind === 'recovery') return recovery ? { kind: 'fail', message: WRONG_KEY } : { kind: 'recovery', old: k.old }
      return k.kind === 'fail' ? k : { kind: 'fail', message: OFFLINE }
    }
    if (!k || K.hex(k.dk) !== K.hex(dk)) return { kind: 'fail', message: 'This device’s budget isn’t the one in your account. Sign out and sign in again' }
    if (!k.mk) return recovery ? { kind: 'fail', message: WRONG_KEY } : { kind: 'recovery' }
    await S.updateAccount(kept(k, auth.token))
    return { kind: 'done', recovery: k.recovery, ...(k.moved && !k.recovery ? { covered: true } : {}) }
  } catch (e) {
    console.error(e)
    return { kind: 'fail', message: OFFLINE }
  }
}

/**
 * A new recovery key for the account (the old one stops working, in every app). Needs the account's master key on
 * this device and a session; without them, `password` (and maybe a recovery key) gets them first.
 */
export async function replaceRecoveryKey(password?: string, recovery?: string): Promise<KeyStep> {
  let held = S.syncConfig()
  if (!held?.email || !K.dkOf(held.code)) return { kind: 'fail', message: 'Sign in first' }
  if (!held.mk || !held.token || password !== undefined) {
    if (password === undefined) return { kind: 'password' }
    const r = await switchToAccountKeys(password, recovery)
    // The account had no recovery key yet: the one just made is the new one.
    if (r.kind !== 'done' || r.recovery) return r
    held = S.syncConfig()!
  }
  try {
    const acct = await A.readAccountRing(held.token!)
    if (!acct.ok) return acct.code === 'signed_out' && password === undefined ? { kind: 'password' } : { kind: 'fail', message: acct.message }
    const mk = AK.unb64(held.mk!)
    if (!acct.ring || acct.ring.id !== (await AK.keyId(mk))) return { kind: 'fail', message: 'Your account’s keys changed on another device. Sign out and sign in again' }
    const next = await AK.newAccountRecovery(acct.ring, mk)
    await keepDraft(held.email!, next.recovery)
    const w = await A.writeAccountRing(held.token!, next.ring, acct.s)
    if (!w.ok) return { kind: 'fail', message: w.message }
    if (!w.written) {
      await keepDraft(held.email!, undefined)
      return { kind: 'fail', message: 'Your account changed on another device just now. Try again' }
    }
    await S.updateAccount({ pending: next.recovery, replaced: undefined })
    return { kind: 'done', recovery: next.recovery }
  } catch (e) {
    console.error(e)
    return { kind: 'fail', message: OFFLINE }
  }
}

/** The person saved the recovery key: stop showing it. */
export async function recoverySaved() {
  await keepDraft('', undefined)
  await S.updateAccount({ pending: undefined, replaced: undefined })
}

/** Sign out on this device: the session and the keys are forgotten, the budget stays. */
export async function signOut() {
  const token = S.syncConfig()?.token
  await S.disableSync()
  // A recovery key not saved yet goes too: it is not left on a device that is signed out.
  await keepDraft('', undefined)
  if (token) await A.logout(token).catch(() => {})
}
