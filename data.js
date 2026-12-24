// Sample data for a fictional cafe. Every price, quantity and message here is invented.
(function (root, make) { const d = make(); if (typeof module === 'object') module.exports = d; else root.DATA = d; })(this, () => {
  const TODAY = '2026-12-24';
  const cafe = { name: 'Nook & Crumb Cafe', area: 'Koramangala, Bengaluru', gst: 0.05 };

  // Items the owner buys. unit = what every bill line is converted to.
  const items = {
    chicken:  { name: 'Chicken, boneless', unit: 'kg', supplier: 'poultry' },
    mozz:     { name: 'Mozzarella', unit: 'kg', supplier: 'dairy' },
    bun:      { name: 'Burger buns', unit: 'bun', supplier: 'bakery' },
    tomato:   { name: 'Tomatoes', unit: 'kg', supplier: 'veg' },
    onion:    { name: 'Onions', unit: 'kg', supplier: 'veg' },
    milk:     { name: 'Milk', unit: 'litre', supplier: 'dairy' },
    paneer:   { name: 'Paneer', unit: 'kg', supplier: 'dairy' },
    beans:    { name: 'Coffee beans', unit: 'kg', supplier: 'coffee' },
    oil:      { name: 'Sunflower oil', unit: 'litre', supplier: 'grocery' },
    rice:     { name: 'Basmati rice', unit: 'kg', supplier: 'grocery' },
  };

  const suppliers = {
    poultry: { name: 'Shree Poultry Traders', contact: 'Imran bhai' },
    dairy:   { name: 'Kaveri Dairy Distributors', contact: 'Suresh ji' },
    bakery:  { name: 'Daily Crust Bakery', contact: 'Joseph' },
    veg:     { name: 'Green Basket Vegetables', contact: 'Manju' },
    coffee:  { name: 'Hill Estate Coffee', contact: 'Anand' },
    grocery: { name: 'City Wholesale Kirana', contact: 'Ramesh ji' },
  };

  // Menu. price includes 5% GST. use = quantity of each bought item per plate. other = other ingredients per plate, in rupees.
  const dishes = {
    sandwich: { name: 'Grilled chicken sandwich', price: 220, plates: 640, use: { chicken: 0.120, tomato: 0.03 }, other: 34 },
    bowl:     { name: 'Chicken rice bowl',        price: 260, plates: 520, use: { chicken: 0.200, rice: 0.09, onion: 0.03 }, other: 28 },
    wrap:     { name: 'Chicken wrap',             price: 190, plates: 410, use: { chicken: 0.100, onion: 0.02 }, other: 30 },
    burger:   { name: 'Chicken burger',           price: 230, plates: 480, use: { chicken: 0.110, bun: 1, tomato: 0.02 }, other: 27 },
    aloo:     { name: 'Aloo burger',              price: 130, plates: 560, use: { bun: 1, tomato: 0.02 }, other: 24 },
    flatbread:{ name: 'Margherita flatbread',     price: 280, plates: 380, use: { mozz: 0.110, tomato: 0.06 }, other: 38 },
    toast:    { name: 'Cheese toast',             price: 150, plates: 450, use: { mozz: 0.060 }, other: 18 },
    paneerbowl:{ name: 'Paneer rice bowl',        price: 240, plates: 290, use: { paneer: 0.120, rice: 0.09, onion: 0.03 }, other: 28 },
    capp:     { name: 'Cappuccino',               price: 160, plates: 1450, use: { beans: 0.018, milk: 0.180 }, other: 6 },
  };

  // How each printed bill name was read. Written by Claude ahead of time and stored, so the demo needs no login.
  // per = how many units one billed quantity holds. sure = high | low.
  const readings = {
    'Chicken boneless':        { item: 'chicken', per: 1, sure: 'high' },
    'Chkn boneless (fresh)':   { item: 'chicken', per: 1, sure: 'high' },
    'CHKN BRST B/L 5KG PKT':   { item: 'chicken', per: 5, sure: 'high', note: '5 kg packet. ₹1,450 a packet is ₹290 a kg.' },
    'Chk lolipop 1kg':         { item: null,      per: 1, sure: 'low',  note: 'Not in any recipe.' },
    'Mozz Block 1KG':          { item: 'mozz', per: 1, sure: 'high' },
    'Mozz Blk 900G':           { item: 'mozz', per: 0.9, sure: 'high', note: 'Pack is now 900 g. Same ₹430.' },
    'T.Milk 1L pouch':         { item: 'milk', per: 1, sure: 'high' },
    'Paneer fresh':            { item: 'paneer', per: 1, sure: 'high' },
    'Burger bun 4in (pk 6)':   { item: 'bun', per: 6, sure: 'high' },
    'BB 4" x6':                { item: 'bun', per: 6, sure: 'high', note: 'BB 4" is the 4-inch burger bun. Six in a pack.' },
    'Tamatar':                 { item: 'tomato', per: 1, sure: 'high' },
    'Tomato hybrid':           { item: 'tomato', per: 1, sure: 'high' },
    'Pyaz (Nashik)':           { item: 'onion', per: 1, sure: 'high' },
    'Arabica AA roasted':      { item: 'beans', per: 1, sure: 'high' },
    'SF Oil 15L tin':          { item: 'oil', per: 15, sure: 'high' },
    'Basmati 25kg bag':        { item: 'rice', per: 25, sure: 'high' },
  };

  const day = (start, n) => { const d = new Date(start + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const bills = [];
  const add = (supplier, date, no, lines, extra) => bills.push(Object.assign({ id: supplier + '-' + date, supplier, date, no, lines: lines.map(([raw, qty, rate]) => ({ raw, qty, rate })) }, extra));

  // Poultry, Wednesdays. The rate moves on 16 Dec, along with the name and the pack.
  [240, 240, 238, 242, 240, 240, 240, 242, 240, 240].forEach((r, i) =>
    add('poultry', day('2026-10-07', 7 * i), 'SP/' + (2210 + 9 * i), [[i % 3 === 2 ? 'Chkn boneless (fresh)' : 'Chicken boneless', 62 + (i % 3), r]]));
  add('poultry', '2026-12-16', 'SP/2300', [['CHKN BRST B/L 5KG PKT', 13, 1450]]);
  add('poultry', '2026-12-23', 'SP/2309', [['CHKN BRST B/L 5KG PKT', 13, 1450], ['Chk lolipop 1kg', 3, 230]], { unread: true });

  // Dairy, Tuesdays. Mozzarella pack drops to 900 g on 15 Dec at the same price.
  for (let i = 0; i < 12; i++) {
    const small = i >= 10;
    add('dairy', day('2026-10-06', 7 * i), 'KD-' + (881 + 7 * i), [
      [small ? 'Mozz Blk 900G' : 'Mozz Block 1KG', small ? 18 : 16, 430],
      ['T.Milk 1L pouch', 60, i >= 9 ? 64 : 62],
      ['Paneer fresh', 8, 360]]);
  }

  // Bakery, Mondays. Rs 48 a pack of 6 is Rs 8 a bun; Rs 57 is Rs 9.50.
  for (let i = 0; i < 12; i++) add('bakery', day('2026-10-05', 7 * i), 'DC' + (560 + 4 * i),
    [[i >= 7 ? 'BB 4" x6' : 'Burger bun 4in (pk 6)', 40, i >= 10 ? 57 : 48]]);

  // Vegetables, Saturdays.
  [34, 41, 52, 62, 55, 44, 36, 30, 28, 30, 32, 58].forEach((r, i) => add('veg', day('2026-10-03', 7 * i), 'GB ' + (1040 + 6 * i),
    [[i % 2 ? 'Tomato hybrid' : 'Tamatar', 18, r], ['Pyaz (Nashik)', 14, [50, 52, 53, 53, 52, 54, 55, 53, 52, 53, 54, 53][i]]]));

  // Coffee, every second Thursday. The last order is doubled for the holiday week.
  for (let i = 0; i < 6; i++) add('coffee', day('2026-10-08', 14 * i), 'HE-' + (77 + i), [['Arabica AA roasted', i === 5 ? 24 : 12, 920]]);

  // Grocery, every second Monday.
  for (let i = 0; i < 6; i++) add('grocery', day('2026-10-12', 14 * i), 'CW/' + (4410 + 31 * i),
    [['SF Oil 15L tin', 1, i >= 4 ? 2235 : 2070], ['Basmati 25kg bag', 2, 2600]]);

  bills.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1);

  // Facts found in messages the owner forwarded.
  const evidence = {
    agreed: [{ item: 'bun', price: 8, until: '2027-01-31', on: '2026-11-01', from: 'Joseph, Daily Crust Bakery', text: 'Ok sir, 8 rs per bun fix till 31 Jan. Same size, daily delivery.' }],
    quotes: [
      { item: 'chicken', supplier: 'FreshFarm Poultry', price: 285, on: '2026-12-19', text: 'Boneless breast ₹285/kg, min 40 kg. Rate is up everywhere this month.' },
      { item: 'mozz', supplier: 'Milano Foods', price: 435, on: '2026-12-18', text: 'Mozzarella block 1 kg ₹435. Delivery free above ₹5,000.' },
    ],
    pastPrice: { dish: 'toast', from: 140, to: 150, on: '2026-09-14', before: 106, after: 104 },
  };

  // What happens in the 14 days after approval, for the demo only.
  const outcome = {
    today: '2027-01-07',
    plates: { sandwich: -0.02, bowl: -0.08, wrap: -0.02, burger: -0.03, aloo: -0.02, flatbread: -0.02, toast: -0.02, paneerbowl: 0, capp: 0 },
    supplier: { mozz: { price: 440, bill: 'KD-972', on: '2027-01-05' }, bun: { price: 8, bill: 'DC612', on: '2027-01-04' }, chicken: { price: 287, bill: 'SP/2327', on: '2027-01-06' } },
  };

  // A bill photo with wording that appears nowhere above. The stored reading is used if live reading is not available.
  const photo = {
    supplier: 'Shree Poultry Traders', no: 'SP/2316', date: '2026-12-24',
    lines: [
      { raw: 'B/less brest (kerala cut)', qty: 20, rate: 292, unit: 'kg', item: 'chicken', per: 1, sure: 'high' },
      { raw: 'Chiken brst 2.5 pkt', qty: 6, rate: 730, unit: 'pkt', item: 'chicken', per: 2.5, sure: 'high', note: '2.5 kg packet' },
      { raw: 'Egg tray', qty: 4, rate: 205, unit: 'tray', item: null, per: 30, sure: 'low', note: 'Not in any recipe.' },
    ],
  };

  const settings = { tolerance: 5, minImpact: 500, maxRaise: 5, locked: [], paused: false, itemTolerance: {} };
  return { TODAY, cafe, items, suppliers, dishes, readings, bills, evidence, outcome, photo, settings };
});
