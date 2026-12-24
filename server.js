'use strict';
// Margin Recovery Agent: working prototype. Node 22+.
// Storage: Postgres when DATABASE_URL is set, otherwise a SQLite file.
// Every sign-in gets its own copy of the sample cafe, so visitors do not affect each other.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const DB = require('./db');
const SEED = require('./seed-data');
const E = require('./engine');
const W = require('./drafts');
const READER = require('./reader');

const PORT = Number(process.env.PORT) || 3000;
const PASSWORD = 'margin-demo';
const SESSION_HOURS = 24, KEEP_DAYS = 7, MAX_WORKSPACES = 400;
const USERS = [['asha', 'Asha', 'owner'], ['ravi', 'Ravi', 'manager'], ['meena', 'Meena', 'accountant']];
const ROLES = ['owner', 'manager', 'accountant'];
const CAN = { read: ROLES, edit: ['owner', 'manager'], approve: ['owner'] };
const ACTS = ['query', 'match', 'switch', 'price', 'absorb'];
const REASONS = ['Price is fine', 'Already handled', 'Wrong match', 'Not now'];

const db = DB.open();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const hashPassword = pw => { const salt = crypto.randomBytes(16).toString('hex'); return `scrypt$${salt}$${crypto.scryptSync(pw, salt, 32).toString('hex')}`; };
function checkPassword(pw, stored) {
  const [, salt, hash] = String(stored).split('$'); if (!salt || !hash) return false;
  const a = crypto.scryptSync(pw, salt, 32), b = Buffer.from(hash, 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const DEMO_HASH = hashPassword(PASSWORD);
class ApiError extends Error { constructor(status, code, message, extra) { super(message); Object.assign(this, { status, code, extra }); } }
const bad = (code, message, extra) => new ApiError(422, code, message, extra);
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const isDay = d => /^\d{4}-\d\d-\d\d$/.test(d || '') && !Number.isNaN(Date.parse(d));
const str = (v, max, name) => { const s = String(v ?? '').trim(); if (!s) throw bad('missing', `${name} is required.`); if (s.length > max) throw bad('too_long', `${name} is longer than ${max} characters.`); return s; };
const between = (v, lo, hi, name) => { const n = Number(v); if (v === '' || v == null || !Number.isFinite(n) || n < lo || n > hi) throw bad('out_of_range', `${name} must be between ${lo} and ${hi}.`); return n; };
const has = (o, k) => Object.hasOwn(o, k);

// ---------- workspaces ----------
async function fill(q, ws) {
  await DB.insert(q, 'suppliers', 'ws,id,name,contact', Object.entries(SEED.suppliers).map(([id, s]) => [ws, id, s.name, s.contact]));
  await DB.insert(q, 'dishes', 'ws,id,name,price,plates,uses,other,pos', Object.entries(SEED.dishes).map(([id, d], i) => [ws, id, d.name, d.price, d.plates, JSON.stringify(d.use), d.other, i]));
  await DB.insert(q, 'bills', 'ws,id,supplier,date,no,lines,status,source,added_by', SEED.bills.map(b => [ws, b.id, b.supplier, b.date, b.no, JSON.stringify(b.lines), b.unread ? 'new' : 'read', 'sample', null]));
  await DB.insert(q, 'names', 'ws,raw,item,per,sure,note,source', Object.entries(SEED.readings).map(([raw, r]) => [ws, raw, r.item, r.per, r.sure, r.note || null, 'ai']));
  await DB.insert(q, 'notes', 'ws,kind,item,supplier,price,day,until,body', [
    ...SEED.evidence.agreed.map(a => [ws, 'agreed', a.item, a.from, a.price, a.on, a.until, a.text]),
    ...SEED.evidence.quotes.map(a => [ws, 'quote', a.item, a.supplier, a.price, a.on, null, a.text])]);
}
async function createWorkspace() {
  const ws = 'w_' + crypto.randomBytes(9).toString('hex'), t = new Date().toISOString();
  await db.tx(async q => {
    const old = await q.all('SELECT id FROM workspaces WHERE seen_at < ? ORDER BY seen_at LIMIT 50', [new Date(Date.now() - KEEP_DAYS * 864e5).toISOString()]);
    const n = Number((await q.get('SELECT COUNT(*) AS n FROM workspaces')).n);
    if (n - old.length >= MAX_WORKSPACES) old.push(...await q.all('SELECT id FROM workspaces ORDER BY seen_at LIMIT 10'));
    for (const id of new Set(old.map(o => o.id))) await DB.remove(q, id);
    await q.run('INSERT INTO workspaces VALUES(?,?,?,?,?)', [ws, SEED.TODAY, JSON.stringify(SEED.settings), t, t]);
    await DB.insert(q, 'users', 'ws,id,name,role,password_hash,active', USERS.map(([id, name, role]) => [ws, id, name, role, DEMO_HASH, 1]));
    await fill(q, ws);
    await audit(q, { ws, today: SEED.TODAY, name: 'Agent', role: 'agent' }, 'Workspace opened', 'Sample cafe loaded: 60 bills, 9 dishes');
  });
  return ws;
}
const audit = (q, who, action, detail) => q.run('INSERT INTO audit(ws,at,day,actor,role,action,detail) VALUES(?,?,?,?,?,?,?)', [who.ws, new Date().toISOString(), who.today, who.name, who.role, action, detail || '']);

// The calculation code works on one plain object, D. This builds it from the database.
async function load(q, ws) {
  const w = await q.get('SELECT * FROM workspaces WHERE id = ?', [ws]);
  const rows = {}; for (const t of ['suppliers', 'names']) rows[t] = await q.all(`SELECT * FROM ${t} WHERE ws = ?`, [ws]);
  rows.dishes = await q.all('SELECT * FROM dishes WHERE ws = ? ORDER BY pos', [ws]);
  rows.bills = await q.all('SELECT * FROM bills WHERE ws = ? ORDER BY date, id', [ws]);
  rows.notes = await q.all('SELECT * FROM notes WHERE ws = ? ORDER BY day, id', [ws]);
  const D = { TODAY: w.today, cafe: SEED.cafe, items: {}, suppliers: {}, dishes: {}, readings: Object.create(null), bills: [], evidence: { agreed: [], quotes: [], pastPrice: SEED.evidence.pastPrice }, outcome: SEED.outcome };
  for (const s of rows.suppliers) D.suppliers[s.id] = { name: s.name, contact: s.contact || s.name };
  for (const d of rows.dishes) D.dishes[d.id] = { name: d.name, price: Number(d.price), plates: Number(d.plates), use: JSON.parse(d.uses), other: Number(d.other) };
  for (const n of rows.names) D.readings[n.raw] = { item: n.item, per: Number(n.per), sure: n.sure, note: n.note, source: n.source, by: n.confirmed_by };
  for (const b of rows.bills) D.bills.push({ id: b.id, supplier: b.supplier, date: b.date, no: b.no, lines: JSON.parse(b.lines), status: b.status, source: b.source, added_by: b.added_by, credit: Number(b.credit), ...(b.status === 'new' ? { unread: true } : {}) });
  for (const n of rows.notes) if (n.kind === 'agreed') D.evidence.agreed.push({ id: Number(n.id), item: n.item, price: Number(n.price), on: n.day, until: n.until, from: n.supplier, text: n.body });
    else D.evidence.quotes.unshift({ id: Number(n.id), item: n.item, price: Number(n.price), on: n.day, supplier: n.supplier, text: n.body }); // latest quote first
  for (const [k, i] of Object.entries(SEED.items)) {
    const last = D.bills.filter(b => !b.unread && b.lines.some(l => D.readings[l.raw]?.item === k)).at(-1);
    D.items[k] = { ...i, supplier: last ? last.supplier : i.supplier };
  }
  return { D, S: JSON.parse(w.settings) };
}
const casesOf = async (q, ws) => (await q.all('SELECT * FROM cases WHERE ws = ? ORDER BY id', [ws])).map(c => ({ ...c, id: Number(c.id), data: JSON.parse(c.data), result: c.result ? JSON.parse(c.result) : null }));

// ---------- the board: which items need a decision ----------
function handled(a, c, S) {
  if (!c) return false;
  const higher = a.now > c.data.now * (1 + S.tolerance / 100);
  if (c.status === 'checking') return true;
  if (higher) return false;
  if (c.status === 'closed') return c.act === 'price' || (c.result && c.result.ok);
  if (c.status === 'rejected') return c.data.reason === 'Not now' ? a.points.at(-1).date <= c.day : c.data.reason !== 'Wrong match';
  return false;
}
function board(D, S, cases) {
  const list = Object.keys(D.items).filter(i => E.points(D, i).length > 3).map(i => E.assess(D, i, S));
  const last = i => cases.filter(c => c.item === i && !['undone', 'replaced', 'proposed'].includes(c.status)).at(-1);
  const open = S.paused ? [] : list.filter(a => a.status === 'act' && !handled(a, last(a.item), S)).sort((x, y) => y.impact - x.impact);
  return { list, open, quiet: list.filter(a => a.status !== 'act'), last };
}
const nameOf = (D, i) => D.items[i].name;
const optionsOf = (D, a, S) => E.options(D, a, S, E.pricesNow(D, S));
const caseHead = (D, S, a, cases) => {
  const o = optionsOf(D, a, S), pick = o.list.find(x => x.key === o.pick), p = cases.filter(c => c.item === a.item && c.status === 'proposed').at(-1);
  return { item: a.item, name: nameOf(D, a.item), unit: D.items[a.item].unit, base: a.base, now: a.now, impact: a.impact, cause: E.cause(a), why: a.why, recommended: { key: pick.key, label: pick.label, got: pick.got }, proposed: p ? { by: p.by_user, label: p.label } : null };
};
const lineView = (D, b) => b.lines.map(l => {
  const r = D.readings[l.raw], it = r && r.item && D.items[r.item], v = { ...l, item: it ? r.item : null, name: it ? it.name : null, unit: it ? it.unit : null, note: r?.note || '', source: r?.source || null, by: r?.by || null, needs: !r || (!r.item && r.source !== 'ignored'), ignored: r?.source === 'ignored' };
  if (it) { const price = l.rate / r.per, prev = E.points(D, r.item).filter(x => x.date < b.date).at(-1); Object.assign(v, { price, per: r.per, change: prev ? price / prev.price - 1 : null }); }
  return v;
});
const needsMatch = D => D.bills.filter(b => !b.unread).flatMap(b => lineView(D, b).filter(l => l.needs).map(l => ({ bill: b.id, no: b.no, raw: l.raw })));

// ---------- decisions ----------
const dishRows = (D, a, S) => E.effect(D, a, E.pricesNow(D, S));
function buildPlan(D, a, S, raises) {
  if (!raises || typeof raises !== 'object') throw bad('missing', 'Choose at least one dish to change.');
  const rows = dishRows(D, a, S), changes = [];
  for (const [id, v] of Object.entries(raises)) {
    const raise = between(v, 0, 1000, 'Price change'); if (!raise) continue;
    const r = rows.find(x => x.id === id); if (!r) throw bad('unknown_dish', 'That dish does not use this item.');
    if (S.locked.includes(id)) throw bad('dish_locked', `${r.name} is locked in Controls.`);
    if (raise > r.price * S.maxRaise / 100 + 1e-9) throw bad('above_limit', `₹${raise} on ${r.name} is above the ${S.maxRaise}% limit set in Controls.`);
    changes.push({ ...r, raise, to: r.price + raise, breakEven: E.breakEven(D, raise, r.margin) });
  }
  return { changes, got: changes.reduce((s, c) => s + E.netRaise(D, c.raise) * c.plates, 0) };
}
const snapshot = a => ({ base: a.base, now: a.now, use: a.use, impact: a.impact, cause: E.cause(a), credit: a.deal ? E.overcharge(a) : 0 });

function monthly(c, kept) {
  if (!c.result) return 0;
  return c.act === 'price' ? c.result.rows.reduce((s, r) => s + (kept[r.id] === 'back' ? 0 : r.monthly), 0) : c.result.monthly;
}
function results(cases, S) {
  const kept = S.kept || {}, acted = cases.filter(c => ['checking', 'closed'].includes(c.status) && c.act !== 'absorb'), closed = acted.filter(c => c.status === 'closed');
  const lost = closed.reduce((s, c) => s + c.data.impact, 0), got = closed.reduce((s, c) => s + monthly(c, kept), 0);
  return { lost, got, share: lost ? got / lost : 0, credit: closed.reduce((s, c) => s + (c.result.credit || 0), 0), waiting: acted.length - closed.length,
    cases: cases.filter(c => ['checking', 'closed', 'rejected'].includes(c.status)).map(c => ({ ...c, monthly: monthly(c, kept) })), kept };
}
function lessons(D, cases, S) {
  const out = [], kept = S.kept || {};
  for (const c of cases) {
    const n = D.items[c.item] ? nameOf(D, c.item) : c.item;
    if (c.status === 'closed' && c.act === 'price') for (const r of c.result.rows) out.push(r.past ? [`${r.name}: sales fell past break-even after a ₹${r.raise} raise.${kept[r.id] === 'back' ? ' Locked, so it is not suggested again.' : ''}`, 'Dish'] : [`${r.name}: a ₹${r.raise} raise held.`, 'Dish']);
    else if (c.status === 'closed' && c.act !== 'absorb') out.push([c.result.ok ? `${c.data.supplier}: ${c.act === 'query' ? 'corrected the bill when shown the agreed rate' : c.act === 'switch' ? 'trial order billed at the quoted rate' : `moved to ${E.rate(c.result.price)} when shown another quote`}.` : `${c.data.supplier}: rate did not change.`, 'Supplier']);
    else if (c.status === 'rejected') out.push([{ 'Price is fine': `${n}: alerts only if the rate goes above ${E.rate(c.data.now)} by more than the limit.`, 'Already handled': `${n}: no alert at ${E.rate(c.data.now)}. The owner has handled it.`, 'Wrong match': `${n}: the bill name must be matched again before it counts.`, 'Not now': `${n}: raised again on the next bill.` }[c.data.reason], 'Owner']);
    else if (c.act === 'absorb' && c.status === 'closed') out.push([`${n}: owner kept prices. Raised again only if the rate rises further.`, 'Owner']);
  }
  return out;
}

// ---------- 14 days later (simulated) ----------
// The next bills and sales are generated, saved like any other bill, and read back by the same calculation code.
async function advance(q, who) {
  const { D, S } = await load(q, who.ws), cases = await casesOf(q, who.ws), to = addDays(D.TODAY, 14), added = [], waiting = cases.filter(c => c.status === 'checking');
  const by = i => waiting.find(c => c.item === i), rateFor = (item, now) => {
    const c = by(item); if (!c) return now;
    if (c.act === 'query') return c.data.target;
    if (c.act === 'match') return Math.min(now, D.outcome.supplier[item] && c.data.target <= D.outcome.supplier[item].price ? D.outcome.supplier[item].price : c.data.target);
    return now;
  };
  const taken = new Set(D.bills.map(b => b.supplier + '|' + b.no));
  const nextNo = (sup, prev) => { let no = prev; do no = no.replace(/(\d+)(\D*)$/, (_, n, t) => String(+n + 7).padStart(n.length, '0') + t); while (taken.has(sup + '|' + no) && /\d/.test(no)); taken.add(sup + '|' + no); return no; };
  const push = (supplier, date, no, lines, credit = 0) => added.push([who.ws, `${supplier}-${date}-${crypto.randomBytes(2).toString('hex')}`, supplier, date, no, JSON.stringify(lines), 'read', 'simulated', 'Simulation', credit]);
  const VEG = { tomato: [46, 38, 34, 36], beans: [12] };
  for (const sid of Object.keys(D.suppliers)) {
    const list = D.bills.filter(b => b.supplier === sid && !b.unread); if (!list.length) continue;
    const last = list.at(-1), days = [...new Set(list.map(b => b.date))], gap = days.length > 1 ? Math.max(1, Math.round((Date.parse(days.at(-1)) - Date.parse(days.at(-2))) / 864e5)) : 7;
    let no = last.no, first = true;
    for (let day = addDays(last.date, gap), k = 0; day <= to && k < 14; day = addDays(day, gap)) {
      if (day <= D.TODAY) continue;
      const lines = last.lines.filter(l => { const r = D.readings[l.raw]; return r?.item && by(r.item)?.act !== 'switch'; }).map(l => {
        const r = D.readings[l.raw], price = l.rate / r.per, rate = r.item === 'tomato' ? VEG.tomato[k % 4] : rateFor(r.item, price) * r.per;
        return { raw: l.raw, qty: r.item === 'beans' ? Math.min(l.qty, 12) : l.qty, rate: Math.round(rate * 100) / 100 };
      });
      if (lines.length) { no = nextNo(sid, no); push(sid, day, no, lines, first ? waiting.filter(c => c.act === 'query' && last.lines.some(l => D.readings[l.raw]?.item === c.item)).reduce((s, c) => s + c.data.credit, 0) : 0); first = false; }
      k++;
    }
  }
  for (const c of waiting.filter(c => c.act === 'switch')) {
    const sid = 'new_' + c.item, raw = { chicken: 'Chicken boneless', mozz: 'Mozz Block 1KG' }[c.item] || nameOf(D, c.item);
    if (!has(D.suppliers, sid)) await q.run('INSERT INTO suppliers VALUES(?,?,?,?)', [who.ws, sid, c.data.supplier, c.data.supplier]);
    if (!D.readings[raw]) await q.run('INSERT INTO names VALUES(?,?,?,1,?,?,?,?)', [who.ws, raw, c.item, 'high', null, 'ai', null]);
    const week = Math.max(1, Math.round(c.data.use * 12 / 52));
    push(sid, addDays(D.TODAY, 5), 'TR-1', [{ raw, qty: week, rate: c.data.target }]); push(sid, addDays(D.TODAY, 12), 'TR-2', [{ raw, qty: week, rate: c.data.target }]);
  }
  await DB.insert(q, 'bills', 'ws,id,supplier,date,no,lines,status,source,added_by,credit', added);
  await q.run('UPDATE workspaces SET today = ? WHERE id = ?', [to, who.ws]);
  const after = (await load(q, who.ws)).D;
  const raised = Object.fromEntries(waiting.filter(c => c.act === 'price').flatMap(c => c.data.plan.changes.map(x => [x.id, D.outcome.plates[x.id] ?? -0.02])));
  await DB.insert(q, 'sales', 'ws,dish,from_day,to_day,plates,change', Object.entries(D.dishes).map(([id, d]) => [who.ws, id, D.TODAY, to, Math.round(d.plates * 14 * 12 / 365 * (1 + (raised[id] || 0))), raised[id] || 0]));
  for (const c of waiting) {
    let r;
    if (c.act === 'price') { const x = E.result({ ...D, outcome: { plates: Object.fromEntries(c.data.plan.changes.map(p => [p.id, raised[p.id]])) } }, null, 'price', c.data.plan); r = { rows: x.rows, monthly: x.monthly }; }
    else { const p = E.points(after, c.item).at(-1); r = { price: p.price, bill: p.no, on: p.date, monthly: Math.max(0, (c.data.now - p.price) * c.data.use), credit: c.data.credit && c.act === 'query' ? c.data.credit : 0, ok: p.price < c.data.now * 0.995 }; }
    await q.run(`UPDATE cases SET status = 'closed', result = ?, closed_day = ? WHERE id = ?`, [JSON.stringify(r), to, c.id]);
  }
  const me = { ...who, today: to };
  await audit(q, me, 'Moved ahead 14 days', `${added.length} simulated bills and 14 days of simulated sales added`);
  if (waiting.length) await audit(q, { ...me, name: 'Agent', role: 'agent' }, 'Results checked', `${waiting.length} approved action${waiting.length > 1 ? 's' : ''} compared with new bills and sales`);
  return { today: to, bills_added: added.length, checked: waiting.length };
}

// ---------- routes ----------
const routes = [];
const route = (method, pattern, can, summary, fn) => routes.push({ method, pattern, can, summary, fn, re: new RegExp('^' + pattern.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)') + '$') });
const saveSettings = (q, ws, S) => q.run('UPDATE workspaces SET settings = ? WHERE id = ?', [JSON.stringify(S), ws]);
const itemOr404 = (D, i) => { if (!has(D.items, i)) throw new ApiError(404, 'not_found', 'No such item.'); return i; };

route('POST', '/v1/auth/login', null, 'Sign in. Opens a new copy of the sample cafe unless a workspace is given.', async ({ body }) => {
  const id = str(body.username, 40, 'Username').toLowerCase(), pw = String(body.password || '');
  const wanted = typeof body.workspace === 'string' ? await db.get('SELECT id FROM workspaces WHERE id = ?', [body.workspace]) : null;
  if (!wanted && !(USERS.some(u => u[0] === id) && checkPassword(pw, DEMO_HASH))) throw new ApiError(401, 'bad_login', 'Wrong username or password.');
  const ws = wanted ? wanted.id : await createWorkspace();
  const u = await db.get('SELECT * FROM users WHERE ws = ? AND id = ? AND active = 1', [ws, id]);
  if (!u || !checkPassword(pw, u.password_hash)) throw new ApiError(401, 'bad_login', 'Wrong username or password.');
  const token = crypto.randomBytes(24).toString('hex');
  await db.run('DELETE FROM sessions WHERE expires_at < ?', [new Date().toISOString()]);
  await db.run('INSERT INTO sessions VALUES(?,?,?,?)', [sha(token), ws, u.id, new Date(Date.now() + SESSION_HOURS * 36e5).toISOString()]);
  return { token, workspace: ws, user: { id: u.id, name: u.name, role: u.role } };
});
route('POST', '/v1/auth/logout', 'read', 'Sign out', async ({ who }) => { await db.run('DELETE FROM sessions WHERE token_hash = ?', [who.token]); return { ok: true }; });

route('GET', '/v1/summary', 'read', 'Open cases, checked items and headline figures', async ({ who }) => {
  const { D, S } = await load(db, who.ws), cases = await casesOf(db, who.ws), b = board(D, S, cases);
  return { today: D.TODAY, cafe: D.cafe, paused: S.paused, user: { id: who.id, name: who.name, role: who.role }, sales: E.monthlySales(D), lost: b.open.reduce((s, a) => s + a.impact, 0),
    open: b.open.map(a => caseHead(D, S, a, cases)), new_bills: D.bills.filter(x => x.unread).map(x => ({ id: x.id, no: x.no, date: x.date, supplier: D.suppliers[x.supplier].name })),
    needs_match: needsMatch(D), decided: cases.filter(c => ['checking', 'closed', 'rejected'].includes(c.status)).map(c => ({ id: c.id, item: c.item, name: nameOf(D, c.item), label: c.label, status: c.status, by: c.by_user, day: c.day })),
    quiet: b.quiet.map(a => ({ item: a.item, name: nameOf(D, a.item), unit: D.items[a.item].unit, now: a.now, status: a.status, why: a.why, trend: a.points.map(p => p.price) })), reader: READER.aiOn() ? 'claude' : 'rules' };
});

route('GET', '/v1/bills', 'read', 'List bills, newest first. Filters: supplier, q', async ({ who, url }) => {
  const { D } = await load(db, who.ws), sup = url.searchParams.get('supplier'), text = (url.searchParams.get('q') || '').toLowerCase();
  const rows = D.bills.filter(b => (!sup || b.supplier === sup) && (!text || (b.no + ' ' + D.suppliers[b.supplier].name + ' ' + b.lines.map(l => l.raw + ' ' + (D.readings[l.raw]?.item || '')).join(' ')).toLowerCase().includes(text))).reverse();
  return { total: rows.length, read: D.bills.filter(b => !b.unread).length, suppliers: Object.entries(D.suppliers).map(([id, s]) => ({ id, name: s.name })), items: Object.entries(D.items).map(([id, i]) => ({ id, name: i.name, unit: i.unit })),
    data: rows.map(b => ({ id: b.id, no: b.no, date: b.date, supplier: D.suppliers[b.supplier].name, total: b.lines.reduce((s, l) => s + l.qty * l.rate, 0), status: b.unread ? 'new' : lineView(D, b).some(l => l.needs) ? 'needs_match' : 'read', source: b.source })) };
});
route('GET', '/v1/bills/{id}', 'read', 'One bill with each line and its unit price', async ({ who, m }) => {
  const { D } = await load(db, who.ws), b = D.bills.find(x => x.id === m.id); if (!b) throw new ApiError(404, 'not_found', 'No such bill.');
  return { id: b.id, no: b.no, date: b.date, supplier: D.suppliers[b.supplier].name, status: b.unread ? 'new' : 'read', source: b.source, added_by: b.added_by, credit: b.credit, lines: b.unread ? b.lines : lineView(D, b) };
});
route('POST', '/v1/bills/{id}/read', 'edit', 'Read a new bill and check its prices', async ({ who, m }) => db.tx(async q => {
  const before = await load(q, who.ws); if (before.S.paused) throw new ApiError(409, 'agent_paused', 'The agent is paused. Resume it in Controls.');
  const n = await q.run(`UPDATE bills SET status = 'read' WHERE ws = ? AND id = ? AND status = 'new'`, [who.ws, m.id]); if (!n.changes) throw new ApiError(409, 'already_read', 'This bill is already read.');
  const cases = await casesOf(q, who.ws), was = board(before.D, before.S, cases).open.map(a => a.item), { D, S } = await load(q, who.ws), b = D.bills.find(x => x.id === m.id), opened = board(D, S, cases).open.filter(a => !was.includes(a.item));
  const agent = { ...who, name: 'Agent', role: 'agent' }, left = lineView(D, b).filter(l => l.needs).length;
  await audit(q, agent, 'Bill read', `${b.no}, ${D.suppliers[b.supplier].name}${left ? `. ${left} line needs a match` : ''}`);
  for (const a of opened) await audit(q, agent, 'Case opened', `${nameOf(D, a.item)}: ${E.rate(a.base)} to ${E.rate(a.now)}`);
  return { ok: true, opened: opened.map(a => a.item), needs_match: left };
}));
route('POST', '/v1/read', 'edit', 'Turn bill text or a photo into lines. Nothing is saved', async ({ who, body }) => {
  const { D } = await load(db, who.ws), prices = E.pricesNow(D, {});
  let out, how;
  if (body.image) {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(body.media_type)) throw bad('bad_image', 'Use a JPG, PNG or WebP photo.');
    if (!READER.aiOn()) throw new ApiError(409, 'no_ai_key', 'Photo reading needs an AI key on this server. Use the sample photo or paste the bill text.');
    if (!/^[A-Za-z0-9+/=]+$/.test(body.image)) throw bad('bad_image', 'The photo could not be opened.');
  }
  if (body.sample) { how = 'stored'; out = { ...SEED.photo }; }
  else if (body.image || (body.text && READER.aiOn())) {
    try { out = await READER.claude(body.image ? { image: body.image, media_type: body.media_type } : { text: str(body.text, 4000, 'Bill text') }); how = 'claude'; }
    catch (e) { console.error('reader:', e.message); if (body.image) throw e.limit ? new ApiError(429, 'daily_limit', 'The daily limit for AI reading is used up. Paste the bill text.') : new ApiError(502, 'reading_failed', 'The photo could not be read. Try again or paste the bill text.'); }
  }
  if (!out) { const p = READER.parse(str(body.text, 4000, 'Bill text')); out = { lines: p.lines, skipped: p.skipped }; how = 'rules'; if (!p.lines.length) throw bad('no_lines', 'No bill lines found. Write one line per item: name, quantity, rate.'); }
  const lines = (out.lines || []).slice(0, 30).map(l => {
    const raw = String(l.raw || '').slice(0, 80).trim(), known = D.readings[raw], g = known && known.item ? { ...known, sure: 'known' } : how === 'rules' ? READER.suggest(raw, l.unit) : { item: l.item && has(D.items, l.item) ? l.item : null, per: Number(l.per) > 0 ? Number(l.per) : 1, sure: l.sure === 'high' && l.item ? 'ai' : 'low', note: l.note || '' };
    const price = g.item && l.rate != null ? l.rate / g.per : null, change = price != null && prices[g.item] ? price / prices[g.item] - 1 : null;
    return { raw, qty: l.qty ?? null, rate: l.rate ?? null, amount: l.amount ?? null, unit: l.unit || '', item: g.item, per: g.per, sure: g.sure, note: String(g.note || '').slice(0, 120), price, change, mismatch: l.amount != null && l.qty != null && l.rate != null && Math.abs(l.qty * l.rate - l.amount) > 1, unusual: change != null && Math.abs(change) > 0.6 };
  });
  return { read_by: how, supplier: out.supplier || null, no: out.no || null, date: isDay(out.date) ? out.date : null, lines, skipped: out.skipped || [] };
});
route('POST', '/v1/bills', 'edit', 'Save a bill and its confirmed matches, then check prices', async ({ who, body }) => db.tx(async q => {
  const { D, S } = await load(q, who.ws), cases = await casesOf(q, who.ws), was = board(D, S, cases).open.map(a => a.item);
  const supplier = str(body.supplier, 60, 'Supplier'), no = str(body.no, 30, 'Bill number'), date = body.date;
  if (!isDay(date)) throw bad('bad_date', 'Bill date is required.'); if (date > D.TODAY) throw bad('bad_date', `Bill date is after today (${D.TODAY}).`);
  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 30) throw bad('no_lines', 'Add between 1 and 30 lines.');
  let sid = has(D.suppliers, supplier) ? supplier : Object.keys(D.suppliers).find(k => D.suppliers[k].name.toLowerCase() === supplier.toLowerCase());
  if (sid && D.bills.some(b => b.supplier === sid && b.no.toLowerCase() === no.toLowerCase())) throw new ApiError(409, 'duplicate_bill', `Bill ${no} from ${D.suppliers[sid].name} is already saved.`);
  const lines = [], names = new Map();
  body.lines.forEach((l, i) => {
    const at = `Line ${i + 1}`, raw = str(l.raw, 80, `${at} name`), qty = between(l.qty, 0.001, 1e5, `${at} quantity`), rate = between(l.rate, 0.01, 1e6, `${at} rate`);
    if (l.amount != null && l.amount !== '' && Math.abs(qty * rate - Number(l.amount)) > 1) throw bad('amount_mismatch', `${at}: ${qty} x ${rate} is not ${l.amount}. Correct the quantity or rate.`);
    lines.push({ raw, qty, rate });
    if (l.item) names.set(raw, [itemOr404(D, l.item), between(l.per ?? 1, 0.001, 1000, `${at} pack size`), l.sure === 'ai' ? 'ai' : 'user']); else if (l.ignore) names.set(raw, [null, 1, 'ignored']);
  });
  if (!sid) { sid = 's_' + crypto.randomBytes(4).toString('hex'); await q.run('INSERT INTO suppliers VALUES(?,?,?,?)', [who.ws, sid, supplier, supplier]); }
  for (const [raw, [item, per, source]] of names) { const k = D.readings[raw]; if (k && k.item === item && Math.abs(k.per - per) < 1e-9) continue; await setName(q, who, raw, item, per, source); }
  const id = `${sid}-${date}-${crypto.randomBytes(3).toString('hex')}`;
  await q.run('INSERT INTO bills(ws,id,supplier,date,no,lines,status,source,added_by) VALUES(?,?,?,?,?,?,?,?,?)', [who.ws, id, sid, date, no, JSON.stringify(lines), S.paused ? 'new' : 'read', 'added', who.name]);
  await audit(q, who, 'Bill added', `${no}, ${has(D.suppliers, sid) ? D.suppliers[sid].name : supplier}, ${lines.length} line${lines.length > 1 ? 's' : ''}`);
  const x = await load(q, who.ws), opened = board(x.D, x.S, cases).open.filter(a => !was.includes(a.item));
  for (const a of opened) await audit(q, { ...who, name: 'Agent', role: 'agent' }, 'Case opened', `${nameOf(x.D, a.item)}: ${E.rate(a.base)} to ${E.rate(a.now)}`);
  return [201, { id, opened: opened.map(a => a.item), checked: lines.map(l => x.D.readings[l.raw]?.item).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i && E.points(x.D, v).length > 3).map(i => { const a = E.assess(x.D, i, x.S); return { item: i, name: nameOf(x.D, i), status: a.status, why: a.why }; }) }];
}));
async function setName(q, who, raw, item, per, source) {
  await q.run('DELETE FROM names WHERE ws = ? AND raw = ?', [who.ws, raw]);
  await q.run('INSERT INTO names VALUES(?,?,?,?,?,?,?,?)', [who.ws, raw, item, per, 'high', null, source, source === 'ai' ? null : who.name]);
}
route('PUT', '/v1/names', 'edit', 'Match a bill name to an item, or ignore it. Used for every later bill', async ({ who, body }) => db.tx(async q => {
  const { D } = await load(q, who.ws), raw = str(body.raw, 80, 'Bill name'), item = body.item ? itemOr404(D, body.item) : null, per = item ? between(body.per ?? 1, 0.001, 1000, 'Pack size') : 1;
  if (!D.bills.some(b => b.lines.some(l => l.raw === raw))) throw new ApiError(404, 'not_found', 'No bill has that name.');
  await setName(q, who, raw, item, per, item ? 'user' : 'ignored');
  await audit(q, who, item ? 'Name matched' : 'Name ignored', item ? `${raw} = ${nameOf(D, item)}, ${per} ${D.items[item].unit} each` : raw); return { ok: true };
}));

const caseView = (D, S, a, cases) => {
  const o = optionsOf(D, a, S);
  return { ...caseHead(D, S, a, cases), use: a.use, run: a.run, points: a.points, last: a.last, agreed: a.deal || null, quote: o.quote || null, dishes: dishRows(D, a, S).map(r => ({ ...r, locked: S.locked.includes(r.id), be: Object.fromEntries([5, 10, 15, 20].map(x => [x, E.breakEven(D, x, r.margin)])) })),
    options: o.list, pick: o.pick, reason: o.why, plan: Object.fromEntries(o.plan.changes.map(c => [c.id, c.raise])), max_raise: S.maxRaise, past: { ...D.evidence.pastPrice, dish: D.dishes[D.evidence.pastPrice.dish].name }, gst: D.cafe.gst, supplier: D.suppliers[D.items[a.item].supplier].name,
    drafts: Object.fromEntries(o.list.filter(x => ['query', 'match', 'switch'].includes(x.key)).map(x => [x.key, { to: x.key === 'switch' ? o.quote.supplier : D.suppliers[D.items[a.item].supplier].name, en: W.write(D, a, o, x.key, 'en'), hi: W.write(D, a, o, x.key, 'hi') }])),
    allowed: W.allowed(D, a, o), proposal: (cases.filter(c => c.item === a.item && c.status === 'proposed').at(-1) || {}).data || null };
};
route('GET', '/v1/cases/{item}', 'read', 'One price rise: evidence, dishes affected, options and drafts', async ({ who, m }) => {
  const { D, S } = await load(db, who.ws), cases = await casesOf(db, who.ws), b = board(D, S, cases); itemOr404(D, m.item);
  const a = b.open.find(x => x.item === m.item), done = b.last(m.item);
  if (a) return { status: 'open', case: caseView(D, S, a, cases) };
  if (done) return { status: done.status, name: nameOf(D, m.item), unit: D.items[m.item].unit, decision: done };
  throw new ApiError(404, 'not_found', 'No open case for this item.');
});
route('POST', '/v1/cases/{item}/decision', 'edit', 'Approve an action (owner), or propose it (manager)', async ({ who, m, body }) => db.tx(async q => {
  const { D, S } = await load(q, who.ws), cases = await casesOf(q, who.ws), a = board(D, S, cases).open.find(x => x.item === m.item); if (!a) throw new ApiError(409, 'not_open', 'This item has no open case.');
  const owner = CAN.approve.includes(who.role), o = optionsOf(D, a, S), data = snapshot(a); let label, status = 'checking';
  if (body.act === 'reject') {
    if (!owner) throw new ApiError(403, 'owner_only', 'Only the owner can reject a case.');
    if (!REASONS.includes(body.reason)) throw bad('missing', 'Choose a reason.');
    data.reason = body.reason; label = 'Rejected: ' + body.reason.toLowerCase(); status = 'rejected';
    if (body.reason === 'Wrong match') for (const raw of new Set(a.points.slice(-a.run).map(p => p.raw))) await q.run(`UPDATE names SET item = NULL, sure = 'low', note = 'Match rejected by owner.', source = 'rejected' WHERE ws = ? AND raw = ?`, [who.ws, raw]);
  } else {
    if (!ACTS.includes(body.act) || !o.list.some(x => x.key === body.act)) throw bad('unknown_action', 'That action is not available for this case.');
    if (body.act === 'price') { data.plan = buildPlan(D, a, S, body.raises); if (!data.plan.changes.length) throw bad('missing', 'Choose at least one dish to change.'); data.raises = body.raises; label = 'New prices: ' + data.plan.changes.map(c => `${c.name} ₹${c.to}`).join(', '); }
    else if (body.act === 'absorb') { label = 'Prices kept as they are'; status = 'closed'; }
    else {
      const text = str(body.text, 1000, 'Message'), unknown = E.unknownNumbers(text, W.allowed(D, a, o));
      if (unknown.length && !body.confirm_figures) throw new ApiError(409, 'unknown_figures', `Not on any bill: ${unknown.join(', ')}.`, { figures: unknown });
      Object.assign(data, { text, supplier: body.act === 'switch' ? o.quote.supplier : D.suppliers[D.items[a.item].supplier].name, target: body.act === 'query' ? a.deal.price : o.quote.price }); label = o.list.find(x => x.key === body.act).label;
    }
    if (!owner) { status = 'proposed'; }
  }
  if (!owner || status !== 'proposed') await q.run(`UPDATE cases SET status = 'replaced' WHERE ws = ? AND item = ? AND status = 'proposed'`, [who.ws, m.item]);
  data.act = body.act;
  await DB.insert(q, 'cases', 'ws,item,act,label,status,data,result,by_user,day,closed_day', [[who.ws, m.item, body.act, label, status, JSON.stringify(data), status === 'closed' ? JSON.stringify({ ok: true, monthly: 0 }) : null, who.name, D.TODAY, status === 'closed' ? D.TODAY : null]]);
  const id = Number((await q.get('SELECT MAX(id) AS id FROM cases WHERE ws = ?', [who.ws])).id);
  if (status === 'checking') {
    if (body.act === 'price') for (const c of data.plan.changes) await q.run('UPDATE dishes SET price = ? WHERE ws = ? AND id = ?', [c.to, who.ws, c.id]);
    else await DB.insert(q, 'outbox', 'ws,case_id,recipient,body,status,day', [[who.ws, id, data.supplier, data.text, 'Not sent (demo)', D.TODAY]]);
  }
  await audit(q, who, { proposed: 'Action proposed', rejected: 'Case rejected' }[status] || 'Action approved', `${nameOf(D, m.item)}: ${label}`);
  return [201, { id, status, label }];
}));
route('DELETE', '/v1/cases/{item}/decision', 'approve', 'Undo a decision that has no result yet', async ({ who, m }) => db.tx(async q => {
  const { D } = await load(q, who.ws), c = (await casesOf(q, who.ws)).filter(x => x.item === m.item && ['checking', 'rejected'].includes(x.status) || x.item === m.item && x.act === 'absorb' && x.status === 'closed').at(-1); if (!c) throw new ApiError(409, 'nothing_to_undo', 'There is no decision to undo.');
  if (c.act === 'price') for (const x of c.data.plan.changes) await q.run('UPDATE dishes SET price = ? WHERE ws = ? AND id = ?', [x.price, who.ws, x.id]);
  await q.run(`UPDATE cases SET status = 'undone' WHERE id = ?`, [c.id]); await q.run('DELETE FROM outbox WHERE ws = ? AND case_id = ?', [who.ws, c.id]);
  await audit(q, who, 'Decision undone', `${nameOf(D, m.item)}: ${c.label}`); return { ok: true, note: c.data.reason === 'Wrong match' ? 'Match the bill name again in Bills.' : null };
}));

route('GET', '/v1/results', 'read', 'Approved actions compared with later bills and sales', async ({ who }) => {
  const { D, S } = await load(db, who.ws), cases = await casesOf(db, who.ws), r = results(cases, S);
  return { today: D.TODAY, ...r, cases: r.cases.map(c => ({ ...c, name: nameOf(D, c.item), unit: D.items[c.item].unit })), lessons: lessons(D, cases, S), sales: await db.all('SELECT dish,from_day,to_day,plates,change FROM sales WHERE ws = ? ORDER BY id DESC LIMIT 9', [who.ws]), outbox: await db.all('SELECT recipient,body,status,day FROM outbox WHERE ws = ? ORDER BY id DESC', [who.ws]) };
});
route('POST', '/v1/results/{dish}', 'approve', 'Keep a new menu price, or go back to the old one', async ({ who, m, body }) => db.tx(async q => {
  const { D, S } = await load(q, who.ws), c = (await casesOf(q, who.ws)).filter(x => x.status === 'closed' && x.act === 'price' && x.result.rows.some(r => r.id === m.dish)).at(-1); if (!c) throw new ApiError(404, 'not_found', 'No price result for that dish.');
  if (!['keep', 'back'].includes(body.choice)) throw bad('missing', 'Choose keep or back.'); if ((S.kept || {})[m.dish]) throw new ApiError(409, 'already_decided', 'Already decided.');
  const r = c.result.rows.find(x => x.id === m.dish); S.kept = { ...S.kept, [m.dish]: body.choice };
  if (body.choice === 'back') { await q.run('UPDATE dishes SET price = ? WHERE ws = ? AND id = ?', [r.price, who.ws, m.dish]); if (!S.locked.includes(m.dish)) S.locked.push(m.dish); }
  await saveSettings(q, who.ws, S); await audit(q, who, body.choice === 'back' ? 'Price put back' : 'New price kept', `${D.dishes[m.dish].name}: ₹${body.choice === 'back' ? r.price : r.to}`); return { ok: true };
}));

route('GET', '/v1/metrics', 'read', 'North Star Metric, input metrics, guardrails and the fixed-rule comparison', async ({ who }) => {
  const { D, S } = await load(db, who.ws), cases = await casesOf(db, who.ws), r = results(cases, S), read = D.bills.filter(b => !b.unread), lines = read.flatMap(b => lineView(D, b)), opened = new Set([...cases.filter(c => c.status !== 'undone').map(c => c.item), ...board(D, S, cases).open.map(a => a.item)]);
  const done = cases.filter(c => ['checking', 'closed', 'rejected'].includes(c.status)), closed = cases.filter(c => c.status === 'closed' && c.act !== 'absorb'), rows = closed.filter(c => c.act === 'price').flatMap(c => c.result.rows), worked = closed.filter(c => monthly(c, S.kept || {}) > 0).length;
  const pauses = Number((await db.get(`SELECT COUNT(*) AS n FROM audit WHERE ws = ? AND action = 'Agent paused'`, [who.ws])).n);
  const known = { ...D, bills: read.map(b => ({ ...b, lines: b.lines.filter(l => D.readings[l.raw]) })) }, rules = E.fixedRules(known), real = ['chicken', 'mozz', 'bun'];
  const T = 'From this workspace', M = 'Simulated outcome', of = (a, b) => ({ value: b ? Math.round(a / b * 100) + '%' : 'No data yet', detail: `${a} of ${b}` });
  return { north_star: { name: 'Margin recovered a month', value: closed.length ? E.inr(r.got) : 'No data yet', detail: closed.length ? `${Math.round(r.share * 100)}% of ${E.inr(r.lost)} acted on` : 'Needs an approved action and later bills', source: M },
    groups: [{ name: 'Input metrics', rows: [{ name: 'Bills read', ...of(read.length, D.bills.length), source: T }, { name: 'Lines matched without correction', ...of(lines.filter(l => l.item && l.source === 'ai').length, lines.length), source: T }, { name: 'Alerts decided', ...of(new Set(done.map(c => c.item)).size, opened.size), source: T }, { name: 'Approved actions that recovered money', ...of(worked, closed.length), source: M }] },
      { name: 'Guardrails', rows: [{ name: 'Raised dishes past break-even', ...of(rows.filter(x => x.past).length, rows.length), source: M }, { name: 'Cases rejected as a wrong match', ...of(cases.filter(c => c.status === 'rejected' && c.data.reason === 'Wrong match').length, done.length), source: T }, { name: 'Times the agent was paused', value: String(pauses), detail: 'Since the workspace was opened', source: T }] }],
    rules: { bills: D.bills.filter(b => b.source === 'sample' && !b.unread).length, note: 'Three problems were planted in the sample bills, so this is not an accuracy result.', rows: [{ name: 'Bill total up more than 5%', alerts: rules.byTotal.length, found: 'Item not named' }, { name: 'Printed rate up more than 5%', alerts: rules.byLine.length, found: `${new Set(rules.byLine.filter(x => real.includes(x.item)).map(x => x.item)).size} of 3 found` }, { name: 'This agent', alerts: opened.size, found: `${real.filter(i => opened.has(i)).length} of 3 found` }] } };
});

route('GET', '/v1/settings', 'read', 'Limits, locked dishes, portions, agreed rates and quotes', async ({ who }) => {
  const { D, S } = await load(db, who.ws);
  return { settings: S, dishes: Object.entries(D.dishes).map(([id, d]) => ({ id, name: d.name, price: d.price, plates: d.plates, use: d.use, locked: S.locked.includes(id) })), items: Object.entries(D.items).map(([id, i]) => ({ id, name: i.name, unit: i.unit })), agreed: D.evidence.agreed, quotes: D.evidence.quotes };
});
route('PATCH', '/v1/settings', 'approve', 'Change limits, lock a dish, set a portion, pause or resume', async ({ who, body }) => db.tx(async q => {
  const { D, S } = await load(q, who.ws), L = { tolerance: ['Ignore price changes up to', 1, 30, '%'], minImpact: ['Ignore losses below', 0, 20000, ' a month'], maxRaise: ['Largest menu price raise', 1, 15, '%'] };
  for (const [k, [name, lo, hi, u]] of Object.entries(L)) if (has(body, k)) { S[k] = between(body[k], lo, hi, name); await audit(q, who, 'Limit changed', `${name} ${k === 'minImpact' ? '₹' : ''}${S[k]}${u}`); }
  if (has(body, 'paused')) { S.paused = Boolean(body.paused); await audit(q, who, S.paused ? 'Agent paused' : 'Agent resumed', ''); }
  if (body.lock) { const { dish, on } = body.lock; if (!has(D.dishes, dish)) throw new ApiError(404, 'not_found', 'No such dish.'); S.locked = S.locked.filter(x => x !== dish); if (on) S.locked.push(dish); await audit(q, who, on ? 'Dish locked' : 'Dish unlocked', D.dishes[dish].name); }
  if (body.portion) { const { dish, item, amount } = body.portion; if (!has(D.dishes, dish) || !has(D.dishes[dish].use, item)) throw new ApiError(404, 'not_found', 'That dish does not use this item.'); const u = D.dishes[dish].use; u[item] = between(amount, 0.001, 10, 'Portion'); await q.run('UPDATE dishes SET uses = ? WHERE ws = ? AND id = ?', [JSON.stringify(u), who.ws, dish]); await audit(q, who, 'Portion changed', `${D.dishes[dish].name}: ${nameOf(D, item)} ${u[item]} ${D.items[item].unit}`); }
  await saveSettings(q, who.ws, S); return { settings: S };
}));
route('POST', '/v1/notes', 'edit', 'Add an agreed rate or a supplier quote', async ({ who, body }) => db.tx(async q => {
  const { D } = await load(q, who.ws), item = itemOr404(D, body.item), kind = body.kind; if (!['agreed', 'quote'].includes(kind)) throw bad('missing', 'Choose agreed rate or quote.');
  const price = between(body.price, 0.01, 1e5, 'Price'), supplier = str(body.supplier, 60, 'Supplier'), until = kind === 'agreed' ? body.until : null; if (kind === 'agreed' && !(isDay(until) && until >= D.TODAY)) throw bad('bad_date', 'Give an end date from today onwards.');
  if (kind === 'agreed') await q.run(`DELETE FROM notes WHERE ws = ? AND kind = 'agreed' AND item = ?`, [who.ws, item]);
  await DB.insert(q, 'notes', 'ws,kind,item,supplier,price,day,until,body,added_by', [[who.ws, kind, item, supplier, price, D.TODAY, until, String(body.text || '').slice(0, 300), who.name]]);
  await audit(q, who, kind === 'agreed' ? 'Agreed rate added' : 'Quote added', `${nameOf(D, item)}: ${E.rate(price)}, ${supplier}`); return [201, { ok: true }];
}));
route('DELETE', '/v1/notes/{id}', 'edit', 'Remove an agreed rate or quote', async ({ who, m }) => { const n = await db.run('DELETE FROM notes WHERE ws = ? AND id = ?', [who.ws, Number(m.id) || 0]); if (!n.changes) throw new ApiError(404, 'not_found', 'Not found.'); await audit(db, who, 'Agreed rate or quote removed', ''); return { ok: true }; });

route('GET', '/v1/users', 'approve', 'People in this cafe', async ({ who }) => ({ data: await db.all('SELECT id,name,role,active FROM users WHERE ws = ? ORDER BY id', [who.ws]) }));
route('POST', '/v1/users', 'approve', 'Add a person', async ({ who, body }) => {
  const id = str(body.username, 20, 'Username').toLowerCase(), name = str(body.name, 40, 'Name'), pw = String(body.password || ''); if (!/^[a-z][a-z0-9_]+$/.test(id)) throw bad('bad_username', 'Use letters, numbers and underscores for the username.'); if (pw.length < 8) throw bad('weak_password', 'Use a password of 8 characters or more.'); if (!ROLES.includes(body.role)) throw bad('missing', 'Choose a role.');
  if (await db.get('SELECT id FROM users WHERE ws = ? AND id = ?', [who.ws, id])) throw new ApiError(409, 'exists', 'That username is taken.');
  if (Number((await db.get('SELECT COUNT(*) AS n FROM users WHERE ws = ?', [who.ws])).n) >= 20) throw bad('too_many', 'This cafe already has 20 people.');
  await db.run('INSERT INTO users VALUES(?,?,?,?,?,1)', [who.ws, id, name, body.role, hashPassword(pw)]); await audit(db, who, 'Person added', `${name}, ${body.role}`); return [201, { id }];
});
route('PATCH', '/v1/users/{id}', 'approve', 'Change a role or turn access on or off', async ({ who, m, body }) => db.tx(async q => {
  const u = await q.get('SELECT * FROM users WHERE ws = ? AND id = ?', [who.ws, m.id]); if (!u) throw new ApiError(404, 'not_found', 'No such person.');
  const role = has(body, 'role') ? body.role : u.role, active = has(body, 'active') ? (body.active ? 1 : 0) : u.active; if (!ROLES.includes(role)) throw bad('missing', 'Choose a role.');
  if (u.role === 'owner' && u.active && (role !== 'owner' || !active) && Number((await q.get(`SELECT COUNT(*) AS n FROM users WHERE ws = ? AND role = 'owner' AND active = 1`, [who.ws])).n) < 2) throw new ApiError(409, 'last_owner', 'The cafe needs at least one owner.');
  await q.run('UPDATE users SET role = ?, active = ? WHERE ws = ? AND id = ?', [role, active, who.ws, m.id]); if (!active) await q.run('DELETE FROM sessions WHERE ws = ? AND user_id = ?', [who.ws, m.id]);
  await audit(q, who, 'Person changed', `${u.name}: ${role}, ${active ? 'active' : 'no access'}`); return { ok: true };
}));
route('GET', '/v1/activity', 'read', 'Everything the agent and people did', async ({ who, url }) => { const before = Number(url.searchParams.get('before')) || 1e15, data = await db.all('SELECT id,day,at,actor,role,action,detail FROM audit WHERE ws = ? AND id < ? ORDER BY id DESC LIMIT 40', [who.ws, before]); return { data, next: data.length === 40 ? Number(data.at(-1).id) : null }; });
route('POST', '/v1/demo/advance', 'edit', 'Demo: add 14 days of simulated bills and sales', async ({ who }) => db.tx(q => advance(q, who)));
route('POST', '/v1/demo/reset', 'approve', 'Demo: put the sample cafe back to the start', async ({ who }) => db.tx(async q => { await DB.clear(q, who.ws); await q.run('UPDATE workspaces SET today = ?, settings = ? WHERE id = ?', [SEED.TODAY, JSON.stringify(SEED.settings), who.ws]); await fill(q, who.ws); await audit(q, { ...who, today: SEED.TODAY }, 'Demo reset', ''); return { ok: true }; }));
route('GET', '/v1/endpoints', 'read', 'This list', async () => ({ data: routes.map(r => ({ method: r.method, path: r.pattern, role: r.can === 'approve' ? 'Owner' : r.can === 'edit' ? 'Owner, manager' : r.can ? 'Everyone signed in' : 'Public', summary: r.summary })) }));

// ---------- http ----------
async function identify(token) {
  if (!token) return null; const h = sha(token);
  const s = await db.get('SELECT s.ws, s.user_id, s.expires_at, u.name, u.role, u.active, w.today FROM sessions s JOIN users u ON u.ws = s.ws AND u.id = s.user_id JOIN workspaces w ON w.id = s.ws WHERE s.token_hash = ?', [h]);
  if (!s || !s.active || s.expires_at < new Date().toISOString()) return null;
  return { ws: s.ws, id: s.user_id, name: s.name, role: s.role, today: s.today, token: h };
}
const hits = new Map();
function limited(key, max) { const t = Date.now(), a = (hits.get(key) || []).filter(x => t - x < 60_000); a.push(t); hits.set(key, a); if (hits.size > 5000) for (const [k, v] of hits) if (t - v.at(-1) > 60_000) hits.delete(k); return a.length > max; }
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };
const FILES = Object.fromEntries(fs.readdirSync(path.join(__dirname, 'public')).filter(f => TYPES[path.extname(f)]).map(f => ['/' + f, { body: fs.readFileSync(path.join(__dirname, 'public', f)), type: TYPES[path.extname(f)] }]));
FILES['/engine.js'] = { body: fs.readFileSync(path.join(__dirname, 'engine.js')), type: TYPES['.js'] }; // the screens use the same rounding and break-even code
const SAFE = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'self'" };
const send = (res, status, obj, head = {}) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SAFE, ...head }); res.end(JSON.stringify(obj)); };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x'), rid = 'req_' + crypto.randomBytes(5).toString('hex'), head = { 'X-Request-Id': rid };
  const err = (status, code, message, extra) => send(res, status, { error: { code, message, ...extra }, request_id: rid }, head);
  if (url.pathname === '/healthz') return send(res, 200, { ok: true, storage: db.kind, reader: READER.aiOn() ? 'claude' : 'rules' });
  if (!url.pathname.startsWith('/v1/')) {
    const f = FILES[url.pathname === '/' ? '/index.html' : url.pathname]; if (!f || !['GET', 'HEAD'].includes(req.method)) return err(404, 'not_found', 'No such page.');
    res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'no-cache', ...SAFE }); return res.end(req.method === 'HEAD' ? undefined : f.body);
  }
  const chunks = []; let size = 0, tooBig = false; const max = url.pathname === '/v1/read' ? 7_000_000 : 64_000;
  req.on('data', c => { size += c.length; if (size > max) { if (!tooBig) { tooBig = true; err(413, 'too_large', 'The upload is too large. Use a photo under 5 MB.'); } } else chunks.push(c); });
  req.on('end', async () => {
    if (tooBig) return;
    try {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim(), token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const r = routes.find(x => x.method === req.method && x.re.test(url.pathname)), login = r && !r.can;
      if (limited(login ? 'login ' + ip : token || ip, login ? 30 : 180)) return err(429, 'rate_limited', 'Too many requests. Try again in a minute.');
      const who = login ? null : await identify(token);
      if (!login && !who) return err(401, 'signed_out', 'Sign in first.');
      if (!r) return err(404, 'not_found', `No endpoint ${req.method} ${url.pathname}.`);
      if (r.can && !CAN[r.can].includes(who.role)) return err(403, 'not_allowed', r.can === 'approve' ? 'Only the owner can do this.' : 'Your role can view but not change this.');
      let body = {}; const raw = Buffer.concat(chunks).toString('utf8');
      if (raw) { try { body = JSON.parse(raw); } catch { return err(400, 'invalid_json', 'Body is not valid JSON.'); } if (!body || typeof body !== 'object' || Array.isArray(body)) return err(400, 'invalid_json', 'Body must be a JSON object.'); }
      const m = {}; for (const [k, v] of Object.entries(url.pathname.match(r.re).groups || {})) { try { m[k] = decodeURIComponent(v); } catch { return err(404, 'not_found', 'Not found.'); } }
      if (who) db.run('UPDATE workspaces SET seen_at = ? WHERE id = ?', [new Date().toISOString(), who.ws]).catch(() => {});
      const out = await r.fn({ who, url, body, m }), [status, obj] = Array.isArray(out) ? out : [200, out];
      send(res, status, obj, head);
    } catch (e) {
      if (e instanceof ApiError) return err(e.status, e.code, e.message, e.extra);
      console.error(rid, e); err(500, 'internal', 'Something went wrong. Try again.');
    }
  });
});

(async () => {
  for (const s of DB.schema(db.kind).split(';').map(x => x.trim()).filter(Boolean)) await db.exec(s);
  server.listen(PORT, () => console.log(`Margin Recovery Agent on :${PORT}. Storage: ${db.label}. Reader: ${READER.aiOn() ? READER.MODEL : 'word list'}`));
})().catch(e => { console.error(e); process.exit(1); });
process.on('SIGTERM', () => server.close(() => process.exit(0)));
