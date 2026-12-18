import type { Bucket } from './bucket'

// The website (public/site/): what Money in Order is, How it works, Privacy and What's new, on the app's own address.
//
// Who gets what at "/": a new visitor (and every search engine) gets the website's home; someone who has opened the app
// gets the app. Opening the app (/app, every "Open the app" button) leaves a cookie, `mio=app`, and the app's own
// update check (/sw.js, fetched by the browser whenever the app opens) renews it, so it doesn't run out while the app is in
// use. Once the app is installed its service worker answers "/" itself, from the device, and never asks here; the website's
// addresses are on its navigateFallbackDenylist (vite.config.ts) so they always come from here.
//
// Editing (/edit), as on cristianbagrin.com (its site/bundle.py) and Chinese Brain: every piece of text carries
// data-k="name" and every removable block data-r="name". Saved edits live in the R2 bucket under site/copy
// ({"name": "new words", "-name": true}), the last 30 saves before them under site/copy-history. They are put into every
// page as it is served, with HTMLRewriter. To anyone but Chris every editor address is the ordinary 404, and there is no
// sign-in here: his account page (account.cristianbagrin.com, "Edit the words") sends him to /edit?t=<one-time ticket>,
// which the chinesebrain Worker's Editors entrypoint (the ACCOUNTS service binding) trades for a session of his account,
// kept in a cookie no script reads, sent only to this site.

/** The chinesebrain Worker's `Editors` entrypoint. */
export interface Editors {
  redeem(ticket: string, site: string): Promise<{ token?: string } | null>
  check(token: string): Promise<{ email: string } | null>
  signOut(token: string): Promise<unknown>
}

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export interface SiteEnv {
  ASSETS: { fetch(req: Request): Promise<Response> }
  DATA: Bucket
  ACCOUNTS?: Editors
  EDIT_LIMIT?: RateLimiter
}

// Cloudflare's streaming HTML rewriter (a global in Workers). Typed here because the project's TypeScript setup is the app's.
interface RewrittenElement {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  remove(): void
  setInnerContent(content: string, options?: { html: boolean }): void
  prepend(content: string, options?: { html: boolean }): void
  append(content: string, options?: { html: boolean }): void
}
interface Rewriter {
  on(selector: string, handlers: { element(el: RewrittenElement): void }): Rewriter
  transform(res: Response): Response
}
declare const HTMLRewriter: { new (): Rewriter } | undefined

/** The website's pages: address -> file in dist/site/. */
export const PAGES: Record<string, string> = { '/': 'home', '/guide': 'guide', '/privacy': 'privacy', '/whats-new': 'whats-new' }
/** For the editor's page picker (copy.json). */
const PAGE_NAMES: [string, string][] = [['Home', '/'], ['How it works', '/guide'], ['Privacy', '/privacy'], ["What's new", '/whats-new']]

/** Every address the Worker answers for the website (also wrangler.jsonc's run_worker_first and the service worker's denylist). */
export function isSitePath(path: string): boolean {
  return path === '/' || path === '/app' || path === '/sw.js' || path === '/index.html' || path in PAGES || /\/$/.test(path) && path.slice(0, -1) in PAGES ||
    path.startsWith('/site/') || isEditPath(path)
}

export const isEditPath = (p: string) =>
  p === '/edit' || p.startsWith('/edit/') || p === '/edit.js' || p === '/copy.json' || p === '/api/copy' || p.startsWith('/api/edit/')

const APP_COOKIE = 'mio=app; Path=/; Max-Age=34560000; Secure; SameSite=Lax' // 400 days, the most a browser keeps one
const usesApp = (req: Request) => /(?:^|;\s*)mio=app(?:;|$)/.test(req.headers.get('Cookie') ?? '')

/** public/_headers gives the static files these; the pages served from here get them too. */
export const PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"

function asset(env: SiteEnv, req: Request, path: string): Promise<Response> {
  // no conditional headers: an answer of "not modified" would leave the page empty
  return env.ASSETS.fetch(new Request(new URL(path, req.url), { method: req.method === 'HEAD' ? 'HEAD' : 'GET' }))
}

/** The ordinary 404, exactly as for any address that doesn't exist. */
async function notFound(env: SiteEnv, req: Request): Promise<Response> {
  const res = await asset(env, req, '/404')
  return new Response(req.method === 'HEAD' ? null : res.body, { status: 404, headers: pageHeaders(res, 'no-store') })
}

function pageHeaders(from: Response, cache: string): Headers {
  const h = new Headers({ 'Content-Type': from.headers.get('Content-Type') ?? 'text/html; charset=utf-8', 'Cache-Control': cache })
  h.set('Content-Security-Policy', PAGE_CSP)
  h.set('X-Content-Type-Options', 'nosniff')
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin')
  h.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  return h
}

// ---- the saved edits ----

const COPY = 'site/copy'
const HISTORY = 'site/copy-history'
type Copy = Record<string, string | true>
type Save = { at: number; who: string; over: Copy }

// A visitor's page reads the saved edits at most once a minute per Worker instance; the editor always reads the latest.
let cached: { at: number; over: Copy } | null = null
async function overrides(env: SiteEnv, fresh: boolean): Promise<Copy> {
  if (!fresh && cached && Date.now() - cached.at < 60_000) return cached.over
  const obj = await env.DATA.get(COPY)
  const over = obj ? (JSON.parse(await obj.text()) as Copy) : {}
  cached = { at: Date.now(), over }
  return over
}
async function history(env: SiteEnv): Promise<Save[]> {
  const obj = await env.DATA.get(HISTORY)
  return obj ? (JSON.parse(await obj.text()) as Save[]) : []
}
async function store(env: SiteEnv, over: Copy, hist: Save[]) {
  await env.DATA.put(HISTORY, JSON.stringify(hist.slice(-30)))
  await env.DATA.put(COPY, JSON.stringify(over))
  cached = { at: Date.now(), over }
}

/** Every editable name on the website's pages, read from the built pages themselves. */
async function editableNames(env: SiteEnv, req: Request): Promise<string[]> {
  const names = new Set<string>()
  for (const file of Object.values(PAGES)) {
    const html = await (await asset(env, req, `/site/${file}`)).text()
    for (const m of html.matchAll(/ data-[kr]="([^"]+)"/g)) names.add(m[1])
  }
  return [...names].sort()
}

// Tags that run or load things go, every on…= handler goes, and so does any link or source that would run as a script,
// however it's spelled (the same cleaning as cristianbagrin.com's).
export function clean(s: string): string {
  const unsafe = (v: string) =>
    /^(javascript|vbscript|data):/i.test(
      String(v)
        .replace(/^["']|["']$/g, '')
        .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
        .replace(/&#(\d+);?/g, (_, d) => String.fromCharCode(+d))
        .replace(/&(colon|tab|newline);/gi, (_, n: string) => ({ colon: ':', tab: '', newline: '' })[n.toLowerCase() as 'colon'])
        .replace(/[\s\u0000-\u001f]+/g, ''),
    )
  return String(s)
    .replace(/<\s*\/?\s*(script|style|iframe|frame|frameset|object|embed|form|input|button|textarea|select|meta|link|base|svg|math|template|noscript)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi, '')
    .replace(/<[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/gi, (tag) =>
      tag
        .replace(/[\s/"']on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, ' ')
        .replace(/([\s/"'])(href|src|action|formaction|xlink:href|srcdoc)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, (m, pre: string, k: string, v: string) =>
          k.toLowerCase() === 'srcdoc' || unsafe(v) ? pre : m,
        ),
    )
}

function withCopy(res: Response, over: Copy, edit: boolean): Response {
  if (typeof HTMLRewriter === 'undefined') return res // only in tests: Workers always have it
  const has = (k: string) => Object.prototype.hasOwnProperty.call(over, k)
  let rw = new HTMLRewriter().on('[data-k],[data-r]', {
    element(el) {
      for (const a of ['data-r', 'data-k']) {
        const k = el.getAttribute(a)
        if (k && over['-' + k]) {
          if (edit) el.setAttribute('data-gone', '')
          else return el.remove()
        }
      }
      const k = el.getAttribute('data-k')
      if (k && has(k) && typeof over[k] === 'string') el.setInnerContent(over[k] as string, { html: true })
    },
  })
  if (edit)
    rw = rw
      .on('html', { element: (el) => el.setAttribute('data-edit', '') })
      .on('title', { element: (el) => el.prepend('Edit · ') })
      .on('head', { element: (el) => el.append('<meta name="robots" content="noindex">', { html: true }) })
      .on('body', { element: (el) => el.append('<script src="/edit.js" defer></script>', { html: true }) })
  return rw.transform(res)
}

const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra } })

const SESSION = '__Host-edit'
const session = (req: Request) => decodeURIComponent((req.headers.get('Cookie') ?? '').match(/(?:^|;\s*)__Host-edit=([^;]+)/)?.[1] ?? '')
const sessionCookie = (token: string, days: number) =>
  `${SESSION}=${encodeURIComponent(token)}; Path=/; Max-Age=${days * 86_400}; HttpOnly; Secure; SameSite=Strict`

async function editor(req: Request, env: SiteEnv): Promise<{ email: string } | null> {
  const t = session(req)
  if (!t || !env.ACCOUNTS) return null
  try {
    return await env.ACCOUNTS.check(t)
  } catch {
    return null
  }
}

async function copyApi(req: Request, env: SiteEnv, path: string, me: { email: string }): Promise<Response> {
  if (path === '/api/copy' && req.method === 'GET') return json(await overrides(env, true))
  if (path === '/api/edit/me' && req.method === 'GET') return json({ email: me.email, saves: (await history(env)).length })
  if (req.method !== 'POST') return json({ error: 'use GET or POST' }, 405)
  if (req.headers.get('Origin') !== new URL(req.url).origin) return json({ error: 'not from this site' }, 403)
  if (env.EDIT_LIMIT) {
    const { success } = await env.EDIT_LIMIT.limit({ key: req.headers.get('CF-Connecting-IP') ?? 'local' })
    if (!success) return json({ error: 'Too many saves. Wait a minute.' }, 429)
  }
  if (path === '/api/edit/logout') {
    await env.ACCOUNTS?.signOut(session(req))
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) })
  }
  const hist = await history(env)
  if (path === '/api/edit/undo') {
    const last = hist.pop()
    if (!last) return json({ error: 'Nothing to undo.' }, 400)
    await store(env, last.over, hist)
    return json({ ok: true })
  }
  if (path !== '/api/copy') return json({ error: 'not found' }, 404)
  let data: { changes?: Record<string, string | boolean | null> }
  try {
    data = await req.json()
  } catch {
    return json({ error: 'not JSON' }, 400)
  }
  const known = new Set(await editableNames(env, req))
  // read strictly: saving on top of "nothing" because storage couldn't be read would wipe every earlier edit
  const over = await overrides(env, true)
  // every save keeps the words it replaced, so Undo last save can put them back
  hist.push({ at: Date.now(), who: me.email, over: structuredClone(over) })
  for (const [name, v] of Object.entries(data?.changes ?? {})) {
    const gone = name.startsWith('-')
    const k = gone ? name.slice(1) : name
    if (!known.has(k)) continue
    if (v === null || v === false) delete over[name]
    else if (gone) over[name] = true
    else if (typeof v === 'string' && v.length <= 8000) over[name] = clean(v)
  }
  await store(env, over, hist)
  return json({ ok: true, edited: Object.keys(over).length })
}

/** A page of the website, with the saved edits in it (and the editor, at /edit). */
async function page(req: Request, env: SiteEnv, path: string, edit: boolean, extra?: Headers): Promise<Response> {
  const res = await asset(env, req, `/site/${PAGES[path]}`)
  if (!res.ok) return notFound(env, req)
  const h = pageHeaders(res, edit ? 'no-store' : 'no-cache')
  h.set('Vary', 'Cookie')
  extra?.forEach((v, k) => h.append(k, v))
  if (req.method === 'HEAD') return new Response(null, { headers: h })
  let over: Copy = {}
  try {
    over = await overrides(env, edit)
  } catch {
    if (edit) return new Response('Couldn’t reach the saved words just now. Try again in a minute.', { status: 503 })
  }
  return withCopy(new Response(res.body, { headers: h }), over, edit)
}

/** Answers an address isSitePath() said is the website's. */
export async function site(req: Request, env: SiteEnv): Promise<Response> {
  const url = new URL(req.url)
  let path = url.pathname

  if (isEditPath(path)) {
    // the link from his account page: a session for this site, then the editor without the ticket in the address
    const t = url.searchParams.get('t')
    if (t && env.ACCOUNTS && (path === '/edit' || path.startsWith('/edit/'))) {
      const s = await env.ACCOUNTS.redeem(t, url.hostname).catch(() => null) // account service down: the 404, as for a bad ticket
      if (s?.token) return new Response(null, { status: 303, headers: { Location: url.origin + url.pathname, 'Set-Cookie': sessionCookie(s.token, 30), 'Cache-Control': 'no-store' } })
    }
    const me = await editor(req, env)
    if (!me) return notFound(env, req) // to anyone else: the ordinary 404
    if (path === '/api/copy' || path.startsWith('/api/edit/'))
      return copyApi(req, env, path, me).catch(() => json({ error: 'Couldn’t reach the saved words just now. Nothing was changed. Try again in a minute.' }, 503))
    if (path === '/edit.js') {
      const res = await asset(env, req, '/site/edit.js')
      return new Response(res.body, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' } })
    }
    if (path === '/copy.json') return json({ mode: 'rich', keys: await editableNames(env, req), pages: PAGE_NAMES })
    const target = path.slice(5) || '/'
    if (!(target in PAGES)) return notFound(env, req)
    return page(req, env, target, true)
  }

  if (path === '/app') {
    // Open the app: from now on this address is the app. The hash (#/plan) stays on through the redirect.
    return new Response(null, { status: 302, headers: { Location: '/', 'Set-Cookie': APP_COOKIE, 'Cache-Control': 'no-store' } })
  }
  if (path === '/sw.js') {
    const res = await env.ASSETS.fetch(req)
    const out = new Response(res.body, res)
    if (res.ok) out.headers.append('Set-Cookie', APP_COOKIE)
    return out
  }
  if (path === '/index.html') {
    // The service worker keeps the app as index.html. Its copy must always be the app, whatever cookies the browser
    // sends while it updates: without this, /index.html redirects to "/", which is the website for anyone without the
    // cookie, and an installed app could open on the website.
    const res = await env.ASSETS.fetch(new Request(new URL('/', req.url), { method: req.method === 'HEAD' ? 'HEAD' : 'GET' }))
    const out = new Response(res.body, res)
    out.headers.set('Cache-Control', 'no-cache')
    out.headers.set('X-Robots-Tag', 'noindex')
    if (res.ok) out.headers.append('Set-Cookie', APP_COOKIE)
    return out
  }
  if (path === '/' && usesApp(req)) {
    const res = await env.ASSETS.fetch(req)
    const out = new Response(res.body, res)
    out.headers.set('Vary', 'Cookie')
    out.headers.set('Cache-Control', 'no-cache')
    out.headers.append('Set-Cookie', APP_COOKIE)
    return out
  }
  if (path.startsWith('/site/')) {
    // the pages' pictures, styles and font; the pages themselves only at their own addresses, the editor only at /edit.js
    if (/\.(html|js)$/.test(path)) return notFound(env, req)
    return env.ASSETS.fetch(req)
  }
  if (path !== '/' && path.endsWith('/')) path = path.slice(0, -1)
  if (path !== url.pathname) return Response.redirect(url.origin + path + url.search, 301)
  if (!(path in PAGES)) return notFound(env, req)
  return page(req, env, path, false)
}
