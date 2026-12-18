/* Photographs the real app for the website's pages (public/site/img/*.webp), so the pages show it instead of describing it.
     npm run serve &   then   node scripts/site-shots.cjs
   Needs Playwright. A made-up month in dollars is typed in through the screens themselves, as a new visitor would, in a
   browser that is thrown away at the end: nothing real is in the pictures and nothing is saved anywhere.
   Run it again when a screen's look changes. */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const APP = process.env.MIO_APP || 'http://localhost:4174';
const OUT = path.join(__dirname, '..', 'public', 'site', 'img');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, locale: 'en-US', timezoneId: 'America/New_York', hasTouch: false });
  const p = await ctx.newPage();
  await p.route(/currency-api|jsdelivr/, r => r.abort()); // one currency: no rates needed
  // the sample month is December 2026, whatever today is: the page's clock is moved to the day being logged
  // (only Date; timers run as usual, so the app saves as it always does)
  await p.addInitScript(() => {
    const at = sessionStorage.getItem('shot-day');
    if (!at) return;
    const shift = new Date(at).getTime() - Date.now(), Real = Date;
    globalThis.Date = class extends Real {
      constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); }
      static now() { return Real.now() + shift; }
    };
  });
  const day = async d => {
    await p.evaluate(at => sessionStorage.setItem('shot-day', at), `2026-12-${String(d).padStart(2, '0')}T12:00:00-05:00`);
    await p.reload(); await wait(900);
  };

  await p.goto(APP + '/app'); // opening the app: from then on "/" is the app
  await day(1);
  await p.getByText('Set up my budget').click();
  await wait(800);
  await p.locator('button').filter({ hasText: /^USD$/ }).first().dblclick();
  for (const c of ['TWD', 'EUR', 'PLN']) {
    const pill = p.locator('button').filter({ hasText: new RegExp('^' + c + '$') }).first();
    if (await pill.count()) { await pill.click(); await wait(250); }
  }
  const have = p.locator('input[placeholder="0"]');
  await have.nth(0).fill('350');
  await have.nth(1).fill('4650');
  await p.getByText('Start planning').click();
  await wait(1500);

  // the sample month's names: everyday ones, nobody's own
  const rename = async (from, to) => {
    const el = p.getByText(from, { exact: true }).first();
    if (!(await el.count())) return;
    await el.click(); await wait(250);
    const f = p.locator(':focus'); await f.fill(to); await f.press('Enter'); await wait(250);
  };
  await rename('BJJ / gym', 'Gym');
  await rename('Business', 'Subscriptions');
  await rename('Google Workspace', 'music, cloud storage');
  await rename('NAWA (hold)', 'Gifts');
  const plan = [900, 40, 60, 25, 300, 600, 150, 1500, 800, 625];
  const rows = p.locator('input');
  for (let i = 0; i < plan.length; i++) { await rows.nth(i).fill(String(plan[i])); await rows.nth(i).press('Tab'); await wait(150); }
  await p.mouse.click(5, 5);
  await wait(4500); // confetti when the month reaches zero

  // a few weeks of spending, logged on Today the way it's meant to be: the amount, then where it went
  const spend = {
    2: [['Living', 23.4, 'groceries'], ['Living', 4.5, 'coffee']],
    4: [['Living', 38, 'dinner with Ana'], ['Subscriptions', 11.99, 'music']],
    6: [['Purchases', 64, 'running shoes'], ['Living', 9.8, 'lunch']],
    9: [['Living', 52.3, 'groceries'], ['Phone', 40, 'phone bill'], ['Gym', 60, 'membership']],
    12: [['Living', 27, 'brunch'], ['Gifts', 45, 'book for Dad'], ['Living', 15, 'taxi']],
    14: [['Trips', 212, 'train tickets'], ['Living', 31.6, 'groceries']],
    16: [['Living', 6, 'coffee'], ['Purchases', 19, 'phone case']],
    17: [['Living', 4.5, 'coffee'], ['Living', 12.8, 'lunch']],
  };
  for (const [d, list] of Object.entries(spend)) {
    await day(+d);
    await p.goto(APP + '/#/today'); await wait(700);
    for (const [cat, amount, note] of list) {
      await p.locator('input[placeholder="0"]').first().fill(String(amount));
      await p.locator('input[aria-label="Note"]').first().fill(note);
      await p.locator('button').filter({ hasText: new RegExp('^' + cat.replace('/', '\\/')) }).first().click();
      await wait(500);
    }
  }

  const shoot = async (name, route, height = 780) => {
    await p.setViewportSize({ width: 390, height });
    await p.goto(APP + route); await p.reload(); await wait(1500);
    await p.mouse.move(2, 2);
    await p.evaluate(() => { scrollTo(0, 0); document.querySelectorAll('*').forEach(e => { if (e.scrollTop) e.scrollTop = 0; }); });
    const png = await p.screenshot();
    // WebP, made by the browser itself
    const webp = await p.evaluate(async b64 => {
      const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
      const c = document.createElement('canvas'); c.width = 600; c.height = Math.round(img.height * 600 / img.width);
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/webp', 0.82).split(',')[1];
    }, png.toString('base64'));
    fs.writeFileSync(path.join(OUT, name + '.webp'), Buffer.from(webp, 'base64'));
    console.log(name, Math.round(Buffer.from(webp, 'base64').length / 1024) + ' KB');
  };
  await shoot('today', '/#/today', 640); // Today fills the screen: a shorter phone leaves less empty paper
  await shoot('plan', '/#/plan');
  await shoot('history', '/#/history');
  await shoot('review', '/#/review');
  await b.close();
})();
