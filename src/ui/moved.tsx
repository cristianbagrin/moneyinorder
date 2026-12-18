import { useEffect, useState } from 'preact/hooks'
import { localSave, onLocalSave } from '../lib/persist'
import { useSync } from './hooks'

/** Where the app lives now. Browser data doesn't follow a new address: the budget comes along by signing in there. */
export const NEW_HOME = 'https://moneyinorder.cristianbagrin.com'

/** True on the old Netlify address (and its previews), where the app no longer belongs. */
export function onOldAddress(host = location.hostname): boolean {
  return host === 'netlify.app' || host.endsWith('.netlify.app')
}

/** On the old address: says the app moved, and what this device still has to do before leaving. */
export function Moved() {
  const sync = useSync()
  if (!onOldAddress()) return null
  const step = !sync.email
    ? 'First sign in under Settings → Sync, so your budget comes along.'
    : sync.dirty || sync.state === 'syncing' || sync.state === 'error' || sync.state === 'offline'
      ? 'Wait until Settings → Sync says Synced, then move.'
      : 'Everything here is synced. Sign in there with the same email and password.'
  return (
    <div class="moved" role="status">
      <b>
        Money in Order moved to <a href={NEW_HOME}>{NEW_HOME.replace('https://', '')}</a>
      </b>
      <span>{step}</span>
    </div>
  )
}

/**
 * Edits that can't be saved on this device (IndexedDB failing: storage full, or Safari's private browsing) live only in
 * this tab until it works again. Say so while it lasts, so nobody closes the tab thinking they're kept.
 */
export function NotSaved() {
  const [state, setState] = useState(localSave())
  const sync = useSync()
  useEffect(() => onLocalSave(() => setState(localSave())), [])
  if (state !== 'failing') return null
  return (
    <div class="moved" role="alert">
      <b>Not saved on this device</b>
      <span>{sync.email ? 'Keep this tab open until it’s synced, or free up some storage.' : 'Keep this tab open, or free up some storage.'}</span>
    </div>
  )
}
