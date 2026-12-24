// All arithmetic lives here. No AI output is used as a number without passing through these functions.
(function (root, make) { const e = make(); if (typeof module === 'object') module.exports = e; else root.ENGINE = e; })(this, () => {
  const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const inr = n => '₹' + Math.round(n).toLocaleString('en-IN');
  const rate = n => '₹' + (Math.abs(n - Math.round(n)) < 0.005 ? Math.round(n).toLocaleString('en-IN') : n < 20 ? n.toFixed(2) : Math.round(n).toLocaleString('en-IN'));

  const dayMonth = d => `${+d.slice(8)} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+d.slice(5, 7) - 1]}`;

  // Price per kg / litre / piece for every read bill line of an item, oldest first.
  function points(D, item, readIds) {
    const out = [];
    for (const b of D.bills) {
      if (b.unread && !(readIds && readIds.includes(b.id))) continue;
      for (const l of b.lines) { const r = D.readings[l.raw]; if (r && r.item === item) out.push({ date: b.date, bill: b.id, no: b.no, raw: l.raw, qty: l.qty * r.per, rate: l.rate, per: r.per, price: l.rate / r.per }); }
    }
    return out;
  }

  function monthlyUse(D, item) {
    let q = 0; for (const d of Object.values(D.dishes)) q += (d.use[item] || 0) * d.plates;
    if (q) return q;
    const p = points(D, item); if (p.length < 2) return 0;
    const days = (Date.parse(p.at(-1).date) - Date.parse(p[0].date)) / 864e5;
    return p.slice(0, -1).reduce((s, x) => s + x.qty, 0) / days * 365 / 12;
  }

  // Should the owner hear about this item?
  function assess(D, item, S, readIds) {
    const p = points(D, item, readIds), now = p.at(-1), tol = (S.itemTolerance[item] ?? S.tolerance) / 100;
    const start = median(p.slice(0, -2).map(x => x.price));
    let run = 0; while (run < p.length && p[p.length - 1 - run].price > start * (1 + tol)) run++;
    const before = p.slice(0, p.length - Math.max(run, 1)), base = median(before.slice(-8).map(x => x.price));
    const change = now.price - base, pct = change / base, use = monthlyUse(D, item), impact = Math.max(0, change * use);
    const lo = Math.min(...before.map(x => x.price)), hi = Math.max(...before.map(x => x.price));
    const deal = D.evidence.agreed.find(a => a.item === item && a.until >= D.TODAY);
    const last = before.at(-1), shrunk = run > 0 && now.per < last.per && Math.abs(now.rate - last.rate) < 0.01;
    const r = { item, points: p, now: now.price, base, change, pct, use, impact, run, lo, hi, deal, shrunk, last };
    const say = (status, why) => Object.assign(r, { status, why });
    if (Math.abs(pct) < 0.002) return say('steady', now.qty > 1.6 * median(before.map(x => x.qty)) ? 'Rate unchanged. Larger order.' : 'Rate unchanged');
    if (run === 0) return say('steady', `Within the ${Math.round(tol * 100)}% limit`);
    if (deal && now.price > deal.price * 1.001) return say('act', 'Above the agreed rate');
    if (now.price <= hi) return say('steady', `Usual swing: ${rate(lo)} to ${rate(hi)}`);
    if (run === 1) return say('watch', 'First bill at the new rate. Waiting for one more.');
    if (impact < S.minImpact) return say('steady', `${inr(impact)} a month. Below the ${inr(S.minImpact)} limit.`);
    return say('act', `${run} bills in a row at the new rate`);
  }

  const cost = (D, d, prices) => { let c = d.other; for (const [i, q] of Object.entries(d.use)) c += q * prices[i]; return c; };
  function pricesNow(D, S, readIds) { const o = {}; for (const i of Object.keys(D.items)) o[i] = points(D, i, readIds).at(-1).price; return o; }

  // Per-dish effect of one item's price change.
  function effect(D, a, prices) {
    return Object.entries(D.dishes).filter(([, d]) => d.use[a.item]).map(([id, d]) => {
      const extra = d.use[a.item] * a.change, net = d.price / (1 + D.cafe.gst), margin = net - cost(D, d, prices);
      return { id, name: d.name, price: d.price, plates: d.plates, extra, monthly: extra * d.plates, margin };
    }).sort((x, y) => y.monthly - x.monthly);
  }

  const netRaise = (D, r) => r / (1 + D.cafe.gst);
  // Share of sales that can be lost before a raise earns nothing.
  const breakEven = (D, raise, margin) => netRaise(D, raise) / (margin + netRaise(D, raise));

  // Fewest dishes that win back at least 75% of the loss, never more than the loss, inside the owner's limit.
  function pricePlan(D, a, S, prices) {
    const rows = effect(D, a, prices).filter(r => !S.locked.includes(r.id));
    const steps = rows.map(r => [0, 5, 10, 15, 20].filter(x => x <= r.price * S.maxRaise / 100 + 1e-9));
    let best = null;
    const walk = (i, pick) => {
      if (i === rows.length) {
        const on = pick.filter(x => x.raise > 0); if (!on.length) return;
        const got = on.reduce((s, x) => s + netRaise(D, x.raise) * x.plates, 0), share = got / a.impact;
        if (share > 1.0001) return;
        const c = { changes: on.map(x => ({ ...x, to: x.price + x.raise, breakEven: breakEven(D, x.raise, x.margin) })), got, share };
        const enough = share >= 0.75, b = best && best.share >= 0.75;
        if (!best || (enough && !b) || (enough === b && (enough ? on.length < best.changes.length || (on.length === best.changes.length && got > best.got + 0.01) : got > best.got + 0.01))) best = c;
        return;
      }
      for (const s of steps[i]) walk(i + 1, [...pick, { ...rows[i], raise: s }]);
    };
    walk(0, []);
    return best || { changes: [], got: 0, share: 0 };
  }

  // Net monthly result of a price plan if sales of the changed dishes fall by `drop`.
  const planAt = (D, plan, drop) => plan.changes.reduce((s, c) => s + c.plates * ((1 - drop) * (c.margin + netRaise(D, c.raise)) - c.margin), 0);

  // Options for one item, with one recommended.
  function options(D, a, S, prices) {
    const quote = D.evidence.quotes.find(q => q.item === a.item), plan = pricePlan(D, a, S, prices), out = [];
    const sup = D.suppliers[D.items[a.item].supplier].name, cap = x => Math.min(a.impact, Math.max(0, x));
    if (a.deal) out.push({ key: 'query', label: 'Ask supplier to correct the bill', got: cap((a.now - a.deal.price) * a.use), note: `Agreed rate runs to ${dayMonth(a.deal.until)}. Credit due so far: ${inr(overcharge(a))}.` });
    if (quote && !a.deal) {
      const got = cap((a.now - quote.price) * a.use);
      out.push({ key: 'match', label: `Ask ${sup} to match ${rate(quote.price)}`, got, note: `${quote.supplier} quoted ${rate(quote.price)}.` });
      out.push({ key: 'switch', label: `Trial order with ${quote.supplier}`, got, note: 'Same saving. Quality and delivery not yet tested.' });
    }
    if (plan.changes.length) out.push({ key: 'price', label: `Raise ${plan.changes.length} menu price${plan.changes.length > 1 ? 's' : ''}`, got: plan.got, note: plan.changes.map(c => `${c.name} +₹${c.raise}`).join(', ') + '. At current sales.' });
    out.push({ key: 'absorb', label: 'Keep prices as they are', got: 0, note: `Margin stays ${inr(a.impact)} a month lower.` });
    const supplierFix = out.find(o => o.key === 'query' || o.key === 'match');
    let pick, why;
    if (supplierFix && supplierFix.key === 'query') { pick = 'query'; why = 'The bill is above a rate the supplier agreed in writing.'; }
    else if (supplierFix && supplierFix.got >= a.impact / 2) { pick = 'match'; why = `${quote.supplier} still sells at ${rate(quote.price)}. Asking for that rate recovers ${Math.round(supplierFix.got / a.impact * 100)}%, and customers see no change.`; }
    else if (plan.changes.length) { pick = 'price'; why = supplierFix ? `The other supplier also asks ${rate(quote.price)}. A request or a switch recovers only ${Math.round(supplierFix.got / a.impact * 100)}%.` : 'No lower quote on file.'; }
    else { pick = supplierFix ? 'match' : 'absorb'; why = 'No price change fits your limits.'; }
    return { list: out, pick, why, plan, quote };
  }

  const overcharge = a => a.points.filter(p => p.date >= a.deal.on && p.price > a.deal.price * 1.001).reduce((s, p) => s + (p.price - a.deal.price) * p.qty, 0);
  const cause = a => a.deal && a.now > a.deal.price ? 'Above agreed rate' : a.shrunk ? 'Smaller pack, same price' : 'Supplier rate up';

  // Fixed-rule comparison, run over the same bills.
  function fixedRules(D) {
    const byTotal = [], byLine = [], seen = {}, tot = {};
    for (const b of D.bills) {
      const t = b.lines.reduce((s, l) => s + l.qty * l.rate, 0);
      if (tot[b.supplier] && t > tot[b.supplier] * 1.05) byTotal.push({ bill: b.id, items: b.lines.map(l => D.readings[l.raw].item) });
      tot[b.supplier] = t;
      for (const l of b.lines) { if (seen[l.raw] && l.rate > seen[l.raw] * 1.05) byLine.push({ bill: b.id, item: D.readings[l.raw].item, raw: l.raw }); seen[l.raw] = l.rate; }
    }
    return { byTotal, byLine };
  }

  const monthlySales = D => Object.values(D.dishes).reduce((s, d) => s + d.price * d.plates, 0);

  // Every number in a drafted message must be one the engine produced or one printed on a bill or chat.
  const numbers = t => (t.replace(/(\d),(?=\d)/g, '$1').match(/\d+(?:\.\d+)?/g) || []).map(Number);
  const unknownNumbers = (text, allowed) => numbers(text).filter(n => !allowed.some(a => Math.abs(a - n) < 0.006));

  // Result after the owner's approvals, using later bills and sales.
  function result(D, a, act, plan) {
    if (act === 'price') {
      const rows = plan.changes.map(c => {
        const f = D.outcome.plates[c.id], n = c.plates * (1 + f);
        return { ...c, fall: -f, monthly: n * (c.margin + netRaise(D, c.raise)) - c.plates * c.margin, past: -f > c.breakEven };
      });
      return { kind: 'price', rows, monthly: rows.reduce((s, r) => s + r.monthly, 0) };
    }
    const o = D.outcome.supplier[a.item];
    return { kind: 'supplier', price: o.price, bill: o.bill, on: o.on, monthly: Math.max(0, (a.now - o.price) * a.use), credit: a.deal ? overcharge(a) : 0 };
  }

  return { median, inr, rate, points, monthlyUse, assess, cost, pricesNow, effect, netRaise, breakEven, pricePlan, planAt, options, overcharge, cause, fixedRules, monthlySales, numbers, unknownNumbers, result };
});
