// Message drafts. Wording was written by Claude ahead of time. Figures are filled in from the engine, never by the AI.
(function (root, make) { const d = make(typeof module === 'object' ? require('./engine.js') : root.ENGINE); if (typeof module === 'object') module.exports = d; else root.DRAFTS = d; })(this, E => {
  const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const short = d => `${+d.slice(8)} ${MON[+d.slice(5, 7) - 1]}`;
  function facts(D, a, opt) {
    const s = D.suppliers[D.items[a.item].supplier], high = a.points.slice(-a.run), q = opt.quote, it = D.items[a.item];
    const weekly = Math.round(a.use * 12 / 52), f = { who: s.contact, item: a.item === 'chicken' ? 'boneless chicken' : it.name.toLowerCase(), unit: it.unit === 'bun' ? 'bun' : it.unit === 'litre' ? 'litre' : 'kg', now: a.now, base: a.base,
      bills: high.map(p => p.no).join(' and '), first: short(high[0].date), firstNo: high[0].no, weekly, pack: a.now && high[0].per, rate: high[0].rate,
      quote: q && q.price, quoter: q && q.supplier, qty: Math.round(high.reduce((t, p) => t + p.qty, 0)) };
    if (a.deal) Object.assign(f, { deal: a.deal.price, dealOn: short(a.deal.on), dealTill: short(a.deal.until), credit: E.overcharge(a) });
    return f;
  }
  const r = E.rate;
  function write(D, a, opt, key, lang) {
    const f = facts(D, a, opt), hi = lang === 'hi', small = a.shrunk; if (hi) f.bills = f.bills.replace(' and ', ' aur ');
    if (key === 'query') return hi
      ? `${f.who} namaste, buns bill ${f.bills} mein ${r(f.now)} per bun lage hain. ${f.dealOn} ko ${r(f.deal)} per bun fix hua tha, ${f.dealTill} tak. ${f.qty} buns par ${E.inr(f.credit)} extra gaya hai. Agle bill mein adjust kar dijiye, aur ${f.dealTill} tak ${r(f.deal)} hi rakhiye.`
      : `Hello ${f.who}, the buns in bills ${f.bills} were charged at ${r(f.now)} each. On ${f.dealOn} we agreed ${r(f.deal)} a bun till ${f.dealTill}. The extra on ${f.qty} buns is ${E.inr(f.credit)}. Please adjust it in the next bill and keep ${r(f.deal)} till ${f.dealTill}.`;
    if (key === 'match') {
      const why = small
        ? (hi ? `${f.item} ka pack ab ${f.pack * 1000} g aa raha hai (bill ${f.firstNo}, ${f.first}), rate wahi ${r(f.rate)}. Matlab ${r(f.now)} per kg, pehle ${r(f.base)} tha.`
              : `the ${f.item} pack in bill ${f.firstNo} (${f.first}) is now ${f.pack * 1000} g at the same ${r(f.rate)}. That makes it ${r(f.now)} a kg, up from ${r(f.base)}.`)
        : (hi ? `${f.item} ${r(f.base)} se ${r(f.now)} per ${f.unit} ho gaya hai (bill ${f.bills}).` : `${f.item} has gone from ${r(f.base)} to ${r(f.now)} a ${f.unit} (bills ${f.bills}).`);
      return hi
        ? `${f.who} namaste, ${why} Humein ${r(f.quote)} per ${f.unit} ka quote mila hai. Agle order se ${r(f.quote)} kar sakte hain? Hum hafte ka lagbhag ${f.weekly} ${f.unit} lete hain.`
        : `Hello ${f.who}, ${why} I have another quote at ${r(f.quote)} a ${f.unit}. Can you match ${r(f.quote)} from the next order? We take about ${f.weekly} ${f.unit} a week.`;
    }
    if (key === 'switch') return hi
      ? `Namaste, ${f.item} ka ${r(f.quote)} per ${f.unit} wala quote dekha. Pehle 1 hafte ka trial order dena hai, lagbhag ${f.weekly} ${f.unit}. Delivery kab ho sakti hai?`
      : `Hello, we saw your quote of ${r(f.quote)} a ${f.unit} for ${f.item}. We would like to place a trial order for 1 week, about ${f.weekly} ${f.unit}. When can you deliver?`;
    return '';
  }
  // Numbers a message may contain.
  function allowed(D, a, opt) {
    const f = facts(D, a, opt), out = [1, f.now, f.base, f.weekly, f.rate, f.qty, f.pack * 1000, f.quote, f.deal, f.credit].filter(x => x != null).flatMap(x => [x, Math.round(x)]);
    for (const p of a.points) out.push(...E.numbers(p.no), +p.date.slice(8));
    if (a.deal) out.push(+a.deal.on.slice(8), +a.deal.until.slice(8));
    return out;
  }
  return { write, allowed, short, facts };
});
