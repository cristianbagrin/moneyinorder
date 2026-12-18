import './styles.css'
import { render } from 'preact'
import { registerSW } from 'virtual:pwa-register'
import { App } from './App'
import { loadDB, startPersistence } from './lib/persist'
import { refreshRates } from './lib/rates'
import { replaceDB } from './lib/store'
import { initSync, syncIdle } from './lib/sync'
import { letGoOnTapAway, wholeNumbers } from './ui/kit'

let refreshing: Promise<unknown> | null = null

/** Refresh rates once the sync has merged, so the refresh starts from the newest settings (it only fetches when they're old). */
function refreshAfter(synced: Promise<unknown>) {
  refreshing ??= Promise.race([synced, new Promise((r) => setTimeout(r, 10_000))])
    .then(() => refreshRates())
    .catch(() => {})
    .finally(() => (refreshing = null))
}

/** The budget stored here couldn't be read: show nothing over it (writing an empty budget would replace it). */
function cantOpen() {
  const app = document.getElementById('app')!
  app.replaceChildren()
  const box = document.createElement('div')
  box.style.cssText = 'padding:3rem 1.5rem;text-align:center;font:inherit'
  const p = document.createElement('p')
  p.textContent = 'Couldn’t open your data on this device.'
  const b = document.createElement('button')
  b.type = 'button'
  b.textContent = 'Retry'
  b.className = 'btn'
  b.addEventListener('click', () => location.reload())
  box.append(p, b)
  app.append(box)
}

async function boot() {
  let loaded: Awaited<ReturnType<typeof loadDB>>
  try {
    loaded = await loadDB()
  } catch {
    return cantOpen()
  }
  const { db, replayed } = loaded
  if (db) replaceDB(db)
  startPersistence({ replayed })

  render(<App />, document.getElementById('app')!)
  letGoOnTapAway()
  wholeNumbers()
  refreshAfter(initSync({ dirty: replayed }))
  // A PWA resumed after a day in the background keeps running: check the rates again when it comes back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshAfter(syncIdle())
  })
  registerSW({ immediate: true })
}

void boot()
