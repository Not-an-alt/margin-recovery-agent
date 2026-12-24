'use strict';
// End-to-end tests against a running server. SQLite by default; set TEST_DATABASE_URL to run on Postgres.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const PORT = 4100 + (process.pid % 800), B = `http://127.0.0.1:${PORT}`;
let proc, dir;
const call = async (tok, method, p, body) => { const r = await fetch(B + p, { method, headers: { ...(tok ? { Authorization: 'Bearer ' + tok } : {}), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, d: await r.json() }; };
const login = async (username, workspace, password = 'margin-demo') => (await call('', 'POST', '/v1/auth/login', { username, password, workspace })).d;
const open = async () => { const o = await login('asha'); return { ws: o.workspace, t: o.token, get: p => call(o.token, 'GET', p), post: (p, b) => call(o.token, 'POST', p, b || {}), patch: (p, b) => call(o.token, 'PATCH', p, b), put: (p, b) => call(o.token, 'PUT', p, b), del: p => call(o.token, 'DELETE', p), as: async u => { const x = await login(u, o.workspace); return (m, p, b) => call(x.token, m, p, b); } }; };
const POULTRY = '/v1/bills/poultry-2026-12-23/read';
const near = (a, b, t = 1) => assert(Math.abs(a - b) <= t, `${a} is not close to ${b}`);

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mra-'));
  proc = spawn(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DB_PATH: path.join(dir, 't.db'), DATABASE_URL: process.env.TEST_DATABASE_URL || '', ANTHROPIC_API_KEY: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, no) => { proc.stdout.on('data', d => String(d).includes('on :') && ok()); proc.on('exit', c => no(new Error('server exited ' + c))); });
});
after(() => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

test('sign-in: wrong password, no token, bad token', async () => {
  assert.equal((await call('', 'POST', '/v1/auth/login', { username: 'asha', password: 'x' })).status, 401);
  assert.equal((await call('', 'GET', '/v1/summary')).status, 401);
  assert.equal((await call('nope', 'GET', '/v1/summary')).status, 401);
});
test('each visitor gets a separate cafe', async () => {
  const a = await open(), b = await open(); await a.post(POULTRY);
  assert.equal((await a.get('/v1/summary')).d.open.length, 3); assert.equal((await b.get('/v1/summary')).d.open.length, 2);
  assert.equal((await b.get('/v1/bills/poultry-2026-12-23')).d.status, 'new');
});
test('roles: accountant views, manager proposes, owner approves', async () => {
  const a = await open(), acc = await a.as('meena'), mgr = await a.as('ravi');
  assert.equal((await acc('GET', '/v1/summary')).status, 200); assert.equal((await acc('POST', POULTRY)).status, 403);
  assert.equal((await mgr('PATCH', '/v1/settings', { paused: true })).status, 403); assert.equal((await mgr('GET', '/v1/users')).status, 403);
  const text = (await a.get('/v1/cases/bun')).d.case.drafts.query.en;
  assert.equal((await mgr('POST', '/v1/cases/bun/decision', { act: 'query', text })).d.status, 'proposed');
  assert.equal((await mgr('POST', '/v1/cases/bun/decision', { act: 'reject', reason: 'Not now' })).status, 403);
  assert.equal((await a.get('/v1/summary')).d.open.find(x => x.item === 'bun').proposed.by, 'Ravi');
  assert.equal((await a.post('/v1/cases/bun/decision', { act: 'query', text })).d.status, 'checking');
  assert(!(await a.get('/v1/summary')).d.open.some(x => x.item === 'bun'));
});
test('full path gives the figures in the deck', async () => {
  const a = await open(), r = await a.post(POULTRY); assert.deepEqual(r.d.opened, ['chicken']); assert.equal(r.d.needs_match, 1);
  assert.equal((await a.post(POULTRY)).status, 409);
  const s = (await a.get('/v1/summary')).d; near(s.lost, 18577); assert.deepEqual(s.open.map(x => x.recommended.key), ['price', 'match', 'query']);
  const c = (await a.get('/v1/cases/chicken')).d.case; assert.deepEqual(c.plan, { bowl: 10, sandwich: 10 });
  assert.equal((await a.post('/v1/cases/chicken/decision', { act: 'price', raises: c.plan })).status, 201);
  for (const [i, k] of [['mozz', 'match'], ['bun', 'query']]) assert.equal((await a.post(`/v1/cases/${i}/decision`, { act: k, text: (await a.get('/v1/cases/' + i)).d.case.drafts[k].en })).status, 201);
  assert.equal((await a.get('/v1/results')).d.waiting, 3);
  const adv = (await a.post('/v1/demo/advance')).d; assert.equal(adv.checked, 3); assert.equal(adv.today, '2027-01-07'); assert(adv.bills_added > 5);
  let q = (await a.get('/v1/results')).d; near(q.got, 6641); assert.equal(q.credit, 720);
  assert.equal((await a.post('/v1/results/bowl', { choice: 'back' })).status, 200); assert.equal((await a.post('/v1/results/bowl', { choice: 'back' })).status, 409);
  q = (await a.get('/v1/results')).d; near(q.got, 8353); assert.equal(Math.round(q.share * 100), 45);
  const set = (await a.get('/v1/settings')).d.dishes; assert.equal(set.find(d => d.id === 'bowl').price, 260); assert(set.find(d => d.id === 'bowl').locked); assert.equal(set.find(d => d.id === 'sandwich').price, 230);
  assert.equal((await a.get('/v1/summary')).d.open.length, 0);
  assert.equal((await a.post('/v1/demo/advance')).status, 200); assert.equal((await a.get('/v1/summary')).d.open.length, 0);
});
test('an unanswered price rise stays open after 14 days', async () => { const a = await open(); await a.post(POULTRY); await a.post('/v1/demo/advance'); assert.equal((await a.get('/v1/summary')).d.open.length, 3); });
test('a trial order moves the item to the new supplier', async () => {
  const a = await open(), c = (await a.get('/v1/cases/mozz')).d.case; await a.post('/v1/cases/mozz/decision', { act: 'switch', text: c.drafts.switch.en }); await a.post('/v1/demo/advance');
  const r = (await a.get('/v1/results')).d.cases[0].result; assert.equal(r.price, 435); assert(r.ok); assert((await a.get('/v1/bills?q=milano')).d.total === 2);
});
test('owner limits are enforced by the server', async () => {
  const a = await open(); await a.post(POULTRY); const p = '/v1/cases/chicken/decision';
  assert.equal((await a.post(p, { act: 'price', raises: { bowl: 20 } })).d.error.code, 'above_limit');
  await a.patch('/v1/settings', { lock: { dish: 'bowl', on: true } }); assert.equal((await a.post(p, { act: 'price', raises: { bowl: 10 } })).d.error.code, 'dish_locked');
  assert(!('bowl' in (await a.get('/v1/cases/chicken')).d.case.plan));
  assert.equal((await a.post(p, { act: 'price', raises: { capp: 5 } })).d.error.code, 'unknown_dish'); assert.equal((await a.post(p, { act: 'price', raises: { bowl: -5 } })).status, 422);
  assert.equal((await a.patch('/v1/settings', { tolerance: 0 })).status, 422);
  await a.patch('/v1/settings', { paused: true }); assert.equal((await a.get('/v1/summary')).d.open.length, 0);
});
test('a figure that is on no bill needs confirmation', async () => {
  const a = await open(), p = '/v1/cases/mozz/decision'; const r = await a.post(p, { act: 'match', text: 'Please match ₹399' }); assert.equal(r.status, 409); assert.deepEqual(r.d.error.figures, [399]);
  assert.equal((await a.post(p, { act: 'match', text: 'Please match ₹399', confirm_figures: true })).status, 201);
});
test('undo restores menu prices and reopens the case', async () => {
  const a = await open(); await a.post(POULTRY); await a.post('/v1/cases/chicken/decision', { act: 'price', raises: { bowl: 10 } });
  const bowl = async () => (await a.get('/v1/settings')).d.dishes.find(d => d.id === 'bowl').price; assert.equal(await bowl(), 270);
  assert.equal((await a.del('/v1/cases/chicken/decision')).status, 200); assert.equal(await bowl(), 260); assert.equal((await a.get('/v1/cases/chicken')).d.status, 'open'); assert.equal((await a.del('/v1/cases/chicken/decision')).status, 409);
});
test('new bill: read, saved, remembered, and opens a case', async () => {
  const a = await open(), r = (await a.post('/v1/read', { text: 'Doodh full cream 1L 60 @ 75 = 4500\nMystery item 2 x 100' })).d;
  assert.equal(r.read_by, 'rules'); assert.equal(r.lines[0].item, 'milk'); assert.equal(r.lines[0].sure, 'check'); assert.equal(r.lines[1].item, null);
  const bill = (no, date) => ({ supplier: 'dairy', no, date, lines: [{ ...r.lines[0] }] });
  assert.equal((await a.post('/v1/bills', bill('X1', '2026-12-23'))).status, 201); assert.equal((await a.post('/v1/bills', bill('x1', '2026-12-23'))).status, 409);
  assert.equal((await a.post('/v1/read', { text: 'Doodh full cream 1L 60 @ 75' })).d.lines[0].sure, 'known');
  const two = await a.post('/v1/bills', bill('X2', '2026-12-24')); assert.deepEqual(two.d.opened, ['milk']);
  assert.equal((await a.get('/v1/cases/milk')).d.case.now, 75);
});
test('bills with wrong totals, dates or quantities are refused', async () => {
  const a = await open(), post = (l, date = '2026-12-20') => a.post('/v1/bills', { supplier: 'New Shop', no: 'N' + Math.random(), date, lines: [{ raw: 'Tamatar', qty: 10, rate: 30, item: 'tomato', per: 1, ...l }] });
  assert.equal((await post({ amount: 500 })).d.error.code, 'amount_mismatch'); assert.equal((await post({}, '2027-02-01')).d.error.code, 'bad_date'); assert.equal((await post({ qty: 0 })).status, 422); assert.equal((await post({ item: 'gold' })).status, 404); assert.equal((await post({ amount: 300 })).status, 201);
});
test('unknown names wait for a match and wrong matches can be withdrawn', async () => {
  const a = await open(); await a.post(POULTRY); assert.deepEqual((await a.get('/v1/summary')).d.needs_match.map(x => x.raw), ['Chk lolipop 1kg']);
  await a.put('/v1/names', { raw: 'Chk lolipop 1kg', item: null }); assert.equal((await a.get('/v1/summary')).d.needs_match.length, 0);
  await a.post('/v1/cases/mozz/decision', { act: 'reject', reason: 'Wrong match' }); const s = (await a.get('/v1/summary')).d; assert(!s.open.some(x => x.item === 'mozz')); assert(s.needs_match.some(x => x.raw === 'Mozz Blk 900G'));
  await a.put('/v1/names', { raw: 'Mozz Blk 900G', item: 'mozz', per: 0.9 }); assert((await a.get('/v1/summary')).d.open.some(x => x.item === 'mozz'));
});
test('a new quote changes the recommendation', async () => {
  const a = await open(); await a.post(POULTRY); assert.equal((await a.get('/v1/cases/chicken')).d.case.pick, 'price');
  assert.equal((await a.post('/v1/notes', { kind: 'quote', item: 'chicken', supplier: 'Test Farm', price: 250 })).status, 201);
  const c = (await a.get('/v1/cases/chicken')).d.case; assert.equal(c.pick, 'match'); assert.match(c.drafts.match.en, /250/);
});
test('photo reading without an AI key: sample works, own photo is refused clearly', async () => {
  const a = await open(); const s = (await a.post('/v1/read', { sample: true })).d; assert.equal(s.read_by, 'stored'); assert.equal(s.lines.filter(l => l.item === 'chicken').length, 2);
  assert.equal((await a.post('/v1/read', { image: 'aGk=', media_type: 'image/png' })).d.error.code, 'no_ai_key');
});
test('people: add, sign in, change, last owner is protected', async () => {
  const a = await open(); assert.equal((await a.post('/v1/users', { username: 'kiran', name: 'Kiran', role: 'manager', password: 'longenough' })).status, 201);
  const k = await login('kiran', a.ws, 'longenough'); assert.equal(k.user.role, 'manager'); await a.patch('/v1/users/kiran', { active: false }); assert.equal((await call(k.token, 'GET', '/v1/summary')).status, 401);
  assert.equal((await a.patch('/v1/users/asha', { role: 'manager' })).d.error.code, 'last_owner');
});
test('metrics, activity, endpoints and reset', async () => {
  const a = await open(); await a.post(POULTRY); const m = (await a.get('/v1/metrics')).d; assert.deepEqual(m.rules.rows.map(r => r.alerts), [8, 7, 3]); assert.equal(m.north_star.value, 'No data yet');
  assert((await a.get('/v1/activity')).d.data.some(x => x.action === 'Case opened')); assert((await a.get('/v1/endpoints')).d.data.length > 20);
  await a.post('/v1/demo/advance'); assert.equal((await a.post('/v1/demo/reset')).status, 200); const s = (await a.get('/v1/summary')).d; assert.equal(s.today, '2026-12-24'); assert.equal(s.open.length, 2);
});
test('hostile input is treated as text', async () => {
  const a = await open(), raw = "<img src=x onerror=alert(1)>'); DROP TABLE bills;--"; assert.equal((await a.post('/v1/bills', { supplier: '__proto__', no: '1', date: '2026-12-20', lines: [{ raw, qty: 1, rate: 1 }, { raw: '__proto__', qty: 1, rate: 1 }] })).status, 201);
  assert.equal((await a.get('/v1/summary')).status, 200); assert.equal((await a.get('/v1/cases/constructor')).status, 404); assert.equal((await fetch(B + '/server.js')).status, 404); assert.equal((await fetch(B + '/../server.js')).status, 404);
});
