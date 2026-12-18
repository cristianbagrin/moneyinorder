import { existsSync, readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'
import worker, { type Env } from '../worker/index'
import { clean, isSitePath, PAGES } from '../worker/site'
import { bucket, objects } from './fake-r2'

// The website on the app's address (worker/site.ts): who gets the website and who the app at "/", the pages, and the
// editor that only Chris ever sees. HTMLRewriter (putting saved words into pages) exists only in Workers; `npm run serve` shows it.

const ORIGIN = 'https://moneyinorder.cristianbagrin.com'
const pub = (p: string) => new URL('../public' + p, import.meta.url)
/** Workers Static Assets over public/: /site/guide is site/guide.html, an unknown address is 404.html with a 404. */
const ASSETS = {
  async fetch(req: Request) {
    const path = new URL(req.url).pathname
    for (const f of [path, path + '.html']) {
      if (f !== '/' && existsSync(pub(f)) && !f.endsWith('/')) return new Response(readFileSync(pub(f)), { status: 200 })
    }
    if (path === '/') return new Response('the app')
    if (path === '/sw.js') return new Response('the service worker') // made by the build
    return new Response(readFileSync(pub('/404.html')), { status: 404 })
  },
}
const TOKEN = 'session-of-chris'
const signedOut: string[] = []
const ACCOUNTS = {
  async redeem(ticket: string, site: string) {
    return ticket === 'good' && site === 'moneyinorder.cristianbagrin.com' ? { token: TOKEN } : null
  },
  async check(token: string) {
    return token === TOKEN ? { email: 'chris@example.com' } : null
  },
  async signOut(token: string) {
    signedOut.push(token)
    return true
  },
}
const always = { async limit() { return { success: true } } }
const env: Env = { ASSETS, DATA: bucket, VAULT_RATE_LIMITER: always, ACCOUNT_RATE_LIMITER: always, ACCOUNTS }
const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(ORIGIN + path, init), env)
const asChris = (path: string, init: RequestInit = {}) =>
  call(path, { ...init, headers: { Cookie: `__Host-edit=${TOKEN}`, Origin: ORIGIN, ...init.headers } })
const save = (changes: Record<string, unknown>) => asChris('/api/copy', { method: 'POST', body: JSON.stringify({ changes }) })
const ordinary404 = readFileSync(pub('/404.html'), 'utf8')

beforeEach(() => objects.clear())

describe('the website', () => {
  it('shows a new visitor the website at "/", and someone who has opened the app the app', async () => {
    const first = await call('/')
    expect(await first.text()).toContain('Give every <mark>dollar</mark> a job')
    expect(first.headers.get('Vary')).toBe('Cookie')
    const app = await call('/', { headers: { Cookie: 'theme=x; mio=app' } })
    expect(await app.text()).toBe('the app')
    expect(app.headers.get('Set-Cookie')).toMatch(/^mio=app;.*Max-Age=34560000/)
  })

  it("always gives the service worker the app as /index.html, even without the cookie (an installed app updating)", async () => {
    const res = await call('/index.html')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('the app')
    expect(res.headers.get('Set-Cookie')).toMatch(/^mio=app;/)
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex')
  })

  it('opens the app from any "Open the app" button, and keeps it open while the app is in use', async () => {
    const res = await call('/app')
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/')
    expect(res.headers.get('Set-Cookie')).toMatch(/^mio=app; Path=\/;.*Secure/)
    expect((await call('/sw.js')).headers.get('Set-Cookie')).toMatch(/^mio=app;/)
  })

  it('serves each page at its own address, and nowhere else', async () => {
    for (const path of ['/guide', '/privacy', '/whats-new']) {
      const res = await call(path)
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'self'")
      expect(await res.text()).toContain(`<link rel="canonical" href="${ORIGIN}${path}">`)
    }
    expect((await call('/guide/')).headers.get('Location')).toBe(ORIGIN + '/guide')
    expect((await call('/site/guide.html')).status).toBe(404)
    expect((await call('/site/edit.js')).status).toBe(404)
    expect((await call('/site/site.css')).status).toBe(200)
  })

  it('links every page to the others and to the app, and opens other sites in a new tab', () => {
    for (const file of Object.values(PAGES)) {
      const html = readFileSync(pub(`/site/${file}.html`), 'utf8')
      expect(html).toContain('href="/app"')
      expect(html).toMatch(/<title>[^<]*Money in Order[^<]*<\/title>/)
      for (const a of html.match(/<a [^>]*href="https?:[^"]*"[^>]*>/g) ?? []) expect(a).toContain('target="_blank"')
      // every name is used for one thing per page only (a name may repeat across pages: the top bar and footer)
      const names = [...html.matchAll(/ data-k="([^"]+)"/g)].map((m) => m[1])
      expect(new Set(names).size).toBe(names.length)
    }
  })

  it('keeps wrangler.jsonc, the service worker and isSitePath() in step', () => {
    const conf = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')
    const first = JSON.parse(conf.match(/"run_worker_first": (\[[^\]]*\])/)![1]) as string[]
    for (const p of first) expect(isSitePath(p.replace('*', 'x')) || p === '/api/*').toBe(true)
    for (const p of ['/', '/app', '/sw.js', '/guide', '/privacy', '/whats-new', '/edit', '/edit/guide', '/edit.js', '/copy.json', '/site/x'])
      expect(first.some((f) => f === p || (f.endsWith('*') && p.startsWith(f.slice(0, -1))))).toBe(true)
    const vite = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8')
    for (const p of ['app', 'guide', 'privacy', 'whats-new', 'edit', 'site']) expect(vite).toContain(p)
  })
})

describe('editing the words', () => {
  it('is the ordinary 404 to anyone but Chris, with no sign-in', async () => {
    for (const path of ['/edit', '/edit/guide', '/edit.js', '/copy.json', '/api/copy', '/api/edit/me']) {
      const res = await call(path)
      expect(res.status).toBe(404)
      expect(await res.text()).toBe(ordinary404)
    }
    expect((await call('/edit?t=bad')).status).toBe(404)
    expect((await call('/edit', { headers: { Cookie: '__Host-edit=someone-else' } })).status).toBe(404)
    expect((await call('/api/copy', { method: 'POST', body: '{}' })).status).toBe(404)
  })

  it('trades the one-time ticket from his account page for a session cookie', async () => {
    const res = await call('/edit/guide?t=good')
    expect(res.status).toBe(303)
    expect(res.headers.get('Location')).toBe(ORIGIN + '/edit/guide')
    expect(res.headers.get('Set-Cookie')).toMatch(/^__Host-edit=session-of-chris; Path=\/;.*HttpOnly; Secure; SameSite=Strict/)
    const page = await asChris('/edit/guide')
    expect(page.status).toBe(200)
    expect(page.headers.get('Cache-Control')).toBe('no-store')
    expect((await asChris('/edit.js')).status).toBe(200)
    expect((await asChris('/edit/nothing')).status).toBe(404)
  })

  it('lists every editable name and page', async () => {
    const conf = await (await asChris('/copy.json')).json()
    expect(conf.mode).toBe('rich')
    expect(conf.keys).toEqual(expect.arrayContaining(['home.h1', 'guide.h1', 'privacy.h1', 'new.h1', 'nav.open', 'home.points']))
    expect(conf.pages.map((p: string[]) => p[1])).toEqual(['/', '/guide', '/privacy', '/whats-new'])
  })

  it('saves changes and removals, only for names on the pages, cleaned, and undoes the last save', async () => {
    expect((await save({ 'home.h1': 'Every <b>dollar</b><script>x()</script> <img src=x onerror=alert(1)>', 'no.such': 'x', '-home.points': true })).status).toBe(200)
    let over = await (await asChris('/api/copy')).json()
    expect(over).toEqual({ 'home.h1': 'Every <b>dollar</b>x() <img src=x >', '-home.points': true })
    expect((await asChris('/api/edit/me')).headers.get('Content-Type')).toContain('json')
    expect((await (await asChris('/api/edit/me')).json()).saves).toBe(1)
    await save({ 'home.h1': 'Second', '-home.points': null })
    expect(await (await asChris('/api/copy')).json()).toEqual({ 'home.h1': 'Second' })
    expect((await asChris('/api/edit/undo', { method: 'POST' })).status).toBe(200)
    over = await (await asChris('/api/copy')).json()
    expect(over['home.h1']).toContain('Every')
    expect(over['-home.points']).toBe(true)
  })

  it('takes changes only from its own pages, and ends the session on Done', async () => {
    expect((await asChris('/api/copy', { method: 'POST', body: '{}', headers: { Origin: 'https://evil.example' } })).status).toBe(403)
    const out = await asChris('/api/edit/logout', { method: 'POST' })
    expect(out.headers.get('Set-Cookie')).toMatch(/^__Host-edit=; .*Max-Age=0/)
    expect(signedOut).toContain(TOKEN)
  })

  it('cleans what would run as a script, however it is spelled', () => {
    expect(clean('<a href="jav&#x61;script:x()">a</a>')).toBe('<a >a</a>')
    expect(clean('<a href="https://x.com" target="_blank">a</a>')).toBe('<a href="https://x.com" target="_blank">a</a>')
    expect(clean('<svg onload=x()>')).toBe('')
  })
})
