/* npm run test:e2e: the app in a real browser, with the server (demo database in memory) and without it.
   Uses the Edge or Chrome already installed here; E2E_CHANNEL chooses another one (msedge, chrome).
   PAGE_FILE runs the part without a server on a different index.html, to compare versions. */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { createDb, startApp, ACCOUNTS } from './helpers.js';

const FILE = process.env.PAGE_FILE || new URL('../../frontend/index.html', import.meta.url);
const KEY = 'tor-hacham-proto-v1';
let browser, context, page, problems;

before(async () => { browser = await chromium.launch({ channel: process.env.E2E_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }); });
after(async () => { await browser.close(); });

async function open(url, options = {}) {
  context = await browser.newContext({ locale: 'he-IL', timezoneId: 'Asia/Jerusalem', ...options });
  context.setDefaultTimeout(8000);
  page = await context.newPage();
  problems = [];
  page.on('pageerror', e => problems.push(e.message));
  page.on('console', m => { if (/Content Security Policy/i.test(m.text())) problems.push(m.text()); });
  await page.goto(url);
}
afterEach(async () => { const p = problems; await context.close(); assert.deepEqual(p, [], 'errors in the page'); });

/* the newest enabled chat option whose action starts with `a` */
const opt = a => page.locator(`.msgs .opt[data-a^="${a}"]:not([disabled])`).last();
const quick = a => page.locator(`.quick [data-a="${a}"]`).click();
const last = () => page.locator('.msgs .m').last();
const says = async text => { await page.locator('.msgs .m', { hasText: text }).last().waitFor(); assert.ok((await last().innerText()).includes(text), await last().innerText()); };
const write = async t => { await page.fill('#cin', t); await page.press('#cin', 'Enter'); };
const state = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), KEY);
const act = (d, v) => page.locator(`[data-do="${d}"]${v === undefined ? '' : `[data-v="${v}"]`}`).first().click();
async function choose(service = 'facial') { await quick('book'); await opt('svc|' + service).click(); await opt('day|').click(); await opt('slot|').click(); }
async function bookInChat(service) { await choose(service); await opt('ok|').click(); await says('התור נקבע'); }

describe('with the server', () => {
  let db, app;
  before(async () => { db = await createDb(); });
  beforeEach(async () => {
    await db.exec('TRUNCATE public.appointments, public.customers, public.availability_blocks, public.activity_log CASCADE');
    app = await startApp({ db });
    await open(app.origin);
  });
  afterEach(async () => { await app.close(); });
  after(async () => { await db.close(); });
  const rows = async () => (await db.query('SELECT id::int AS id, status FROM public.appointments ORDER BY id')).rows;
  /* the sign-in form must already be open */
  async function ownerIn() {
    await page.fill('#lemail', ACCOUNTS.owner.email); await page.fill('#lpass', ACCOUNTS.owner.password);
    await page.press('#lpass', 'Enter');
    await page.getByText('מחוברת:').waitFor();
  }

  test('a customer books, reloads, and cancels: the database follows', async () => {
    await bookInChat('facial');
    const [b] = await rows();
    assert.equal(b.status, 'confirmed'); assert.ok((await last().innerText()).includes('מספר התור: ' + b.id));
    const slot = (await state()).bookings.find(x => x.dbId === b.id);
    await page.reload();
    await quick('cancel'); await opt('cx|' + slot.id).click(); await opt('cxok|').click();
    await says('התור בוטל');
    assert.deepEqual(await rows(), [{ id: b.id, status: 'cancelled' }]);
    const after = await state();
    assert.equal(after.bookings.find(x => x.id === slot.id).status, 'cancelled');
    assert.equal(after.offers.length, 0, 'no waitlist offer, because an accepted one would not be in the database');
    await quick('book'); await opt('svc|facial').click(); await opt('day|facial|' + slot.date).click();
    await opt(`slot|facial|${slot.date}|${slot.start}`).waitFor();
  });

  test('when the server does not answer, the customer is told that the appointment still exists', async () => {
    await bookInChat('mani');
    await page.route('**/api/bookings/cancel', r => r.abort());
    const b = (await state()).bookings.find(x => x.dbId);
    await quick('cancel'); await opt('cx|' + b.id).click(); await opt('cxok|').click();
    await says('התור עדיין קיים');
    assert.equal((await rows())[0].status, 'confirmed'); assert.equal((await state()).bookings.find(x => x.dbId).status, 'confirmed');
    await page.unroute('**/api/bookings/cancel');
    await opt('cxok|').click(); await says('התור בוטל');
    assert.equal((await rows())[0].status, 'cancelled');
  });

  test('a booking without a key goes to the owner and is not shown as cancelled', async () => {
    await bookInChat('brows');
    await page.evaluate(k => { const s = JSON.parse(localStorage.getItem(k)); delete s.bookings.find(b => b.dbId).dbKey; localStorage.setItem(k, JSON.stringify(s)); }, KEY);
    await page.reload();
    const b = (await state()).bookings.find(x => x.dbId);
    await quick('cancel'); await opt('cx|' + b.id).click(); await opt('cxok|').click();
    await says('הועברה לבעלת המכון');
    assert.equal((await rows())[0].status, 'confirmed'); assert.equal((await state()).bookings.find(x => x.dbId).status, 'confirmed');
  });

  test('deleting the account cancels its appointments in the database, or deletes nothing', async () => {
    await bookInChat('facial');
    await page.route('**/api/bookings/cancel', r => r.abort());
    await opt('priv').click(); await opt('del').click(); await opt('delok').click();
    await says('החשבון לא נמחק');
    assert.equal((await rows())[0].status, 'confirmed');
    await page.unroute('**/api/bookings/cancel');
    await opt('delok').click();
    await page.locator('.sys', { hasText: 'נתוני החשבון נמחקו' }).waitFor();
    assert.equal((await rows())[0].status, 'cancelled');
    assert.equal((await state()).bookings.filter(b => b.custId === 'c1').length, 0);
  });

  test('a time taken meanwhile by someone else is not confirmed', async () => {
    await choose('facial');
    const [, service, date, start] = (await opt('ok|').getAttribute('data-a')).split('|');
    assert.equal((await app.call('/api/bookings', { body: { customer: 'c3', service, date, start: +start } })).status, 201);
    await opt('ok|').click(); await says('המועד כבר נתפס');
    assert.equal((await rows()).length, 1);
  });

  test('too many appointments and too many requests have their own messages', async () => {
    for (const [status, error, text] of [[409, 'limit', 'הרבה תורים עתידיים'], [429, 'too_many', 'יותר מדי בקשות']]) {
      await page.route('**/api/bookings', r => r.fulfill({ status, json: { error } }));
      await choose('brows'); await opt('ok|').click(); await says(text);
      await page.unroute('**/api/bookings');
    }
    assert.equal((await rows()).length, 0);
  });

  test('the owner signs in, sees the appointment, cancels it, blocks time and signs out', async () => {
    await bookInChat('facial');
    const b = (await state()).bookings.find(x => x.dbId);
    await act('mode', 'admin');
    await page.fill('#lemail', ACCOUNTS.owner.email); await page.fill('#lpass', 'wrong'); await page.press('#lpass', 'Enter');
    await page.getByText('האימייל או הסיסמה אינם נכונים').waitFor();
    assert.equal(await page.locator('.tabs').count(), 0, 'management is hidden');
    await ownerIn();
    assert.ok(!(await page.evaluate(() => document.cookie)).includes('tor_owner'), 'scripts cannot read the session');
    const ask = page.locator(`[data-do="ocxask"][data-id="${b.dbId}"]`);
    for (let i = 1; i < 14 && !await ask.count(); i++) { await page.locator('.dayhead [data-do="day"]').last().click(); await page.waitForLoadState('networkidle'); }
    await ask.click(); await page.locator('[data-do="ocx"]').click();
    await page.getByText('התור בוטל והמועד פנוי שוב').waitFor();
    assert.equal((await rows())[0].status, 'cancelled');
    await act('tab', 'avail'); await page.waitForLoadState('networkidle');
    await page.selectOption('#bd', { index: 3 }); await page.fill('#br', 'חסימת בדיקה'); await page.locator('#bform button').click();
    await page.locator('.li', { hasText: 'חסימת בדיקה' }).waitFor();
    assert.equal((await db.query('SELECT reason FROM public.availability_blocks')).rows[0].reason, 'חסימת בדיקה');
    await page.locator('[data-do="unblock"]').first().click(); await page.getByText('החסימה הוסרה').waitFor();
    await act('osignout'); await page.getByText('יצאת מניהול המכון').waitFor();
    assert.equal(await page.locator('.tabs').count(), 0);
    await act('mode', 'customer'); await says('בוטל על ידי המכון');
  });

  test('a late answer from the server does not erase the sign-in form or undo the sign-in', async () => {
    const late = [];
    await page.route(/\/api\/(auth\/session|hours)$/, r => { late.push(r); });
    const release = async () => { for (const r of late.splice(0)) await r.continue(); await page.waitForLoadState('networkidle'); await page.waitForTimeout(200); };
    await act('mode', 'admin'); await page.locator('#lform').waitFor();
    await act('mode', 'admin'); await page.evaluate(() => document.querySelector('[data-do="demo"]').click());
    await page.evaluate(() => document.querySelector('[data-do="reset"]').click()); await act('mode', 'admin');
    await page.fill('#lemail', ACCOUNTS.owner.email); await page.fill('#lpass', 'half-typed');
    assert.ok(late.length >= 2, 'answers are waiting');
    await release();
    assert.deepEqual([await page.inputValue('#lemail'), await page.inputValue('#lpass')], [ACCOUNTS.owner.email, 'half-typed']);

    await act('mode', 'admin');
    assert.equal(late.length, 1);
    const old = late.splice(0);
    await page.fill('#lemail', ACCOUNTS.owner.email); await page.fill('#lpass', ACCOUNTS.owner.password); await page.press('#lpass', 'Enter');
    await page.getByText('מחוברת:').waitFor();
    for (const r of old) await r.fulfill({ json: { owner: null } });
    await page.waitForTimeout(300);
    assert.equal(await page.getByText('מחוברת:').count(), 1, 'still signed in');
  });

  test('the page still says that this is a demo', async () => {
    assert.ok((await page.locator('.banner').innerText()).includes('סביבת הדגמה'));
  });
});

test('access code: asked first, works by keyboard, then the customer books; a lost cookie asks again', async () => {
  const db = await createDb(), app = await startApp({ db, accessCode: 'demo code 123' });
  try {
    await open(app.origin);
    assert.equal(await page.locator('html').getAttribute('dir'), 'rtl');
    await page.setViewportSize({ width: 375, height: 700 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'fits a phone');
    await page.keyboard.type('wrong code'); await page.keyboard.press('Enter');
    await page.getByRole('alert').waitFor();
    await page.getByLabel('קוד גישה').fill('demo code 123'); await page.keyboard.press('Enter');
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator('.msgs').waitFor();
    await bookInChat('brows');
    assert.equal((await db.query("SELECT count(*)::int AS n FROM public.appointments WHERE status = 'confirmed'")).rows[0].n, 1);
    await context.clearCookies(); await quick('book'); await opt('svc|brows').click();
    await page.getByLabel('קוד גישה').waitFor();
  } finally { await app.close(); await db.close(); }
});

describe('without a server (regression)', () => {
  let server, requests;
  beforeEach(async () => {
    requests = [];
    const html = await readFile(FILE);
    server = http.createServer((q, s) => { requests.push(q.url); s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); s.end(html); });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    await open(`http://127.0.0.1:${server.address().port}/`);
  });
  afterEach(async () => { server.closeAllConnections(); server.close(); assert.ok(!requests.some(u => u.startsWith('/api')), 'no server requests'); });
  const cust = id => page.locator(`[data-do="cust"][data-id="${id}"]`).click();

  test('the floating buttons never cover the chat, on a laptop, a tablet and a phone', async () => {
    for (const [width, height] of [[1024, 768], [768, 1024], [375, 812], [1280, 600]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => { dispatchEvent(new Event('resize')); const f = document.querySelector('#cin'); f.blur(); f.focus(); });
      const hidden = await page.evaluate(() => {
        const box = e => e.getBoundingClientRect(), hits = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        const floats = [...document.querySelectorAll('.fab, .a11y-fab')].map(box);
        return [...document.querySelectorAll('.quick .opt, #cin, .phone form button')]
          .filter(e => { const b = box(e); return b.bottom > 0 && b.top < innerHeight && floats.some(f => hits(b, f)); })
          .map(e => e.textContent || e.id);
      });
      assert.deepEqual(hidden, [], `${width}x${height}`);
    }
    await page.setViewportSize({ width: 1024, height: 768 });
    await quick('book'); await opt('svc|brows').waitFor();
  });

  test('booking and cancelling in the chat', async () => {
    await bookInChat('brows');
    const b = (await state()).bookings.at(-1);
    await quick('cancel'); await opt('cx|' + b.id).click(); await opt('cxok|').click(); await says('התור בוטל');
    assert.equal((await state()).bookings.find(x => x.id === b.id).status, 'cancelled');
  });

  test('the presentation: cancel, offer expires, the next customer accepts, calendar updates', async () => {
    await act('demo');
    for (const i of [0, 1, 2, 3]) await act('step', i);
    const s = await state();
    assert.deepEqual(s.offers.map(o => [o.custId, o.status]), [['c3', 'expired'], ['c1', 'accepted']]);
    assert.ok(s.bookings.some(b => b.custId === 'c1' && b.start === 630 && b.source === 'waitlist' && b.status === 'confirmed'));
    assert.equal(s.waitlist.find(w => w.custId === 'c3').status, 'waiting', 'stays on the list');
    await page.locator('.slot', { hasText: 'נקבע מרשימת המתנה' }).waitFor();
  });

  test('a declined offer goes on, and a late or foreign answer is refused', async () => {
    await act('demo'); await act('step', 0); await act('decline');
    let s = await state();
    assert.deepEqual(s.offers.map(o => [o.custId, o.status]), [['c3', 'declined'], ['c1', 'pending']]);
    const forge = (c, a) => page.evaluate(([a]) => { const b = document.querySelector('.quick .opt'); b.dataset.a = a; b.click(); }, [a]);
    await cust('c3'); await forge('c3', 'oa|' + s.offers[0].id); await says('תגובה מאוחרת');
    await cust('c5'); await forge('c5', 'oa|' + s.offers[1].id); await says('לא ניתן לבצע את הפעולה הזו מהחשבון הזה');
    await forge('c5', 'cxok|b5'); await says('לא ניתן לבטל את התור הזה');
    s = await state();
    assert.equal(s.offers[1].status, 'pending'); assert.equal(s.bookings.find(b => b.id === 'b5').status, 'confirmed');
  });

  test('a failed save confirms nothing, and a retry works', async () => {
    const n = (await state() || { bookings: { length: 7 } }).bookings.length;
    await act('demo'); await act('failnext'); await act('demo');
    await choose('brows'); await opt('ok|').click(); await says('לא הצלחתי לשמור את התור');
    assert.equal((await state()).bookings.length, n);
    await opt('ok|').click(); await says('התור נקבע');
    assert.equal((await state()).bookings.length, n + 1);
  });

  test('medical, unknown service and unusual hour go to a person', async () => {
    for (const [id, t] of [['c1', 'יש לי אלרגיה'], ['c2', 'כמה עולה לייזר?'], ['c3', 'אפשר תור בשעה 22:00?']]) { await cust(id); await write(t); await says('הועברה לבעלת המכון'); }
    assert.deepEqual((await state()).handovers.map(h => h.topic), ['שאלה רפואית', 'שירות שאינו בקטלוג', 'בקשה למועד חריג']);
    await act('mode', 'admin'); await act('tab', 'ho');
    await page.locator('textarea').first().fill('תשובת בדיקה'); await act('resolve');
    assert.equal((await state()).handovers.filter(h => h.status === 'open').length, 2);
  });

  test('waitlist: join with consent and leave', async () => {
    await cust('c4'); await quick('wl'); await opt('wls|mani').click(); await opt('wld|mani|any').click(); await opt('wlc|mani|any|540').click(); await opt('wlj|').click();
    await says('נרשמת להמתנה');
    const w = (await state()).waitlist.at(-1); assert.equal(w.consent, true);
    await quick('wl'); await opt('wlx|' + w.id).click(); await says('יצאת מרשימת ההמתנה');
    assert.equal((await state()).waitlist.at(-1).status, 'left');
  });

  test('a blocked hour is not offered; a block over an appointment is refused', async () => {
    await act('mode', 'admin'); await act('tab', 'avail');
    await page.selectOption('#bd', { index: 4 }); await page.locator('#bform button').click();
    const x = (await state()).blocks.at(-1); assert.deepEqual([x.start, x.end], [540, 600]);
    await act('mode', 'customer'); await quick('book'); await opt('svc|brows').click(); await opt('day|brows|' + x.date).click();
    await opt(`slot|brows|${x.date}|600`).waitFor(); assert.equal(await page.locator(`[data-a="slot|brows|${x.date}|540"]`).count(), 0);
    await act('mode', 'admin'); await page.selectOption('#bd', { index: 0 }); await page.selectOption('#bs', '930'); await page.selectOption('#be', '960'); await page.locator('#bform button').click();
    await page.getByText('בזמן הזה יש תור או הצעה פעילה').waitFor();
  });

  test('deleting the account removes its data', async () => {
    await cust('c4'); await opt('priv').click(); await opt('del').click(); await opt('delok').click();
    await page.locator('.sys', { hasText: 'נתוני החשבון נמחקו' }).waitFor();
    assert.equal((await state()).bookings.filter(b => b.custId === 'c4').length, 0);
  });

  test('accessibility basics: Hebrew right to left, dialog with Esc, focus moves to the next choice', async () => {
    assert.deepEqual(await page.evaluate(() => [document.documentElement.lang, document.documentElement.dir]), ['he', 'rtl']);
    await page.locator('#a11y-open').click(); await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'a11y-open');
    await opt('book').focus(); await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.a), 'svc|facial');
    await page.waitForFunction(() => document.querySelector('#sr-live').textContent.includes('איזה טיפול'));
  });

  for (const [name, width, height] of [['mobile', 375, 812], ['tablet', 768, 1024]]) {
    test(name + ': nothing is wider than the screen', async () => {
      await page.setViewportSize({ width, height });
      for (const v of ['customer', 'about', 'admin']) {
        await act('mode', v);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), v);
      }
    });
  }
});
