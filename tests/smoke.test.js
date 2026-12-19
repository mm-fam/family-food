// Smoke tests for the backend (apps-script/Code.gs), run with `node --test tests/*.test.js`.
// The Checks workflow runs these on every push; a failure stops the backend deploy.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { loadBackend } = require('./gas-shim');
const { tabs } = require('./fixture');

const PASS = 'test-pass';
const fresh = () => loadBackend(tabs(), { FAMILY_PASSCODE: PASS });
const rows = (b, tab) => b._ss.getSheetByName(tab)._data;

test('version needs no passcode; everything else does', () => {
  const b = fresh();
  assert.strictEqual(b.call({ action: 'version' }).ok, true);
  assert.strictEqual(b.call({ action: 'state', pass: 'nope' }).error, 'wrong_passcode');
});

test('state loads with the expected shape', () => {
  const b = fresh();
  const r = b.call({ action: 'state', pass: PASS, by: 'Pat' });
  assert.strictEqual(r.ok, true, r.error);
  const s = r.state;
  for (const k of ['api', 'items', 'list', 'meals', 'review', 'settings', 'products', 'cartJobs']) assert.ok(k in s, 'state.' + k);
  assert.ok(s.items.length >= 6);
  assert.deepStrictEqual(s.settings.parents, ['Pat', 'Sam']);
});

test('a parent adds; a kid add is a request; adding twice merges', () => {
  const b = fresh();
  let r = b.call({ action: 'add', pass: PASS, by: 'Pat', item_id: 'i001' });
  assert.strictEqual(r.ok, true, r.error);
  r = b.call({ action: 'add', pass: PASS, by: 'Kim', item_id: 'i003' });
  assert.strictEqual(r.ok, true, r.error);
  r = b.call({ action: 'add', pass: PASS, by: 'Sam', item_id: 'i001' });
  assert.strictEqual(r.result.merged, true);
  const list = r.state.list;
  assert.strictEqual(list.find((x) => x.item_id === 'i001').status, 'needed');
  assert.strictEqual(list.find((x) => x.item_id === 'i003').status, 'requested');
  assert.match(String(list.find((x) => x.item_id === 'i001').wanted_by), /Pat;Sam/);
});

test('writes need a known person', () => {
  const b = fresh();
  assert.match(b.call({ action: 'add', pass: PASS, by: 'Zed', item_id: 'i001' }).error, /Unknown person/);
  assert.match(b.call({ action: 'add', pass: PASS, item_id: 'i001' }).error, /Unknown person/);
});

test('typed text never becomes a formula', () => {
  const b = fresh();
  b.call({ action: 'add', pass: PASS, by: 'Pat', item_id: 'i001', note: '=IMPORTXML("http://x","//a")' });
  b.call({ action: 'feedback', pass: PASS, by: 'Pat', text: '+1 love it', tab: 'list' });
  for (const tab of ['List', 'App Feedback']) {
    // The shim drops the leading ' like Sheets does, so a safe write reads back as the same text; what
    // matters is that it went through safeCell. Re-check by calling safeCell directly too.
    assert.ok(rows(b, tab).length > 1, tab + ' got a row');
  }
  assert.strictEqual(b.safeCell('=SUM(A1)'), "'=SUM(A1)");
  assert.strictEqual(b.safeCell('hello'), 'hello');
});

test('kids cannot do parents-only things', () => {
  const b = fresh();
  assert.ok(!b.call({ action: 'cartJob', pass: PASS, by: 'Kim', store: 'GE', kind: 'build' }).ok);
  assert.ok(b.call({ action: 'cartJob', pass: PASS, by: 'Pat', store: 'GE', kind: 'build' }).ok);
  assert.ok(b.call({ action: 'cartJob', pass: PASS, by: 'Pat', store: 'ALL', kind: 'signin' }).ok);
  assert.ok(!b.call({ action: 'cartJob', pass: PASS, by: 'Pat', store: 'ALL', kind: 'build' }).ok);
});

test('voice adds: sure → List; unsure → Inbox card that teaches an alias', () => {
  const b = fresh();
  let r = b.call({ action: 'voiceAdd', pass: PASS, by: 'Pat', text: 'salted butter and two bananas' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.added, ['Salted butter', '2 Bananas']);
  r = b.call({ action: 'voiceAdd', pass: PASS, by: 'Pat', text: 'sugar' });
  assert.deepStrictEqual(r.result.asked, ['sugar']); // never forced onto Brown sugar or the bacon
  r = b.call({ action: 'voiceAdd', pass: PASS, by: 'Pat', text: 'milk' });
  const card = r.result && b.call({ action: 'state', pass: PASS, by: 'Pat' }).state.review.find((x) => x.type === 'voice' && /milk/.test(x.detail));
  assert.ok(card, 'a voice card for milk');
  b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: card.id, answer: 'Fairlife whole milk (Pat)' });
  r = b.call({ action: 'voiceAdd', pass: PASS, by: 'Pat', text: 'milk' });
  assert.ok(r.result.added.concat(r.result.already).some((x) => /Fairlife/.test(x)), 'learned "milk"');
});

test('the List update path works (In store tap)', () => {
  const b = fresh();
  const id = b.call({ action: 'add', pass: PASS, by: 'Sam', item_id: 'i005' }).result.id;
  const r = b.call({ action: 'update', pass: PASS, by: 'Sam', id: id, fields: { status: 'bought', note: 'in the cart in store (Sam)' } });
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(!r.state.list.some((x) => x.id === id && x.status === 'needed'));
});

test('marking a carted row Bought takes it out of the online cart (api 69)', () => {
  const b = fresh();
  const id = b.call({ action: 'add', pass: PASS, by: 'Sam', item_id: 'i005' }).result.id;
  const data = rows(b, 'List');
  const h = data[0];
  const row = data.find((x) => x[0] === id);
  row[h.indexOf('status')] = 'carted';
  row[h.indexOf('cart')] = 'TGT';
  const r = b.call({ action: 'update', pass: PASS, by: 'Sam', id: id, fields: { status: 'bought' } });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(row[h.indexOf('status')], 'bought');
  assert.strictEqual(row[h.indexOf('cart_want')], 'out');
  const jobs = rows(b, 'Cart Jobs');
  const jh = jobs[0];
  assert.ok(jobs.some((j) => j[jh.indexOf('store')] === 'TGT' && j[jh.indexOf('kind')] === 'build' && j[jh.indexOf('status')] === 'queued'), 'a TGT build is queued');
});

test('app.js and Code.gs parse', () => {
  const fs = require('fs');
  const path = require('path');
  for (const f of ['app.js', 'apps-script/Code.gs']) {
    assert.doesNotThrow(() => new Function(fs.readFileSync(path.join(__dirname, '..', f), 'utf8')), f);
  }
});

test('each backend version number is used once (two sessions picking the same api)', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8');
  const nums = (src.match(/^\/\/ (\d+) = /gm) || []).map((s) => Number(s.match(/\d+/)[0]));
  const dup = nums.filter((n, i) => nums.indexOf(n) !== i);
  assert.deepStrictEqual(dup, [], 'duplicate "// N = " version notes: ' + dup.join(', '));
  const live = Number((src.match(/const API_VERSION = (\d+)/) || [])[1]);
  assert.ok(nums.indexOf(live) >= 0, 'API_VERSION ' + live + ' has a "// ' + live + ' = …" note');
});

test('catalog: sold by the pound and words we say', () => {
  const b = fresh();
  let r = b.call({ action: 'itemSave', pass: PASS, by: 'Pat', id: 'i002', fields: { sold_by: 'lb', spoken: 'milk, Fairlife, milk' } });
  assert.strictEqual(r.ok, true, r.error);
  const it = r.state.items.find((x) => x.id === 'i002');
  assert.strictEqual(it.sold_by, 'lb');
  assert.strictEqual(it.aliases, 'FAIRLIFE MILK WHOLAC;milk;fairlife'); // receipt code kept, words deduped
  assert.ok(!b.call({ action: 'itemSave', pass: PASS, by: 'Kim', id: 'i002', fields: { sold_by: '' } }).ok, 'kids can’t edit items');
  r = b.call({ action: 'voiceAdd', pass: PASS, by: 'Pat', text: 'fairlife' });
  assert.ok(r.result.added.some((x) => /Fairlife/.test(x)), 'a word we say is an exact match for Siri');
});

test('substitutions: backups show per store; subbed answers set the rule (api 46)', () => {
  const t = require('./fixture').tabs();
  t.Products[0].push('backup');
  t.Products.slice(1).forEach((r) => r.push(''));
  t.Products.push(['i002', 'GE', 'Giant Eagle Whole Milk', '1 gal', '', 'alt', 'sub 2026-11-04', 'sent as substitute r010', '', '', '', '', '', '', '', '', '']);
  t.Products.push(['i002', 'GE', 'Horizon Organic Whole Milk', '64 fl oz', '', 'alt', 'Pat', '', '', '', '', '', '', '', '', '', 1]);
  t.Review.push(['r010', '2026-11-04T10:00:00', 'subbed', 'Giant Eagle sent Giant Eagle Whole Milk instead of fairlife Whole Ultra-Filtered Milk (i002). Next time? Options: That\'s fine; Don\'t substitute; Make it the backup', 'open', '', 'parents', '', '', '', '', '', '', '', '', '', '']);
  t.Review.push(['r011', '2026-11-04T10:00:00', 'subbed', 'Giant Eagle sent X instead of Salted butter (i005). Next time? Options: That\'s fine; Don\'t substitute; Make it the backup', 'open', '', 'parents', '', '', '', '', '', '', '', '', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  let s = b.call({ action: 'state', pass: PASS, by: 'Pat' }).state;
  assert.strictEqual(s.products.i002.GE.name, 'fairlife Whole Ultra-Filtered Milk');
  assert.strictEqual(s.products.i002.GE.backup.name, 'Horizon Organic Whole Milk');
  // A kid's answer changes nothing.
  let r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: 'r011', answer: "Don't substitute (Kim)" });
  assert.strictEqual(r.result.subbed, null);
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: 'r011', answer: "Don't substitute (Pat)" });
  assert.strictEqual(r.result.subbed.ok_swap, 'N');
  assert.strictEqual(r.state.items.find((x) => x.id === 'i005').ok_swap, 'N');
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Sam', id: 'r010', answer: 'Make it the backup (Sam)' });
  assert.strictEqual(r.result.subbed.backup, true);
  assert.strictEqual(r.state.products.i002.GE.backup.name, 'Giant Eagle Whole Milk');
  const p = rows(b, 'Products');
  const col = p[0].indexOf('backup');
  assert.strictEqual(Number(p.find((x) => x[2] === 'Horizon Organic Whole Milk')[col]), 2);
});

test('a renamed meal keeps its name-only votes (api 47)', () => {
  const t = tabs();
  const vote = (id, ans) => [id, '2026-11-01', 'vote', 'Dinner vote: how do you feel about Pancakes? Options: 😍; 🙂; 😐; 👎', 'answered', ans, '', '', '', '', '', '', '2026-11-01', '', '', '', ''];
  t.Review.push(vote('r901', '😍 (Pat)'), vote('r902', '👎 (Kim)'));
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  let s = b.call({ action: 'state', pass: PASS, by: 'Pat' }).state;
  assert.strictEqual(Object.keys(s.mealStats.m01.voters).length, 2);
  const m = s.meals.find((x) => x.id === 'm01');
  const r = b.call({ action: 'mealSave', pass: PASS, by: 'Pat', id: 'm01', name: '🥞 Pancake Party', item_ids: String(m.item_ids).split(';'), kind: 'breakfast' });
  assert.strictEqual(r.ok, true, r.error);
  const after = r.state.meals.find((x) => x.id === 'm01');
  assert.strictEqual(after.name, '🥞 Pancake Party');
  assert.strictEqual(after.old_names, 'Pancakes');
  assert.deepStrictEqual(r.state.mealStats.m01.voters, { Pat: '😍', Kim: '👎' });
  // A kid can't rename.
  assert.ok(b.call({ action: 'mealSave', pass: PASS, by: 'Kim', id: 'm01', name: 'x', item_ids: [] }).error);
});

test('cart helper heartbeat: the watcher check-in shows in state', () => {
  const b = fresh();
  assert.strictEqual(b.call({ action: 'cartJobsOpen', pass: PASS, chrome: '0' }).ok, true);
  const s = b.call({ action: 'state', pass: PASS, by: 'Pat' }).state.settings;
  assert.ok(s.watcher_seen, 'watcher_seen set');
  assert.strictEqual(s.watcher_chrome, '0');
});

test('Check all stores queues a sign-in check plus a cart check per store', () => {
  const b = fresh();
  const r = b.call({ action: 'cartJob', pass: PASS, by: 'Pat', store: 'ALL', kind: 'signin' });
  assert.strictEqual(r.ok, true, r.error);
  const open = r.state.cartJobs.filter((j) => j.status === 'queued');
  assert.deepStrictEqual(open.filter((j) => j.kind === 'check').map((j) => j.store).sort(), ['AMZ', 'GE', 'TGT', 'WF']);
  assert.strictEqual(open.filter((j) => j.kind === 'signin').length, 1);
  const again = b.call({ action: 'cartJob', pass: PASS, by: 'Pat', store: 'ALL', kind: 'signin' });
  assert.strictEqual(again.result.already, true); // a second tap doesn't pile up jobs
});

test("Laptop's on: one 'all' job plus a check per store", () => {
  const b = fresh();
  const r = b.call({ action: 'cartJob', pass: PASS, by: 'Sam', store: 'ALL', kind: 'all' });
  assert.strictEqual(r.ok, true, r.error);
  const open = r.state.cartJobs.filter((j) => j.status === 'queued');
  assert.strictEqual(open.filter((j) => j.kind === 'all').length, 1);
  assert.strictEqual(open.filter((j) => j.kind === 'check').length, 4);
  assert.ok(!b.call({ action: 'cartJob', pass: PASS, by: 'Kim', store: 'ALL', kind: 'all' }).ok, 'kids can’t start it');
});

test("What didn't come? queues one 'arrived' job for that store, parents only (api 77)", () => {
  const b = fresh();
  assert.ok(!b.call({ action: 'cartJob', pass: PASS, by: 'Kim', store: 'WF', kind: 'arrived' }).ok, 'kids can’t start it');
  const r = b.call({ action: 'cartJob', pass: PASS, by: 'Pat', store: 'WF', kind: 'arrived' });
  assert.strictEqual(r.ok, true, r.error);
  const open = r.state.cartJobs.filter((j) => j.status === 'queued');
  assert.deepStrictEqual(open.map((j) => j.store + ' ' + j.kind), ['WF arrived'], 'no cart check or build rides along');
  assert.strictEqual(b.call({ action: 'cartJob', pass: PASS, by: 'Sam', store: 'WF', kind: 'arrived' }).result.already, true);
  assert.ok(!b.call({ action: 'cartJob', pass: PASS, by: 'Pat', store: 'ALL', kind: 'arrived' }).ok, 'one store at a time');
});

test('school lunches: kids choose their own buy / pack, parents anyone\'s, newest wins (api 78)', () => {
  const b = fresh();
  const d = (n) => { const x = new Date(); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10); };
  let r = b.call({ action: 'lunchSet', pass: PASS, by: 'Kim', who: 'Kim', days: [{ date: d(2), choice: 'pack' }, { date: d(3), choice: 'buy' }] });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.state.lunches[d(2)].Kim, 'pack');
  assert.strictEqual(r.state.lunches[d(3)].Kim, 'buy');
  assert.ok(!b.call({ action: 'lunchSet', pass: PASS, by: 'Kim', who: 'Lee', date: d(2), choice: 'pack' }).ok, 'not your sister’s');
  assert.ok(!b.call({ action: 'lunchSet', pass: PASS, by: 'Pat', who: 'Pat', date: d(2), choice: 'pack' }).ok, 'kids only');
  assert.ok(!b.call({ action: 'lunchSet', pass: PASS, by: 'Pat', who: 'Kim', date: d(2), choice: 'maybe' }).ok);
  r = b.call({ action: 'lunchSet', pass: PASS, by: 'Pat', who: 'Kim', date: d(2), choice: 'off' });
  assert.strictEqual(r.state.lunches[d(2)].Kim, 'off', 'a parent can change it; newest wins');
  const before = rows(b, 'Lunches').length;
  b.call({ action: 'lunchSet', pass: PASS, by: 'Pat', who: 'Kim', date: d(2), choice: 'off' });
  assert.strictEqual(rows(b, 'Lunches').length, before, 'same choice again adds no row');
  r = b.call({ action: 'lunchSet', pass: PASS, by: 'Pat', who: 'kim', date: d(3), choice: '' });
  assert.ok(!r.state.lunches[d(3)], 'blank clears the day');
});

test('school menu: the runner-written menu and which kid goes where reach the app (api 79)', () => {
  const t = require('./fixture').tabs();
  const d = (n) => { const x = new Date(); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10); };
  t.Settings.push(['school_menus', 'MS|Test Middle|https://example.test/ms; LS|Test Lower|https://example.test/ls'], ['lunch_schools', 'Kim=MS; Lee=LS; Pat=MS']);
  t['School Menu'] = [['date', 'school', 'entree', 'sides', 'note', 'source', 'at'],
    [d(2), 'MS', 'Pizza', 'Corn', '', 'menu site', '2026-12-05T16:00:00'],
    [d(2), 'MS', 'Chicken & Waffles', '', '', 'menu site', '2026-12-05T17:00:00'],
    [d(3), 'ls', 'Mac & Cheese', '', '', 'menu site', '2026-12-05T16:00:00'],
    [d(60), 'MS', 'Too far', '', '', '', '']];
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  const s = b.call({ action: 'state', pass: PASS, by: 'Pat' }).state;
  assert.strictEqual(s.schoolMenu[d(2)].MS.entree, 'Chicken & Waffles', 'newest row wins');
  assert.strictEqual(s.schoolMenu[d(3)].LS.entree, 'Mac & Cheese');
  assert.ok(!s.schoolMenu[d(60)], 'only the next three weeks');
  assert.strictEqual(s.schoolMenu[d(2)].MS.off, false);
  assert.deepStrictEqual(s.lunchSchools, { Kim: { code: 'MS', name: 'Test Middle' }, Lee: { code: 'LS', name: 'Test Lower' } }, 'kids only');
});

test('school calendar: a no-school row marks the day off even if a menu row comes later (api 80)', () => {
  const t = require('./fixture').tabs();
  const d = (n) => { const x = new Date(); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10); };
  t.Settings.push(['school_menus', 'MS|Test Middle|x'], ['lunch_schools', 'Kim=MS']);
  t['School Menu'] = [['date', 'school', 'entree', 'sides', 'note', 'source', 'at'],
    [d(4), 'MS', '', '', 'No school', 'school calendar', '2026-12-05T16:00:00'],
    [d(4), 'MS', 'Pizza', '', '', 'menu site', '2026-12-06T16:00:00'],
    [d(5), 'MS', '', '', 'Early dismissal', 'school calendar', '2026-12-05T16:00:00']];
  const s = loadBackend(t, { FAMILY_PASSCODE: PASS }).call({ action: 'state', pass: PASS, by: 'Pat' }).state;
  assert.strictEqual(s.schoolMenu[d(4)].MS.off, true);
  assert.strictEqual(s.schoolMenu[d(4)].MS.note, 'No school', 'the calendar note stays');
  assert.strictEqual(s.schoolMenu[d(5)].MS.off, false, 'early dismissal is still a school day');
});

test('packed lunch kit: kids edit their own, parents anyone\'s (api 81)', () => {
  const b = fresh();
  const item = b.call({ action: 'state', pass: PASS, by: 'Pat' }).state.items[0];
  let r = b.call({ action: 'lunchKit', pass: PASS, by: 'Kim', who: 'Kim', item_id: item.id, on: true });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.state.items.find((i) => i.id === item.id).lunch_for, 'Kim');
  assert.ok(!b.call({ action: 'lunchKit', pass: PASS, by: 'Kim', who: 'Lee', item_id: item.id, on: true }).ok, 'not her sister\'s');
  r = b.call({ action: 'lunchKit', pass: PASS, by: 'Pat', who: 'Lee', item_id: item.id, on: true });
  assert.strictEqual(r.state.items.find((i) => i.id === item.id).lunch_for, 'Kim;Lee');
  r = b.call({ action: 'lunchKit', pass: PASS, by: 'Kim', who: 'Kim', item_id: item.id, on: false });
  assert.strictEqual(r.state.items.find((i) => i.id === item.id).lunch_for, 'Lee');
  assert.ok(!b.call({ action: 'lunchKit', pass: PASS, by: 'Pat', who: 'Pat', item_id: item.id, on: true }).ok, 'kids only');
});

test('store options: option rows never become what we buy; which cards and picks (api 51)', () => {
  const t = require('./fixture').tabs();
  t.Items.push(require('./fixture').H.Items.map((h) => ({ id: 'i007', name: 'To-go coffee cups', store: 'TGT', group: 'Paper & cleaning', status: 'Sometimes', notes: 'Added in app by Pat' })[h] || ''));
  t.Products.push(['i007', 'TGT', 'Compostable Hot Cups with Lids - 16oz/12ct - up&up', '16 oz, 12 ct', '', 'likely', 'test', '', '', '', 4.49, 0.37, 'ct', "'2026-11-04", '', '']);
  t.Products.push(['i007', 'TGT', 'Dixie To Go Disposable Hot Cups & Lids - 16oz', '16 oz', '', 'option', 'options 2026-11-05', '', '', '', 6.39, 0.36, 'ct', "'2026-11-05", '', '18 ct']);
  t.Products.push(['i007', 'TGT', 'Dixie To Go Disposable Hot Cups & Lids - 12oz', '12 oz', '', 'option', 'options 2026-11-05', '', '', '', 5.99, 0.23, 'ct', "'2026-11-05", '', '26 ct']);
  t.Products.push(['i005', 'GE', 'Kerrygold Butter', '8 oz', '', 'option', 'options 2026-11-05', '', '', '', 4.99, 0.62, 'oz', "'2026-11-05", '', '']);
  t.Settings.push(['options_new', 'Y']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  let s = b.call({ action: 'state', pass: PASS, by: 'Pat' }).state;
  // An option alone is never what we buy; the guess stays until someone picks.
  assert.ok(!(s.products.i005 && s.products.i005.GE), 'option row is not what we buy');
  assert.match(s.products.i007.TGT.name, /up&up/);
  // One card for the cups (the guess + 2 options); butter has only one choice, so no card.
  const cards = s.review.filter((r) => r.type === 'which');
  assert.strictEqual(cards.length, 1);
  assert.strictEqual(cards[0].audience, 'Pat');
  assert.match(cards[0].detail, /Which To-go coffee cups at Target\? \(i007\) Options: .*what we buy now; Dixie .*; None of these$/);
  assert.ok(!/options_new', 'Y'/.test(JSON.stringify(rows(b, 'Settings'))));
  // Asking again doesn't repeat it.
  b.call({ action: 'state', pass: PASS, by: 'Pat' });
  assert.strictEqual(rows(b, 'Review').filter((r) => r[2] === 'which').length, 1);
  // A kid's answer changes nothing; a parent's picks the 16 oz Dixie.
  const label = cards[0].detail.split('Options: ')[1].split('; ').find((x) => /12oz/.test(x) === false && /^Dixie/.test(x));
  let r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: cards[0].id, answer: label + ' (Kim)' });
  assert.strictEqual(r.result.which, null);
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: cards[0].id, answer: label + ' (Pat)' });
  assert.strictEqual(r.result.which.product, 'Dixie To Go Disposable Hot Cups & Lids - 16oz');
  assert.strictEqual(r.state.products.i007.TGT.name, 'Dixie To Go Disposable Hot Cups & Lids - 16oz');
  const p = rows(b, 'Products');
  assert.strictEqual(p.find((x) => /up&up/.test(x[2]))[5], 'alt');
  // Item screen: every product we know, the current one marked; Use this switches back.
  const info = b.call({ action: 'itemInfo', pass: PASS, by: 'Pat', item_id: 'i007' }).result;
  assert.strictEqual(info.products.length, 3);
  assert.strictEqual(info.products.filter((x) => x.current).length, 1);
  assert.match(b.call({ action: 'productPick', pass: PASS, by: 'Kim', item_id: 'i007', store: 'TGT', product: 'x' }).error, /parent/);
  r = b.call({ action: 'productPick', pass: PASS, by: 'Sam', item_id: 'i007', store: 'TGT', product: 'Compostable Hot Cups with Lids - 16oz/12ct - up&up' });
  assert.strictEqual(r.ok, true, r.error);
  assert.match(r.state.products.i007.TGT.name, /up&up/);
});

test('vote from the meal card: latest vote wins, open card closes, no points (api 52)', () => {
  const t = tabs();
  t.Review.push(['r901', '2026-11-01', 'vote', 'Dinner vote: how do you feel about Pancakes? (m01) Options: 😍; 🙂; 😐; 👎', 'answered', '🙂 (Kim)', 'Kim', '', '', '', '', '', '2026-11-01', '', '', '', ''],
    ['r902', '2026-11-01', 'vote', 'Dinner vote: how do you feel about Pancakes? (m01) Options: 😍; 🙂; 😐; 👎', 'open', '', 'Pat', '', '', '', '', '', '', '', '', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  let r = b.call({ action: 'mealVote', pass: PASS, by: 'Kim', meal_id: 'm01', vote: '😍' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.state.mealStats.m01.voters.Kim, '😍');
  r = b.call({ action: 'mealVote', pass: PASS, by: 'pat', meal_id: 'm01', vote: '👎' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.state.mealStats.m01.voters, { Kim: '😍', Pat: '👎' });
  const rv = rows(b, 'Review');
  const h = rv[0];
  const open = rv.find((x) => x[0] === 'r902');
  assert.strictEqual(open[h.indexOf('status')], 'closed');
  const mine = rv[rv.length - 1];
  assert.strictEqual(mine[h.indexOf('status')], 'closed');
  assert.strictEqual(Number(mine[h.indexOf('points')]) || 0, 0);
  assert.ok(b.call({ action: 'mealVote', pass: PASS, by: 'Kim', meal_id: 'm01', vote: 'yay' }).error);
  assert.ok(b.call({ action: 'mealVote', pass: PASS, by: 'Kim', meal_id: 'm99', vote: '😍' }).error);
  assert.ok(b.call({ action: 'mealVote', pass: PASS, by: 'Nobody', meal_id: 'm01', vote: '😍' }).error);
});

test('mini fridge tag: parents set Items mini_fridge, kids can’t (api 53)', () => {
  const b = loadBackend(tabs(), { FAMILY_PASSCODE: PASS });
  let r = b.call({ action: 'itemSave', pass: PASS, by: 'Pat', id: 'i002', fields: { mini_fridge: 'yes' } });
  assert.strictEqual(r.ok, true, r.error);
  const it = r.state.items.find((x) => x.id === 'i002');
  assert.strictEqual(it.mini_fridge, 'Y');
  r = b.call({ action: 'itemSave', pass: PASS, by: 'Pat', id: 'i002', fields: { mini_fridge: '' } });
  assert.strictEqual(r.state.items.find((x) => x.id === 'i002').mini_fridge, '');
  assert.ok(!b.call({ action: 'itemSave', pass: PASS, by: 'Kim', id: 'i002', fields: { mini_fridge: 'Y' } }).ok);
});

test('pantry staple: parents set Items pantry, kids can’t (api 54)', () => {
  const b = loadBackend(tabs(), { FAMILY_PASSCODE: PASS });
  let r = b.call({ action: 'itemSave', pass: PASS, by: 'Pat', id: 'i002', fields: { pantry: 'yes' } });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.state.items.find((x) => x.id === 'i002').pantry, 'Y');
  r = b.call({ action: 'itemSave', pass: PASS, by: 'Pat', id: 'i002', fields: { pantry: '' } });
  assert.strictEqual(r.state.items.find((x) => x.id === 'i002').pantry, '');
  assert.ok(!b.call({ action: 'itemSave', pass: PASS, by: 'Kim', id: 'i002', fields: { pantry: 'Y' } }).ok);
});

test('missionsAsk: a parent sends Missing for meals to the kids as missions (api 55)', () => {
  const b = loadBackend(tabs(), { FAMILY_PASSCODE: PASS });
  b.call({ action: 'add', pass: PASS, by: 'Pat', item_id: 'i003' }); // on the List: skipped
  let r = b.call({ action: 'missionsAsk', pass: PASS, by: 'Pat', items: [{ id: 'i001', why: 'Pancakes' }, { id: 'i002', why: 'Pancakes' }, { id: 'i003' }, { id: 'i005' }, { id: 'i999' }] });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.sent, 3);
  const checks = r.state.review.filter((x) => x.type === 'check' && /meal plan/.test(x.detail));
  assert.strictEqual(checks.length, 3);
  assert.ok(checks.some((x) => x.audience === 'Kim') && checks.some((x) => x.audience === 'Lee'));
  assert.ok(/It's for Pancakes\. \(i001\) Options: Plenty; Some; A little; Out/.test(checks.find((x) => /\(i001\)/.test(x.detail)).detail));
  // Sending again doesn't double up; kids can't send.
  r = b.call({ action: 'missionsAsk', pass: PASS, by: 'Pat', items: [{ id: 'i001' }] });
  assert.strictEqual(r.result.sent, 0);
  assert.ok(!b.call({ action: 'missionsAsk', pass: PASS, by: 'Kim', items: [{ id: 'i004' }] }).ok);
  // A kid's answer works like any mission: Out puts it on the List as a request.
  const card = checks.find((x) => /\(i002\)/.test(x.detail));
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: card.audience, id: card.id, answer: 'Out' });
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.state.list.some((x) => x.item_id === 'i002' && x.status === 'requested'));
});

test('mission fairness: 6 missions a day count; bulk missions alternate, whoever is behind first (api 57)', () => {
  const b = fresh();
  // Limits are off by default since api 58; turn them on (and the catch-up bonus off) to test them.
  b._ss.getSheetByName('Settings')._data.push(['quick_cap', '8'], ['mission_cap', '6'], ['catchup', '1']);
  const today = b.isoDate(new Date());
  const rv = rows(b, 'Review');
  const H = rv[0];
  const row = (o) => H.map((h) => (o[h] === undefined ? '' : o[h]));
  // Kim answers 8 missions today (24 face value) and 9 quick cards; Lee answers 1 quick card.
  for (let i = 0; i < 8; i++) rv.push(row({ id: 'r9' + i, created: today, type: 'check', detail: 'Go check (i001)', status: 'closed', answer: 'Out (Kim)', audience: 'Kim', answered_at: today + 'T10:0' + i + ':00', points: 3, points_to: 'Kim', points_why: 'check' }));
  for (let i = 0; i < 9; i++) rv.push(row({ id: 'r8' + i, created: today, type: 'profile', detail: 'q', status: 'closed', answer: 'Yes (Kim)', audience: 'Kim', answered_at: today + 'T11:0' + i + ':00', points: 1, points_to: 'Kim', points_why: 'other' }));
  rv.push(row({ id: 'r700', created: today, type: 'profile', detail: 'q', status: 'closed', answer: 'Yes (Lee)', audience: 'Lee', answered_at: today + 'T11:00:00', points: 1, points_to: 'Lee', points_why: 'other' }));
  let r = b.call({ action: 'state', pass: PASS, by: 'Pat' });
  assert.strictEqual(r.ok, true, r.error);
  const P = r.state.points;
  assert.strictEqual(P.today.Kim, 6 * 3 + 8, 'missions cap at 6, quick cards at 8');
  assert.strictEqual(P.missionToday.Kim, 8);
  assert.strictEqual(P.missionCap, 6);
  assert.ok(P.rules.find((x) => x.key === 'check').cap === 6);
  // Bulk missions: Lee is behind, so Lee gets the 1st, 3rd and 5th (3 of 5).
  r = b.call({ action: 'missionsAsk', pass: PASS, by: 'Pat', items: ['i001', 'i002', 'i003', 'i004', 'i005'].map((id) => ({ id })) });
  assert.strictEqual(r.ok, true, r.error);
  const to = r.result.to.reduce((m, x) => ((m[x.kid] = x.n), m), {});
  assert.ok(to.Lee >= to.Kim && to.Lee - to.Kim <= 1, JSON.stringify(to));
  // mission_cap 0 turns the limit off.
  const st = b._ss.getSheetByName('Settings')._data; st.find((x) => x[0] === 'mission_cap')[1] = '0';
  r = b.call({ action: 'state', pass: PASS, by: 'Pat' });
  assert.strictEqual(r.state.points.today.Kim, 8 * 3 + 8);
});

test('catch-up bonus: below the week top score pays 1.5x (at least +1); every point counts (api 58)', () => {
  const b = fresh();
  b._ss.getSheetByName('Settings')._data.push(['catchup_step', '0']); // the flat api 58 rule (api 71 ranks by place)
  const today = b.isoDate(new Date());
  const rv = rows(b, 'Review'), H = rv[0];
  const row = (o) => H.map((h) => (o[h] === undefined ? '' : o[h]));
  const add = (id, who, at, pts, why) => rv.push(row({ id, created: today, type: why === 'check' ? 'check' : 'profile', detail: 'q (i001)', status: 'closed', answer: 'Out (' + who + ')', audience: who, answered_at: today + 'T' + at, points: pts, points_to: who, points_why: why }));
  add('r901', 'Kim', '09:00:00', 3, 'check');   // first score: everyone at 0, no bonus → Kim 3
  add('r902', 'Lee', '09:01:00', 3, 'check');   // Lee 0 < 3 → 4 (floor 4.5) → Lee 4
  add('r903', 'Kim', '09:02:00', 1, 'other');   // Kim 3 < 4 → 2 → Kim 5
  add('r904', 'Kim', '09:03:00', 1, 'other');   // Kim 5 is top → 1 → Kim 6
  add('r905', 'Pat', '09:04:00', 5, 'task');    // Pat 0 < 6 → 7
  for (let i = 0; i < 12; i++) add('r91' + i, 'Kim', '10:' + String(10 + i) + ':00', 1, 'other'); // no limit: all 12 count
  const r = b.call({ action: 'state', pass: PASS, by: 'Kim' });
  assert.strictEqual(r.ok, true, r.error);
  const P = r.state.points;
  assert.strictEqual(P.week.Lee, 4);
  assert.strictEqual(P.week.Pat, 7);
  assert.strictEqual(P.week.Kim, 19, 'Kim 6, then Pat 7 leads so Kim\'s next card pays 2 (→8 leads), then 11 more at 1');
  assert.strictEqual(P.catchup, 1.5);
  assert.strictEqual(P.behind.Lee, true);
  assert.strictEqual(P.behind.Kim, false);
  const log = b.call({ action: 'pointsLog', pass: PASS, by: 'Kim' }).result;
  assert.ok(log.entries.some((e) => e.id === 'r902' && e.pts === 4 && e.bonus === 1));
  // catchup 1 turns it off.
  b._ss.getSheetByName('Settings')._data.push(['catchup', '1']);
  assert.strictEqual(b.call({ action: 'state', pass: PASS, by: 'Kim' }).state.points.week.Lee, 3);
});

test('ranked catch-up: 2nd 1.5x, 3rd 2x, 4th 2.5x, at least +1 per place behind (api 71)', () => {
  const b = fresh();
  const today = b.isoDate(new Date());
  const rv = rows(b, 'Review'), H = rv[0];
  const row = (o) => H.map((h) => (o[h] === undefined ? '' : o[h]));
  const add = (id, who, at, pts, why) => rv.push(row({ id, created: today, type: why === 'check' ? 'check' : 'profile', detail: 'q (i001)', status: 'closed', answer: 'Out (' + who + ')', audience: who, answered_at: today + 'T' + at, points: pts, points_to: who, points_why: why }));
  add('r901', 'Kim', '09:00:00', 3, 'check'); // everyone 0: no bonus → Kim 3
  add('r902', 'Lee', '09:01:00', 3, 'check'); // 2nd (Kim ahead): 1.5x, +1 min → 4
  add('r903', 'Pat', '09:02:00', 1, 'other'); // 3rd (Kim, Lee ahead): 2x, +2 min → 3
  add('r904', 'Sam', '09:03:00', 3, 'check'); // 4th (all ahead): 2.5x, +3 min → 7
  let r = b.call({ action: 'state', pass: PASS, by: 'Kim' });
  assert.strictEqual(r.ok, true, r.error);
  let P = r.state.points;
  assert.deepStrictEqual([P.week.Kim, P.week.Lee, P.week.Pat, P.week.Sam], [3, 4, 3, 7]);
  assert.deepStrictEqual(P.ladder, [1.5, 2, 2.5]);
  assert.strictEqual(P.place.Sam, 1); assert.strictEqual(P.mult.Sam, 0);
  assert.strictEqual(P.place.Lee, 2); assert.strictEqual(P.mult.Lee, 1.5);
  assert.strictEqual(P.place.Kim, 3); assert.strictEqual(P.place.Pat, 3, 'ties share the better place');
  assert.strictEqual(P.mult.Kim, 2);
  const log = b.call({ action: 'pointsLog', pass: PASS, by: 'Kim' }).result;
  assert.ok(log.entries.some((e) => e.id === 'r904' && e.pts === 7 && e.bonus === 4));
  // Points scored before catchup_ranked_from keep the flat rule.
  b._ss.getSheetByName('Settings')._data.push(['catchup_ranked_from', today + 'T23:59']);
  P = b.call({ action: 'state', pass: PASS, by: 'Kim' }).state.points;
  assert.deepStrictEqual([P.week.Kim, P.week.Lee, P.week.Pat, P.week.Sam], [3, 4, 2, 4]);
});

test('away: no kid missions or go-look cards, open ones close as away; state.away (api 71)', () => {
  const b = fresh();
  const today = b.isoDate(new Date());
  const st = b._ss.getSheetByName('Settings')._data;
  st.push(['away_from', b.addDays(today, -1) + 'T16:00'], ['away_until', b.addDays(today, 1) + 'T20:00']);
  const ct = st.find((x) => x[0] === 'cards_through'); if (ct) ct[1] = ''; 
  const rv = rows(b, 'Review'), H = rv[0];
  const row = (o) => H.map((h) => (o[h] === undefined ? '' : o[h]));
  rv.push(row({ id: 'r900', created: today, type: 'check', detail: 'Go check the Milk (i001) Options: Plenty; Out', status: 'open', audience: 'Kim' }));
  rv.push(row({ id: 'r901', created: today, type: 'profile', detail: 'Favorite cookie? Options: A; B', status: 'open', audience: 'Kim' }));
  let r = b.call({ action: 'state', pass: PASS, by: 'Kim' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.state.away, b.addDays(today, 1) + 'T20:00');
  const all = rows(b, 'Review'), h = all[0], get = (x, k) => x[h.indexOf(k)];
  const r900 = all.find((x) => get(x, 'id') === 'r900');
  assert.strictEqual(get(r900, 'status'), 'closed'); assert.strictEqual(get(r900, 'outcome'), 'away');
  assert.strictEqual(get(all.find((x) => get(x, 'id') === 'r901'), 'status'), 'open', 'questions stay');
  assert.ok(!all.some((x) => get(x, 'status') === 'open' && ['check', 'settle'].indexOf(get(x, 'type')) >= 0 && ['Kim', 'Lee'].indexOf(get(x, 'audience')) >= 0), 'no new kid missions');
  // Once away_until has passed, it's off.
  st.find((x) => x[0] === 'away_until')[1] = b.addDays(today, -1) + 'T20:00';
  assert.strictEqual(b.call({ action: 'state', pass: PASS, by: 'Kim' }).state.away, '');
});

test('weekly prize: last week winner gets a dessert card; the pick goes on the List as needed (api 59)', () => {
  const b = fresh();
  const lastWeek = b.addDays(b.isoDate(new Date()), -7);
  b._ss.getSheetByName('Settings')._data.find((x) => x[0] === 'points_start')[1] = b.addDays(lastWeek, -7);
  const rv = rows(b, 'Review'), H = rv[0];
  const row = (o) => H.map((h) => (o[h] === undefined ? '' : o[h]));
  rv.push(row({ id: 'r901', created: lastWeek, type: 'check', detail: 'q (i001)', status: 'closed', answer: 'Out (Kim)', audience: 'Kim', answered_at: lastWeek + 'T09:00:00', points: 3, points_to: 'Kim', points_why: 'check' }));
  let r = b.call({ action: 'state', pass: PASS, by: 'Kim' });
  assert.strictEqual(r.ok, true, r.error);
  assert.match(r.state.points.prize, /dessert/);
  const cards = r.state.review.filter((x) => x.type === 'prize');
  assert.strictEqual(cards.length, 1);
  assert.strictEqual(cards[0].audience, 'Kim');
  // Only once a week.
  b._ss.getSheetByName('Settings')._data.find((x) => x[0] === 'cards_through')[1] = '2000-01-01';
  r = b.call({ action: 'state', pass: PASS, by: 'Kim' });
  assert.strictEqual(r.state.review.filter((x) => x.type === 'prize').length, 1);
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: cards[0].id, answer: 'Cookies & cream ice cream (Kim)' });
  assert.strictEqual(r.ok, true, r.error);
  const li = r.state.list.find((x) => /cookies & cream/i.test(x.name));
  assert.ok(li, 'pick is on the List');
  assert.strictEqual(li.status, 'needed');
  assert.match(String(li.note), /dessert pick/);
  // prize off = no line.
  b._ss.getSheetByName('Settings')._data.push(['prize', 'off']);
  assert.strictEqual(b.call({ action: 'state', pass: PASS, by: 'Kim' }).state.points.prize, '');
});

test('who planned it and who is cooking (api 60)', () => {
  const t = tabs();
  t.Review.push(['r950', '2026-11-05', 'meal_request', 'Kim wants Pancakes for dinner, next week. (m01) Options: Plan it; Not now', 'open', '', 'parents', '', 'Kim', '', '', '', '', '', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  const D = b.addDays(b.isoDate(new Date()), 3); // a date still in the plan window (was a fixed Nov 12)
  let r = b.call({ action: 'planSet', pass: PASS, by: 'Sam', date: D, meal_id: 'm01', slot: 'dinner' });
  assert.strictEqual(r.ok, true, r.error);
  let p = r.state.plan.find((x) => String(x.date).slice(0, 10) === D);
  assert.strictEqual(p.planned_by, 'Sam');
  assert.strictEqual(p.asked_by, 'Kim');
  assert.match(String(p.planned_at), /^2026|^\d{4}-/);
  // Anyone signs up; a kid only for herself; a parent for anyone.
  r = b.call({ action: 'planCook', pass: PASS, by: 'Lee', date: D, name: 'Lee' });
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(b.call({ action: 'planCook', pass: PASS, by: 'Lee', date: D, name: 'Kim' }).error);
  r = b.call({ action: 'planCook', pass: PASS, by: 'Pat', date: D, name: 'pat' });
  p = r.state.plan.find((x) => String(x.date).slice(0, 10) === D);
  assert.strictEqual(p.cook, 'Pat; Lee');
  r = b.call({ action: 'planCook', pass: PASS, by: 'Lee', date: D, name: 'Lee', on: false });
  assert.strictEqual(r.state.plan.find((x) => String(x.date).slice(0, 10) === D).cook, 'Pat');
  // Re-saving the same meal keeps the cook; a swap clears it and records the new planner.
  r = b.call({ action: 'planSet', pass: PASS, by: 'Pat', date: D, meal_id: 'm01', slot: 'dinner', note: '' });
  assert.strictEqual(r.state.plan.find((x) => String(x.date).slice(0, 10) === D).cook, 'Pat');
  assert.ok(b.call({ action: 'planCook', pass: PASS, by: 'Pat', date: '2026-11-13', name: 'Pat' }).error, 'nothing planned');
  assert.ok(b.call({ action: 'planCook', pass: PASS, by: 'Pat', date: D, name: 'Zed' }).error);
});

test('"Not what we had" marks the night not made and clears its other cards (api 61)', () => {
  const t = tabs();
  // Dates in the script's time zone (America/New_York), like the backend; the machine's own clock is UTC on CI,
  // where after 7 pm Eastern it's already tomorrow.
  const iso = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const today = iso(new Date());
  const yest = iso(new Date(Date.now() - 86400000));
  t.Plan.push(['2026-11-01', '', 'm01', yest, 'dinner', '', '']);
  const opts = 'Options: 😍; 🙂; 😐; 👎';
  t.Review.push(
    ['r960', today, 'rate', 'How was Pancakes yesterday? (m01) ' + opts, 'open', '', 'Kim', '', '', '', '', '', '', '', '', '', ''], // old card, no date
    ['r961', today, 'rate', 'How was Pancakes yesterday? (m01) (' + yest + ') ' + opts, 'open', '', 'Pat', '', '', '', '', '', '', '', '', '', ''],
    ['r962', today, 'helped', 'Did Kim help cook Pancakes yesterday? (m01) (' + yest + ') Options: Cooked it; Helped; Not this time', 'open', '', 'parents', '', '', '', '', '', '', '', 'Kim', '', ''],
    ['r963', today, 'rate', 'How was Pancakes on Mon? (m01) (2026-01-05) ' + opts, 'open', '', 'Lee', '', '', '', '', '', '', '', '', '', '']); // another night: stays
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  const before = b.call({ action: 'state', pass: PASS, by: 'Pat' }).state.mealStats.m01.made;
  const r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: 'r960', answer: 'Not what we had (Kim)' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.notHad.date, yest);
  const closed = r.result.notHad.closed;
  assert.ok(closed.includes('r961') && closed.includes('r962') && !closed.includes('r963'), closed.join());
  // Today's automatic cards for that dinner (made by the state call) are cleared too.
  assert.ok(!rows(b, 'Review').some((x) => /Pancakes/.test(x[3]) && x[4] === 'open' && x[0] !== 'r963'));
  const st = (id) => r.state.review.find((x) => x.id === id);
  assert.ok(!st('r961') || st('r961').status !== 'open');
  assert.strictEqual(rows(b, 'Review').find((x) => x[0] === 'r963')[4], 'open');
  const plan = rows(b, 'Plan');
  const col = plan[0].indexOf('not_had');
  assert.match(String(plan.find((x) => x[3] === yest)[col]), /^Kim, /);
  assert.strictEqual(r.state.mealStats.m01.made, before - 1);
});

test('same kind: one cheddar covers the meals; a second is asked about, not added (api 62)', () => {
  const t = tabs();
  const { H } = require('./fixture');
  const it = (id, name) => H.Items.map((h) => ({ id: id, name: name, store: 'GE', group: 'Cheese & deli', status: 'Sometimes' })[h] || '');
  t.Items.push(it('i010', 'Shredded cheddar'), it('i011', 'Cheddar chunk'), it('i012', 'Mozzarella'));
  t.Meals.push(['m02', 'Chili', 'i011;i012', '', 'dinner', '', ''], ['m03', 'Omelets', 'i010', '', 'breakfast', '', '']);
  t.Review.push(['r900', '2026-11-06', 'kind', 'Are these the same thing when a meal needs it? Shredded cheddar, Cheddar chunk (kind cheddar) (i010) (i011) Options: Yes, one covers it; No, keep them apart', 'open', '', 'Sam', '', '', '', '', '', '', '', '', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  // Before the kind is set, both go on the List.
  let r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Sam', id: 'r900', answer: 'Yes, one covers it (Sam)' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.sameKind.items, ['i010', 'i011']);
  assert.strictEqual(r.state.items.find((x) => x.id === 'i011').kind, 'cheddar');
  r = b.call({ action: 'addMeal', pass: PASS, by: 'Sam', meal_id: 'm03' });
  r = b.call({ action: 'addMeal', pass: PASS, by: 'Pat', meal_id: 'm02' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.same_kind.length, 1);
  assert.strictEqual(r.result.same_kind[0].used, 'Shredded cheddar');
  const ched = r.state.list.filter((x) => /cheddar/i.test(x.name));
  assert.strictEqual(ched.length, 1, ched.map((x) => x.name).join());
  assert.match(String(ched[0].note), /also covers Cheddar chunk for Chili/);
  assert.match(String(ched[0].wanted_by), /Sam;Pat/);
  assert.ok(r.state.list.some((x) => x.item_id === 'i012'), 'mozzarella still added');
  // Add anyway really adds it; then the daily card asks which one.
  r = b.call({ action: 'add', pass: PASS, by: 'Pat', item_id: 'i011', anyway: true });
  assert.strictEqual(r.result.merged, false);
  const rv = rows(b, 'Review');
  const h = rv[0];
  const card = b.makeSameKind(new Date().toISOString().slice(0, 10), []);
  assert.strictEqual(card.length, 1);
  assert.match(card[0].detail, /Options: Keep both; Just Shredded cheddar; Just Cheddar chunk/);
  rv.push(['r990', '2026-11-06', 'same_kind', card[0].detail, 'open', '', 'parents'].concat(new Array(h.length - 7).fill('')));
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: 'r990', answer: 'Just Shredded cheddar (Pat)' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.sameKind.dropped.length, 1);
  assert.strictEqual(r.state.list.filter((x) => /cheddar/i.test(x.name)).length, 1);
  // Missions skip a cheddar while one is on the List.
  const items = rows(b, 'Items');
  const kids = ['Kim'];
  const ms = b.makeMissions(new Date().toISOString().slice(0, 10), kids, [], [{ meal_id: 'm02', date: new Date().toISOString().slice(0, 10), slot: 'dinner' }], { m02: { name: 'Chili', item_ids: 'i011;i012' } });
  assert.ok(!ms.some((m) => /\(i011\)/.test(m.detail)), 'chunk not checked');
  assert.ok(items.length > 1);
});

test('staples get checked: pantry items go out as weekly missions; a before-the-order sweep (api 63)', () => {
  const b = loadBackend(tabs(), { FAMILY_PASSCODE: PASS });
  let r = b.call({ action: 'itemSave', pass: PASS, by: 'Pat', id: 'i002', fields: { pantry: 'Y' } });
  assert.strictEqual(r.ok, true, r.error);
  b.call({ action: 'itemSave', pass: PASS, by: 'Pat', id: 'i004', fields: { pantry: 'Y' } });
  b.call({ action: 'stockLog', pass: PASS, by: 'Pat', item_id: 'i004', level: 'plenty' }); // just seen: not due
  // Make today's cards again so the missions see the staples.
  const st = b._ss.getSheetByName('Settings')._data;
  st.forEach((x) => { if (x[0] === 'cards_through') x[1] = ''; });
  r = b.call({ action: 'state', pass: PASS, by: 'Pat' });
  assert.strictEqual(r.ok, true, r.error);
  const s2 = r.state.staples.find((x) => x.id === 'i002'), s4 = r.state.staples.find((x) => x.id === 'i004');
  assert.ok(s2 && s2.due && !s2.last, JSON.stringify(r.state.staples));
  assert.ok(s4 && !s4.due && s4.level === 'plenty');
  const kidCard = (b2) => rows(b2, 'Review').slice(1).map((x) => x.join('|')).find((x) => /Staples check: go check the .*\(i002\)/.test(x));
  assert.ok(kidCard(b), 'a staples mission for i002');
  // The parents' sweep before an order says so on the card.
  r = b.call({ action: 'missionsAsk', pass: PASS, by: 'Pat', kind: 'staples', items: [{ id: 'i005' }] });
  assert.strictEqual(r.result.sent, 1);
  assert.ok(r.state.review.some((x) => /Staples check before the order: go check the .*\(i005\)/.test(x.detail)));
});

test('calmer Inbox: answeredToday, inbox_daily and item_parent in state (api 64)', () => {
  const t = tabs();
  t.Review.push(['r951', '2026-11-01', 'clarify', 'Which bread? Options: White; Wheat', 'open', '', 'Pat', '', '', '', '', '', '', '', '', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  let s = b.call({ action: 'state', pass: PASS, by: 'Pat' }).state;
  assert.strictEqual(s.settings.inbox_daily, 3, 'default daily batch (3 since api 85)');
  assert.strictEqual(s.settings.item_parent, '');
  assert.strictEqual((s.answeredToday || {}).Pat || 0, 0);
  const r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: 'r951', answer: 'Wheat (Pat)' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.state.answeredToday.Pat, 1);
  b._ss.getSheetByName('Settings')._data.push(['inbox_daily', '0'], ['item_parent', 'Sam']);
  s = b.call({ action: 'state', pass: PASS, by: 'Pat' }).state;
  assert.strictEqual(s.settings.inbox_daily, 0, '0 turns the batch off');
  assert.strictEqual(s.settings.item_parent, 'Sam');
});

test('pick-up / eat out fills a slot with a place, not a meal (api 65)', () => {
  const b = fresh();
  const iso = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const day = iso(new Date(Date.now() + 3 * 86400000));
  const row = (r) => r.state.plan.find((x) => String(x.date).slice(0, 10) === day && x.slot === 'dinner');
  let r = b.call({ action: 'planSet', pass: PASS, by: 'Pat', date: day, meal_id: 'm01', slot: 'dinner' });
  assert.strictEqual(r.ok, true, r.error);
  r = b.call({ action: 'planSet', pass: PASS, by: 'Sam', date: day, slot: 'dinner', meal_id: '', out: 'pickup', place: '  Moonlit   Burgers ' });
  assert.strictEqual(r.ok, true, r.error);
  let p = row(r);
  assert.strictEqual(p.meal_id, '');
  assert.strictEqual(p.out, 'pickup');
  assert.strictEqual(p.place, 'Moonlit Burgers');
  assert.strictEqual(p.planned_by, 'Sam');
  assert.deepStrictEqual(r.state.outPlaces.map((x) => [x.place, x.out, x.n]), [['Moonlit Burgers', 'pickup', 1]]);
  // A lunch out somewhere else, no place given.
  r = b.call({ action: 'planSet', pass: PASS, by: 'Pat', date: day, slot: 'lunch', out: 'eatout' });
  assert.strictEqual(r.state.plan.find((x) => String(x.date).slice(0, 10) === day && x.slot === 'lunch').out, 'eatout');
  // Kids can't plan it.
  assert.ok(b.call({ action: 'planSet', pass: PASS, by: 'Kim', date: day, slot: 'dinner', out: 'pickup', place: 'X' }).error);
  // Planning a meal there again clears out / place.
  r = b.call({ action: 'planSet', pass: PASS, by: 'Pat', date: day, meal_id: 'm01', slot: 'dinner', note: '' });
  p = row(r);
  assert.strictEqual(p.meal_id, 'm01');
  assert.strictEqual(p.out, '');
  assert.strictEqual(p.place, '');
  // Clearing the slot removes the row.
  r = b.call({ action: 'planSet', pass: PASS, by: 'Pat', date: day, meal_id: '', slot: 'dinner', note: '' });
  assert.strictEqual(row(r), undefined);
});

test('Inbox dashboard: cardStats counts cards done and missions per person (api 66)', () => {
  const t = tabs();
  const iso = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const today = iso(new Date());
  t.Review.push(
    ['r961', today, 'check', 'Go check the milk (i001): how much do we have? Options: Plenty; Some; Out', 'open', '', 'Kim', '', '', '', '', '', '', '', '', '', ''],
    ['r962', today, 'check', 'Go check the bread (i002): how much do we have? Options: Plenty; Some; Out', 'closed', '', 'Kim', '', '', '', '', '', '', '', '', '', ''],
    ['r963', today, 'clarify', 'Which bread? Options: White; Wheat', 'open', '', 'Kim', '', '', '', '', '', '', '', '', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  let s = b.call({ action: 'state', pass: PASS, by: 'Kim' }).state;
  assert.ok(s.cardStats && s.cardStats.people.Kim, 'cardStats in state');
  assert.strictEqual(s.cardStats.people.Kim.week, 0);
  let r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: 'r961', answer: 'Plenty (Kim)' });
  assert.strictEqual(r.ok, true, r.error);
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: 'r963', answer: 'Wheat (Kim)' });
  const K = r.state.cardStats.people.Kim;
  assert.strictEqual(K.today, 2);
  assert.strictEqual(K.week, 2);
  assert.strictEqual(K.kinds.mission, 1);
  assert.strictEqual(K.kinds.other, 1);
  assert.strictEqual(K.days.reduce((a, x) => a + x, 0), 2);
  assert.deepStrictEqual(K.missions, { given: 2, done: 1, expired: 1 });
  assert.strictEqual(r.state.cardStats.people.Lee.week, 0);
});

test('just ordered counts as covered: a mission Out adds nothing to the List (api 67)', () => {
  const t = tabs();
  const iso = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const today = iso(new Date());
  t.Review.push(
    ['r971', today, 'check', 'Go check the milk: how much do we have? (i001) Options: Plenty; Some; A little; Out', 'open', '', 'Kim', '', '', '', '', '', '', '', '', '', ''],
    ['r972', today, 'check', 'Go check the bread: how much do we have? (i002) Options: Plenty; Some; A little; Out', 'open', '', 'Kim', '', '', '', '', '', '', '', '', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  // The order went in: i001's row is bought.
  let r = b.call({ action: 'add', pass: PASS, by: 'Pat', item_id: 'i001' });
  r = b.call({ action: 'update', pass: PASS, by: 'Pat', id: r.result.id, fields: { status: 'bought' } });
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.state.ordered && r.state.ordered.i001, 'state.ordered has the item');
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: 'r971', answer: 'Out (Kim)' });
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(!r.state.list.some((x) => x.item_id === 'i001'), 'no second row for an item just ordered');
  assert.ok(rows(b, 'Stock').some((x) => x[1] === 'i001' && x[2] === 'out'), 'the sighting still counts');
  // Nothing ordered → the usual request.
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: 'r972', answer: 'Out (Kim)' });
  assert.strictEqual(r.state.list.find((x) => x.item_id === 'i002').status, 'requested');
});

test('must-haves: parents set Items must_have; kids can’t; a before-the-order check (api 68)', () => {
  const b = loadBackend(tabs(), { FAMILY_PASSCODE: PASS });
  let r = b.call({ action: 'itemSave', pass: PASS, by: 'Pat', id: 'i002', fields: { must_have: 'yes' } });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.state.items.find((x) => x.id === 'i002').must_have, 'Y');
  assert.ok(!b.call({ action: 'itemSave', pass: PASS, by: 'Kim', id: 'i004', fields: { must_have: 'Y' } }).ok, 'kids can’t');
  r = b.call({ action: 'itemSave', pass: PASS, by: 'Pat', id: 'i002', fields: { must_have: '' } });
  assert.strictEqual(r.state.items.find((x) => x.id === 'i002').must_have, '');
  r = b.call({ action: 'missionsAsk', pass: PASS, by: 'Pat', kind: 'musthave', items: [{ id: 'i005' }] });
  assert.strictEqual(r.result.sent, 1);
  assert.ok(r.state.review.some((x) => /Must-have check before the order: go check the .*\(i005\)/.test(x.detail)));
});

test('missionsAsk kind item: send the girls to check one item (api 70)', () => {
  const b = loadBackend(tabs(), { FAMILY_PASSCODE: PASS });
  const r = b.call({ action: 'missionsAsk', pass: PASS, by: 'Pat', kind: 'item', items: [{ id: 'i005' }] });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.sent, 1);
  const card = r.state.review.find((x) => /\(i005\)/.test(x.detail) && x.type === 'check');
  assert.ok(card && /^🔎 Go check the /.test(card.detail), card && card.detail);
  assert.ok(!/meal plan/.test(card.detail));
  assert.ok(!b.call({ action: 'missionsAsk', pass: PASS, by: 'Kim', kind: 'item', items: [{ id: 'i004' }] }).ok, 'kids can’t');
});

test('kids suggest meals into empty spots; a parent locks one in (api 72)', () => {
  const t = tabs();
  t.Meals.push(['m02', 'Tacos', 'i006', '', 'dinner', '', ''], ['m03', 'Pizza', 'i005', '', 'dinner', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  const iso = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const day = iso(new Date(Date.now() + 2 * 86400000));
  const past = iso(new Date(Date.now() - 2 * 86400000));
  const open = (s) => s.review.filter((r) => r.type === 'meal_request' && r.status === 'open');
  assert.deepStrictEqual(b.call({ action: 'state', pass: PASS, by: 'Kim' }).state.settings.kid_suggest_slots, ['dinner']);
  // Two girls, two picks for the same dinner; no limit.
  let r = b.call({ action: 'mealRequest', pass: PASS, by: 'Kim', meal_id: 'm02', slot: 'dinner', date: day });
  assert.strictEqual(r.ok, true, r.error);
  const kimId = r.result.id;
  r = b.call({ action: 'mealRequest', pass: PASS, by: 'Lee', meal_id: 'm03', slot: 'dinner', date: day });
  assert.strictEqual(r.ok, true, r.error);
  const leeId = r.result.id;
  assert.strictEqual(b.call({ action: 'mealRequest', pass: PASS, by: 'Kim', meal_id: 'm02', slot: 'dinner', date: day }).result.already, true);
  r = b.call({ action: 'mealRequest', pass: PASS, by: 'Kim', meal_id: 'm03', slot: 'dinner', date: day });
  assert.strictEqual(r.ok, true, 'the same girl can suggest more than one');
  assert.strictEqual(open(r.state).length, 3);
  assert.match(open(r.state).find((x) => x.id === kimId).detail, /^Kim suggests Tacos for dinner on \w{3} \d+\/\d+\. \(m02\) \(\d{4}-\d\d-\d\d\) Options: Lock it in; Not now$/);
  // Breakfast is off until Settings says so; past days and planned spots are refused.
  assert.match(b.call({ action: 'mealRequest', pass: PASS, by: 'Kim', meal_id: 'm01', slot: 'breakfast', date: day }).error, /dinner/);
  assert.ok(b.call({ action: 'mealRequest', pass: PASS, by: 'Kim', meal_id: 'm02', slot: 'dinner', date: past }).error);
  // A kid can't lock it in.
  assert.match(b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: kimId, answer: 'Lock it in (Kim)' }).error, /parent/);
  // A parent locks Kim's in: planned, asked_by Kim, the other picks for that spot close.
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: kimId, answer: 'Lock it in (Pat)' });
  assert.strictEqual(r.ok, true, r.error);
  const p = r.state.plan.find((x) => String(x.date).slice(0, 10) === day && x.slot === 'dinner');
  assert.strictEqual(p.meal_id, 'm02');
  assert.strictEqual(p.asked_by, 'Kim');
  assert.strictEqual(p.planned_by, 'Pat');
  assert.strictEqual(open(r.state).length, 0);
  const leeRow = rows(b, 'Review').find((x) => x[0] === leeId);
  assert.strictEqual(leeRow[4], 'closed');
  assert.strictEqual(leeRow[11], 'spot planned (Pat)');
  // Now it's taken: the same meal again is refused (api 74: a different one is a "something else" suggestion).
  assert.match(b.call({ action: 'mealRequest', pass: PASS, by: 'Lee', meal_id: 'm02', slot: 'dinner', date: day }).error, /already the plan/);
  // Settings "all" opens breakfast too.
  const t2 = tabs(); t2.Settings.push(['kid_suggest_slots', 'all']);
  const b2 = loadBackend(t2, { FAMILY_PASSCODE: PASS });
  r = b2.call({ action: 'mealRequest', pass: PASS, by: 'Kim', meal_id: 'm01', slot: 'breakfast', date: day });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.state.settings.kid_suggest_slots, ['breakfast', 'lunch', 'snack', 'dinner']);
  // A parent planning the spot another way closes it too.
  r = b2.call({ action: 'planSet', pass: PASS, by: 'Sam', date: day, slot: 'breakfast', out: 'eatout', place: 'Diner' });
  assert.strictEqual(r.state.review.filter((x) => x.type === 'meal_request' && x.status === 'open').length, 0);
});

test('💭 Pick a meal (Thu + Mon) and 📊 Poppy’s take (api 73)', () => {
  const t = tabs();
  t.Settings.push(['kid_suggest_slots', 'dinner, breakfast'], ['cards_through', '2099-01-01']); // the test makes the cards itself
  t.Meals.push(['m02', 'Tacos', 'i006', '', 'dinner', '', '']);
  t.Plan[0] = t.Plan[0].concat(['not_had']);
  const iso = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const add = (d, n) => iso(new Date(new Date(d + 'T12:00:00').getTime() + n * 86400000));
  const today = iso(new Date());
  let thu = today; while (new Date(thu + 'T12:00:00').getDay() !== 4) thu = add(thu, 1);
  const mon = add(thu, 4);
  // Past plan: 5 breakfasts (4 not had), 4 dinners (all made).
  for (let k = 1; k <= 5; k++) t.Plan.push(['wk', '', 'm01', add(thu, -k), 'breakfast', '', '', k <= 4 ? 'Kim, ' + add(thu, -k + 1) : '']);
  for (let k = 1; k <= 4; k++) t.Plan.push(['wk', '', 'm02', add(thu, -k), 'dinner', '', '', '']);
  t.List.push(['L00001', 'i001', 'Bananas', 'Either', 1, '', 'Pat', '2026-11-01', 'needed', '', '', '', '', '', '', '', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  const rv = () => b.readTab('Review');
  const put = (cards, at) => cards.forEach((c) => b.appendObj('Review', Object.assign({ id: 'r' + b.nextIdNum(rv()), created: at + 'T07:00:00', status: 'open', answer: '' }, c)));

  // Not on a Wednesday.
  assert.strictEqual(b.makeSuggestNudge(add(thu, -1), ['Kim', 'Lee'], rv(), b.readTab('Plan')).length, 0);
  // Thursday: one card each for next week.
  let cards = b.makeSuggestNudge(thu, ['Kim', 'Lee'], rv(), b.readTab('Plan'));
  assert.strictEqual(cards.length, 2);
  assert.match(cards[0].detail, /^💭 Your turn: pick a breakfast or dinner for next week \(Mon \d+\/\d+ – Sun \d+\/\d+\)\. .*\(\d{4}-\d\d-\d\d\) Options: Pick one; Not this week$/);
  assert.ok(cards[0].detail.indexOf('(' + mon + ')') > 0);
  put(cards, thu);
  // Kim suggests Tacos for Monday's dinner: her card is answered and scores as Due soon.
  let r = b.call({ action: 'mealRequest', pass: PASS, by: 'Kim', meal_id: 'm02', slot: 'dinner', date: mon });
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.result.card, 'card answered');
  const kimCard = rv().find((x) => x.type === 'suggest' && x.audience === 'Kim');
  assert.strictEqual(kimCard.status, 'answered');
  assert.match(kimCard.answer, /^Picked Tacos for dinner on Mon \d+\/\d+ \(Kim\)$/);
  assert.strictEqual(kimCard.points_why, 'task');
  // Monday: only Lee (no pick yet) gets "Still time"; her Thursday card closes.
  cards = b.makeSuggestNudge(mon, ['Kim', 'Lee'], rv(), b.readTab('Plan'));
  assert.strictEqual(cards.length, 1);
  assert.strictEqual(cards[0].audience, 'Lee');
  assert.match(cards[0].detail, /^💭 Still time to pick a breakfast or dinner for this week/);
  assert.strictEqual(rv().find((x) => x.type === 'suggest' && x.audience === 'Lee').outcome, 'replaced');
  put(cards, mon);
  const leeNew = rv().filter((x) => x.type === 'suggest' && x.audience === 'Lee' && x.status === 'open')[0];
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Lee', id: leeNew.id, answer: 'Not this week (Lee)' });
  assert.strictEqual(r.result.points, 0);
  // Every spot planned → no card.
  const t2 = tabs();
  for (let k = 0; k < 7; k++) ['breakfast', 'dinner'].forEach((sl) => t2.Plan.push(['wk', '', 'm01', add(mon, k), sl, '', '']));
  const b2 = loadBackend(t2, { FAMILY_PASSCODE: PASS });
  assert.strictEqual(b2.makeSuggestNudge(thu, ['Kim'], b2.readTab('Review'), b2.readTab('Plan')).length, 0);

  // 🗑 We tossed some, twice → Poppy's take on Thursday: breakfasts + bananas.
  r = b.call({ action: 'stockLog', pass: PASS, by: 'Pat', item_id: 'i001', level: 'waste' });
  assert.strictEqual(r.ok, true, r.error);
  b.call({ action: 'stockLog', pass: PASS, by: 'Sam', item_id: 'i001', level: 'waste' });
  assert.strictEqual(b.readTab('Stock').filter((s) => s.level === 'waste' && s.source === 'tossed').length, 2);
  const mealOf = {}; b.readTab('Meals').forEach((m) => (mealOf[m.id] = m));
  assert.strictEqual(b.makeTake(add(thu, 1), rv(), b.readTab('Plan'), mealOf).length, 0, 'Thursdays only');
  const takes = b.makeTake(thu, rv(), b.readTab('Plan'), mealOf);
  assert.strictEqual(takes.length, 2);
  assert.match(takes[0].detail, /^📊 Poppy’s take: 4 of the last 5 planned breakfasts were marked Not what we had \(4 weeks\)\. Most skipped: Pancakes \(4×\)\. Dinners mostly happen: 4 of 4\. Plan fewer breakfasts\? Options: Plan fewer of them; Keep planning them; Good to know$/);
  assert.match(takes[1].detail, /we tossed Bananas 2 times .*\(i001\) Options: Stop buying it; Buy less; It’s fine$/);
  put(takes, thu);
  // makeWaste won't ask about bananas again on top.
  assert.strictEqual(b.makeWaste(thu, rv()).length, 0);
  const bananaCard = rv().find((x) => x.type === 'take' && /Bananas/.test(x.detail));
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: bananaCard.id, answer: 'Stop buying it (Pat)' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.take.drop, true);
  assert.strictEqual(b.readTab('Items').find((i) => i.id === 'i001').status, 'Drop');
  assert.strictEqual(b.readTab('List').find((x) => x.id === 'L00001').status, 'skipped');
  // Asked this Thursday → not again the same day.
  assert.strictEqual(b.makeTake(thu, rv(), b.readTab('Plan'), mealOf).length, 0);
});

test('kids suggest something else for a planned spot; a parent swaps it in (api 74)', () => {
  const t = tabs();
  t.Meals.push(['m02', 'Tacos', 'i006', '', 'dinner', '', ''], ['m03', 'Pizza', 'i005', '', 'dinner', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  const iso = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const day = iso(new Date(Date.now() + 2 * 86400000));
  const day2 = iso(new Date(Date.now() + 3 * 86400000));
  const open = (s) => s.review.filter((r) => r.type === 'meal_request' && r.status === 'open');
  assert.strictEqual(b.call({ action: 'planSet', pass: PASS, by: 'Pat', date: day, slot: 'dinner', meal_id: 'm02' }).ok, true);
  // Kim wants Pizza instead of Tacos.
  let r = b.call({ action: 'mealRequest', pass: PASS, by: 'Kim', meal_id: 'm03', slot: 'dinner', date: day });
  assert.strictEqual(r.ok, true, r.error);
  const kimId = r.result.id;
  assert.strictEqual(r.result.instead, 'Tacos');
  assert.match(open(r.state)[0].detail, /^Kim suggests Pizza instead of Tacos for dinner on \w{3} \d+\/\d+\. \(m03\) \(\d{4}-\d\d-\d\d\) Options: Swap it in; Keep the plan$/);
  // The plan is untouched until a parent says so; a parent re-saving the same meal doesn't close it.
  assert.strictEqual(r.state.plan.find((x) => String(x.date).slice(0, 10) === day).meal_id, 'm02');
  r = b.call({ action: 'planSet', pass: PASS, by: 'Pat', date: day, slot: 'dinner', meal_id: 'm02', note: 'early' });
  assert.strictEqual(open(r.state).length, 1);
  // Kids still can't; a parent's Swap it in replaces the plan.
  assert.match(b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: kimId, answer: 'Swap it in (Kim)' }).error, /parent/);
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Sam', id: kimId, answer: 'Swap it in (Sam)' });
  assert.strictEqual(r.ok, true, r.error);
  const p = r.state.plan.find((x) => String(x.date).slice(0, 10) === day && x.slot === 'dinner');
  assert.strictEqual(p.meal_id, 'm03');
  assert.strictEqual(p.asked_by, 'Kim');
  assert.strictEqual(p.planned_by, 'Sam');
  // Keep the plan: nothing changes. A parent planning something else closes open swap ideas.
  b.call({ action: 'planSet', pass: PASS, by: 'Pat', date: day2, slot: 'dinner', meal_id: 'm03' });
  const lee = b.call({ action: 'mealRequest', pass: PASS, by: 'Lee', meal_id: 'm02', slot: 'dinner', date: day2 }).result.id;
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: lee, answer: 'Keep the plan (Pat)' });
  assert.strictEqual(r.state.plan.find((x) => String(x.date).slice(0, 10) === day2).meal_id, 'm03');
  b.call({ action: 'mealRequest', pass: PASS, by: 'Lee', meal_id: 'm02', slot: 'dinner', date: day2 });
  r = b.call({ action: 'planSet', pass: PASS, by: 'Pat', date: day2, slot: 'dinner', out: 'eatout', place: 'Diner' });
  assert.strictEqual(open(r.state).length, 0);
  // Eating out stays locked.
  assert.match(b.call({ action: 'mealRequest', pass: PASS, by: 'Lee', meal_id: 'm02', slot: 'dinner', date: day2 }).error, /eating out/);
});

test('a List row no store sells gets a parents card; typing what to buy splits it (api 74)', () => {
  const t = tabs();
  const b0 = loadBackend(t, { FAMILY_PASSCODE: PASS });
  const ih = b0._ss.getSheetByName('Items')._data[0];
  const item = (o) => ih.map((h) => (o[h] !== undefined ? o[h] : ''));
  t.Items.push(item({ id: 'i090', name: 'Brownie mix', store: 'GE', group: 'Pantry', status: 'Sometimes' }),
    item({ id: 'i091', name: 'Whipped cream', store: 'Either', group: 'Dairy', status: 'Sometimes', aliases: 'reddi-wip' }),
    item({ id: 'i092', name: 'Brownies and whipped cream', store: 'Either', group: 'Snacks' }),
    item({ id: 'i093', name: 'Zorble', store: 'Either', group: 'Other' }));
  t.Settings.push(['cards_through', '2099-01-01']); // no cards until the rows are in
  const ph = b0._ss.getSheetByName('Products')._data[0];
  t.Products.push(ph.map((h) => ({ item_id: 'i090', store: 'GE', product: 'Duncan Hines brownie mix' })[h] || ''),
    ph.map((h) => ({ item_id: 'i091', store: 'GE', product: 'Reddi-wip Original' })[h] || ''));
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  let r = b.call({ action: 'add', pass: PASS, by: 'Sam', item_id: 'i092' });
  const rowId = r.result.id;
  const row2 = b.call({ action: 'add', pass: PASS, by: 'Sam', item_id: 'i093' }).result.id;
  b.call({ action: 'add', pass: PASS, by: 'Sam', item_id: 'i090' }); // sold somewhere: no card
  b._ss.getSheetByName('Settings')._data.forEach((x) => { if (x[0] === 'cards_through') x[1] = ''; });
  r = b.call({ action: 'state', pass: PASS, by: 'Pat' });
  const cards = r.state.review.filter((x) => x.type === 'unmapped');
  assert.strictEqual(cards.length, 2, JSON.stringify(cards)); // the brownies row and Zorble; brownie mix is sold at GE
  const c1 = cards.find((x) => x.detail.indexOf('(' + rowId + ')') >= 0);
  assert.match(c1.detail, /Options: Take it off; Leave it$/);
  // "brownie mix + reddi-wip": both match (name, alias) → the row is skipped, two rows take its place, the item is Drop.
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: c1.id, answer: 'brownie mix, reddi-wip (Pat)' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.result.unmapped.split, ['i090', 'i091']);
  const list = r.state.list;
  assert.ok(!list.some((x) => x.id === rowId), 'the combined row is off the List');
  assert.ok(list.some((x) => x.item_id === 'i091' && x.status === 'needed'));
  assert.strictEqual(r.state.items.find((x) => x.id === 'i092').status, 'Drop');
  // Something it can't match stays for Claude; Take it off skips the row.
  const c2 = cards.find((x) => x.id !== c1.id);
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: c2.id, answer: 'zorbleberries (Pat)' });
  assert.deepStrictEqual(r.result.unmapped.unmatched, ['zorbleberries']);
  assert.ok(r.state.list.some((x) => x.id === row2));
});

test('api 75: Use soon "Still good" right after a same-day Plenty keeps the Plenty', () => {
  const b = fresh();
  b.call({ action: 'stockLog', pass: PASS, by: 'Pat', item_id: 'i005', level: 'plenty' });
  const r = b.call({ action: 'useSoon', pass: PASS, by: 'Pat', item_id: 'i005', what: 'good' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.state.stock.i005.level, 'plenty');
  // a real look later still counts
  const r2 = b.call({ action: 'stockLog', pass: PASS, by: 'Pat', item_id: 'i005', level: 'low' });
  assert.strictEqual(r2.state.stock.i005.level, 'low');
});

// Dec 1 (api 76): the girls' experience.
function girlsSetup(extra) {
  const t = tabs();
  t.Items.push(['i010', 'Frank\'s RedHot', 'Either', 'Pantry', '', '', 'Always', '', '', '', '', '', '', '', '', ''],
    ['i011', 'Chicken breasts', 'Either', 'Meat', '', '', 'Always', '', '', '', '', '', '', '', '', ''],
    ['i012', 'Shrimp', 'WF', 'Meat', '', '', 'Always', '', '', '', '', '', '', '', '', '']);
  t.Meals.push(['m02', 'Buffalo Chicken Wraps', 'i010;i011', '', 'dinner', '', ''],
    ['m03', 'Taco Night', 'i011', '', 'dinner', '', ''],
    ['m04', 'Boiled Shrimp', 'i012;i005', "From Kim's wish (r1).", 'dinner', '', ''],
    ['m05', 'Mac & Cheese', 'i002', '', 'dinner', '', '']);
  if (extra) extra(t);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  const today = b.isoDate(new Date());
  const rv = rows(b, 'Review'), H = rv[0];
  const add = (o) => rv.push(H.map((h) => (o[h] === undefined ? '' : o[h])));
  const daily = () => { const st = b._ss.getSheetByName('Settings')._data; const ct = st.find((x) => x[0] === 'cards_through'); if (ct) ct[1] = ''; return b.call({ action: 'state', pass: PASS, by: 'Kim' }); };
  const open = (who) => { const all = rows(b, 'Review'), h = all[0]; return all.slice(1).map((x) => { const o = {}; h.forEach((k, i) => (o[k] = x[i])); return o; }).filter((o) => o.status === 'open' && (!who || o.audience === who)); };
  return { b, today, add, daily, open };
}

test('💭 Still love it? after 2 head-to-head losses, once; the answer is the new vote (api 76)', () => {
  const g = girlsSetup();
  const d0 = g.b.addDays(g.today, -10), d1 = g.b.addDays(g.today, -5);
  g.add({ id: 'r101', created: d0, type: 'vote', detail: 'Dinner vote: how do you feel about Taco Night? (m03) Options: 😍; 🙂; 😐; 👎', status: 'answered', answer: '😍 (Kim)', audience: 'Kim', answered_at: d0 });
  g.add({ id: 'r102', created: d1, type: 'pick', detail: '🥊 Head-to-head! Which dinner do you like more: Taco Night or Mac & Cheese? (m03) (m05) Options: Taco Night; Mac & Cheese; Same', status: 'closed', answer: 'Mac & Cheese (Kim)', audience: 'Kim', answered_at: d1 });
  g.add({ id: 'r103', created: d1, type: 'pick', detail: '🥊 Head-to-head! Which dinner do you like more: Boiled Shrimp or Taco Night? (m04) (m03) Options: Boiled Shrimp; Taco Night; Same', status: 'closed', answer: 'Boiled Shrimp (Kim)', audience: 'Kim', answered_at: d1 });
  const r = g.daily();
  assert.strictEqual(r.ok, true, r.error);
  const card = g.open('Kim').find((o) => o.type === 'vote' && /^💭/.test(o.detail));
  assert.ok(card, 'a Still love it? card');
  assert.match(card.detail, /other dinners over Taco Night in 2 head-to-heads\. Still love it\? \(m03\)/);
  assert.ok(r.state.review.some((x) => x.id === card.id), 'not hidden as a repeat');
  const a = g.b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: card.id, answer: '😐 (Kim)' });
  assert.strictEqual(a.ok, true, a.error);
  assert.strictEqual(a.state.mealStats.m03.voters.Kim, '😐');
  g.daily();
  assert.ok(!g.open('Kim').some((o) => /^💭.*Still love it\?/.test(o.detail)), 'not asked again'); // Mondays also bring a 💭 Pick a meal reminder
});

test('eating style: mild_only flags buffalo, less_meat flags meat (not shrimp); no head-to-heads with them (api 76)', () => {
  const g = girlsSetup((t) => t.Settings.push(['mild_only', 'Kim'], ['less_meat', 'Kim']));
  g.add({ id: 'r101', created: g.today, type: 'vote', detail: 'Dinner vote: how do you feel about Buffalo Chicken Wraps? (m02)', status: 'answered', answer: '😍 (Kim)', audience: 'Kim', answered_at: g.today });
  const r = g.daily();
  assert.deepStrictEqual(r.state.mealFlags.m02, { spicy: true, meat: true });
  assert.deepStrictEqual(r.state.mealFlags.m03, { spicy: false, meat: true });
  assert.ok(!r.state.mealFlags.m04, 'shrimp is not meat');
  assert.deepStrictEqual(r.state.eatStyle.Kim, { mild: true, lessMeat: true });
  const c = g.open('Kim').find((o) => /^💭/.test(o.detail));
  assert.match(c.detail, /Buffalo Chicken Wraps is on the spicy side, and you like mild food\. Still love it\? \(m02\)/);
  assert.ok(!g.open('Kim').some((o) => o.type === 'pick' && /\(m0[23]\)/.test(o.detail)), 'no head-to-heads with meals that clash');
});

test('repeats: a second vote on a meal and a same-worded question are hidden and closed (api 76)', () => {
  const g = girlsSetup();
  const d0 = g.b.addDays(g.today, -3);
  g.add({ id: 'r101', created: d0, type: 'vote', detail: 'Dinner vote: how do you feel about Taco Night? (m03)', status: 'answered', answer: '🙂 (Kim)', audience: 'Kim', answered_at: d0 });
  g.add({ id: 'r102', created: g.today, type: 'vote', detail: 'Dinner vote: how do you feel about 🌮 Taco Night? (m03) Options: 😍; 🙂; 😐; 👎', status: 'open', audience: 'Kim' });
  g.add({ id: 'r103', created: d0, type: 'vote', detail: 'Dinner vote: how do you feel about Mac & Cheese? (m05)', status: 'answered', answer: 'Not what we had (Kim)', audience: 'Kim', answered_at: d0 });
  g.add({ id: 'r104', created: g.today, type: 'vote', detail: 'Dinner vote: how do you feel about Mac & Cheese? (m05)', status: 'open', audience: 'Kim' });
  g.add({ id: 'r105', created: d0, type: 'profile', detail: 'How do you eat these days? Options: Everything; Less meat', status: 'answered', answer: 'Less meat (Kim)', audience: 'Kim', answered_at: d0 });
  g.add({ id: 'r106', created: g.today, type: 'profile', detail: '🥗 How do you eat these days? Options: Everything; Less meat', status: 'open', audience: 'Kim' });
  g.add({ id: 'r107', created: g.today, type: 'profile', detail: 'Favorite soup?', status: 'open', audience: 'Kim' });
  g.add({ id: 'r108', created: g.today, type: 'vote', detail: 'Dinner vote: how do you feel about Mac & Cheese? (m05)', status: 'open', audience: 'Lee' });
  let s = g.b.call({ action: 'state', pass: PASS, by: 'Kim' }).state;
  const ids = s.review.map((x) => x.id);
  ['r102', 'r104', 'r106'].forEach((id) => assert.ok(ids.indexOf(id) < 0, id + ' hidden'));
  ['r107', 'r108'].forEach((id) => assert.ok(ids.indexOf(id) >= 0, id + ' shown'));
  g.daily();
  const all = rows(g.b, 'Review'), h = all[0];
  const st = (id) => all.find((x) => x[0] === id)[h.indexOf('status')];
  assert.strictEqual(st('r102'), 'closed'); assert.strictEqual(st('r106'), 'closed'); assert.strictEqual(st('r107'), 'open');
  // Once we've made Mac & Cheese since the "Not what we had", the vote is fair again.
  rows(g.b, 'Plan').push([g.today, '', 'm05', g.b.addDays(g.today, -1), 'dinner', '', '']);
  g.add({ id: 'r109', created: g.today, type: 'vote', detail: 'Dinner vote: how do you feel about Mac & Cheese? (m05)', status: 'open', audience: 'Kim' });
  s = g.b.call({ action: 'state', pass: PASS, by: 'Kim' }).state;
  assert.ok(s.review.some((x) => x.id === 'r109'));
});

test('missions: at most 1 a kid (api 85, was 2), never the same item to the same kid within 14 days (api 76)', () => {
  const g = girlsSetup((t) => {
    for (let n = 20; n < 30; n++) t.Items.push(['i0' + n, 'Thing ' + n, 'GE', 'Pantry', '', '', 'Always', '', '', '3', '2026-01-01', '2026-01-01', '7', '', '', '']);
  });
  g.add({ id: 'r101', created: g.b.addDays(g.today, -5), type: 'check', detail: 'Go check the Thing 20: how much do we have? (i020) Options: Plenty', status: 'closed', answer: 'Some (Kim)', audience: 'Kim' });
  g.daily();
  const kim = g.open('Kim').filter((o) => o.type === 'check'), lee = g.open('Lee').filter((o) => o.type === 'check');
  assert.ok(kim.length <= 1 && lee.length <= 1, 'cap 1: ' + kim.length + '/' + lee.length);
  assert.ok(kim.length + lee.length >= 2, 'still one mission each');
  assert.ok(!kim.some((o) => /\(i020\)/.test(o.detail)), 'Kim not sent to Thing 20 again');
});

test('⭐ made: meals from ideas and notes, kid picks on the plan, heard lines (api 76)', () => {
  const g = girlsSetup((t) => {
    t['Meal Ideas'].push(['x001', '2026-11-28', 'Lee', 'mac and cheese', 'done', 'm05', '']);
    t.Plan[0].push('asked_by'); t.Plan.slice(1).forEach((r) => r.push(''));
    t.Review[0].push('heard');
  });
  rows(g.b, 'Plan').push([g.today, '', 'm03', g.b.addDays(g.today, 2), 'dinner', '', '', 'Kim']);
  g.add({ id: 'r101', created: g.today, type: 'profile', detail: 'Snack instead?', status: 'closed', answer: 'String cheese (Kim)', audience: 'Kim', answered_at: g.today, heard: '🧀 String cheese went on the List for your snacks.' });
  const s = g.b.call({ action: 'state', pass: PASS, by: 'Kim' }).state;
  assert.deepStrictEqual(s.made.Kim.meals, ['m04']);
  assert.deepStrictEqual(s.made.Lee.meals, ['m05']);
  assert.strictEqual(s.made.Kim.picks[0].meal_id, 'm03');
  assert.strictEqual(s.made.Kim.heard[0].text, '🧀 String cheese went on the List for your snacks.');
});

test('stores_ok passes blocked through (api 82); anything else that is not ok reads out', () => {
  const b = fresh();
  const s = rows(b, 'Settings');
  const i = s.findIndex((r) => r[0] === 'stores_ok');
  if (i >= 0) s[i][1] = 'GE=ok;WF=blocked;TGT=out;AMZ=blocked;XX=ok;GE2=what';
  else s.push(['stores_ok', 'GE=ok;WF=blocked;TGT=out;AMZ=blocked;XX=ok']);
  const r = b.call({ action: 'state', pass: PASS, by: 'Pat' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.state.settings.stores_ok, { GE: 'ok', WF: 'blocked', TGT: 'out', AMZ: 'blocked' });
});

// Dec 7 (api 83): Joni's ideas.
test('api 83: A little / Out from the item screen puts it on the List; a kid\'s is a request', () => {
  const b = fresh();
  let r = b.call({ action: 'stockLog', pass: PASS, by: 'Pat', item_id: 'i004', level: 'low' });
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.result.added, 'added');
  const row = r.state.list.find((x) => x.item_id === 'i004');
  assert.strictEqual(row.status, 'needed');
  assert.match(row.note, /A little left at home \(Pat\)/);
  // again: no second row
  r = b.call({ action: 'stockLog', pass: PASS, by: 'Sam', item_id: 'i004', level: 'out' });
  assert.ok(!r.result.added);
  assert.strictEqual(r.state.list.filter((x) => x.item_id === 'i004').length, 1);
  // a kid: request
  r = b.call({ action: 'stockLog', pass: PASS, by: 'Kim', item_id: 'i006', level: 'out' });
  assert.strictEqual(r.state.list.find((x) => x.item_id === 'i006').status, 'requested');
  // plenty adds nothing
  r = b.call({ action: 'stockLog', pass: PASS, by: 'Pat', item_id: 'i003', level: 'plenty' });
  assert.ok(!r.state.list.some((x) => x.item_id === 'i003'));
});

test('api 83: Opened today counts Use soon from the day it was opened', () => {
  const b = fresh();
  let r = b.call({ action: 'itemSave', pass: PASS, by: 'Pat', id: 'i002', fields: { open_days: '1' } });
  assert.strictEqual(r.ok, true, r.error);
  r = b.call({ action: 'stockLog', pass: PASS, by: 'Pat', item_id: 'i002', level: 'opened' });
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(r.result.expires);
  const u = r.state.useSoon.find((x) => x.item_id === 'i002');
  assert.ok(u, JSON.stringify(r.state.useSoon));
  assert.strictEqual(u.left, 1);
  assert.ok(u.opened);
  // opening doesn't change "how much is at home"
  assert.ok(!r.state.stock.i002 || r.state.stock.i002.level !== 'opened');
  // more on the List: the open one still shows
  r = b.call({ action: 'add', pass: PASS, by: 'Pat', item_id: 'i002' });
  assert.ok(r.state.useSoon.some((x) => x.item_id === 'i002'));
  // used it up: gone
  r = b.call({ action: 'useSoon', pass: PASS, by: 'Pat', item_id: 'i002', what: 'used' });
  assert.ok(!r.state.useSoon.some((x) => x.item_id === 'i002'));
  // no open_days: logged, no Use soon row
  r = b.call({ action: 'stockLog', pass: PASS, by: 'Pat', item_id: 'i005', level: 'opened' });
  assert.strictEqual(r.ok, true, r.error);
  assert.ok(!r.state.useSoon.some((x) => x.item_id === 'i005'));
});

test('no repeat checks: sweeps skip items seen lately, held after Out, or ignored by that kid (api 84)', () => {
  const b = fresh();
  const today = b.isoDate(new Date());
  const ago = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return b.isoDate(d); };
  const st = rows(b, 'Stock');
  st.push([ago(4) + 'T09:00:00', 'i001', 'plenty', '', 'Kim', 'mission', '']); // seen 4 days ago
  st.push([ago(5) + 'T09:00:00', 'i002', 'out', '', 'Lee', 'mission', '']);    // Out, not bought since
  st.push([ago(5) + 'T09:00:00', 'i003', 'plenty', '', 'Kim', 'mission', '']); // seen 5 days ago
  const rv = rows(b, 'Review');
  const H = rv[0];
  const row = (o) => H.map((h) => (o[h] === undefined ? '' : o[h]));
  // Kim let i004 retire, Lee let it close unanswered: nobody gets it from a staples sweep.
  rv.push(row({ id: 'r901', created: ago(10), type: 'check', detail: 'Go check the X (i004)', status: 'closed', audience: 'Kim', outcome: 'Later ×3, retired' }));
  rv.push(row({ id: 'r902', created: ago(16), type: 'check', detail: 'Go check the X (i004)', status: 'closed', audience: 'Lee' }));
  let r = b.call({ action: 'missionsAsk', pass: PASS, by: 'Pat', kind: 'staples', items: ['i001', 'i002', 'i003', 'i004', 'i005'].map((id) => ({ id })) });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.sent, 1, JSON.stringify(r.result));
  assert.strictEqual(r.result.lately, 4);
  assert.ok(r.state.review.some((x) => x.type === 'check' && x.status === 'open' && /\(i005\)/.test(x.detail)));
  // Must-haves use the 3-day window, so i001 (4 days) goes out; a parent's single Go check always goes.
  r = b.call({ action: 'missionsAsk', pass: PASS, by: 'Pat', kind: 'musthave', items: [{ id: 'i001' }] });
  assert.strictEqual(r.result.sent, 1);
  r = b.call({ action: 'missionsAsk', pass: PASS, by: 'Pat', kind: 'item', items: [{ id: 'i004' }] });
  assert.strictEqual(r.result.sent, 1);
  // Daily missions hold an item after Out until it's bought.
  assert.strictEqual(b.lowHeld({ last_bought: '' }, { d: ago(5), level: 'out' }, today), true);
  assert.strictEqual(b.lowHeld({ last_bought: ago(2) }, { d: ago(5), level: 'out' }, today), false);
  assert.strictEqual(b.lowHeld({ last_bought: '' }, { d: ago(25), level: 'out' }, today), false);
  assert.strictEqual(b.lowHeld({ last_bought: '' }, { d: ago(1), level: 'plenty' }, today), false);
});

test('no cart jobs for a blocked store; Check all stores skips it (api 84)', () => {
  const b = fresh();
  const s = rows(b, 'Settings');
  const i = s.findIndex((x) => x[0] === 'stores_ok');
  if (i >= 0) s[i][1] = 'GE=ok;WF=blocked;TGT=ok;AMZ=blocked'; else s.push(['stores_ok', 'GE=ok;WF=blocked;TGT=ok;AMZ=blocked']);
  let r = b.call({ action: 'cartJob', pass: PASS, by: 'Pat', store: 'AMZ', kind: 'check' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.blocked, true);
  assert.ok(!r.state.cartJobs.some((j) => j.store === 'AMZ'));
  r = b.call({ action: 'cartJob', pass: PASS, by: 'Pat', store: 'ALL', kind: 'all' });
  assert.strictEqual(r.ok, true, r.error);
  const stores = r.state.cartJobs.filter((j) => j.kind === 'check').map((j) => j.store).sort();
  assert.deepStrictEqual(stores, ['GE', 'TGT']);
  r = b.call({ action: 'cartJob', pass: PASS, by: 'Pat', store: 'GE', kind: 'build' });
  assert.ok(r.result.id && !r.result.blocked);
});

test('🗓 Sunday digest: one card each on Sundays, in place of that day\'s questions (api 86)', () => {
  const iso = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const add = (d, n) => iso(new Date(new Date(d + 'T12:00:00').getTime() + n * 86400000));
  let sun = iso(new Date()); while (new Date(sun + 'T12:00:00').getDay() !== 0) sun = add(sun, 1);
  const t = tabs();
  t.Settings.push(['sunday_digest', 'on'], ['lunch_schools', 'Kim=AAA; Lee=BBB'], ['school_menus', 'AAA|School A|; BBB|School B|']);
  t.Meals.push(['m02', 'Tacos', 'i006', '', 'dinner', '', '']);
  t.Plan.push(['wk', '', 'm02', add(sun, 1), 'dinner', '', ''], ['wk', '', 'm01', add(sun, 2), 'dinner', '', '']);
  t.Lunches = [['date', 'who', 'choice', 'by', 'at'], ["'" + add(sun, 1), 'Kim', 'buy', 'Kim', '']];
  t['School Menu'] = [['date', 'school', 'entree', 'sides', 'note', 'source', 'at'],
    ["'" + add(sun, 1), 'AAA', 'Chicken Tenders', '', '', 'test', ''], ["'" + add(sun, 2), 'AAA', '', '', 'Early dismissal', 'test', ''],
    ["'" + add(sun, 3), 'AAA', '', '', 'No school', 'test', ''], ["'" + add(sun, 4), 'AAA', '', '', 'No school', 'test', ''], ["'" + add(sun, 5), 'AAA', '', '', 'No school', 'test', '']];
  t.List.push(['L00001', 'i001', 'Bananas', 'Either', 1, '', 'Pat', '2026-11-01', 'needed', '', '', '', '', '', '', '', '', ''],
    ['L00002', 'i003', 'Chocolate milk', 'GE', 1, '', 'Lee', '2026-11-01', 'requested', '', '', '', '', '', '', '', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  const everyone = ['Pat', 'Sam', 'Kim', 'Lee'];
  const mealOf = {}; b.readTab('Meals').forEach((m) => (mealOf[m.id] = m));
  // Not on a Saturday.
  assert.strictEqual(b.makeDigest(add(sun, -1), everyone, ['Kim', 'Lee'], [], b.readTab('Plan'), mealOf, b.settingsMap()).length, 0);
  const cards = b.makeDigest(sun, everyone, ['Kim', 'Lee'], [], b.readTab('Plan'), mealOf, b.settingsMap());
  assert.strictEqual(cards.length, 4);
  const pat = cards.find((c) => c.audience === 'Pat').detail, kim = cards.find((c) => c.audience === 'Kim').detail, lee = cards.find((c) => c.audience === 'Lee').detail;
  assert.match(pat, /^🗓 Your week: Sun \d+\/\d+ – Sat \d+\/\d+\n🍽 Dinners: Mon Tacos, Tue Pancakes\. 5 nights open: Sun, Wed, Thu, Fri, Sat\.\n/);
  assert.match(pat, /🎒 Lunches: Kim: all set \(1 buy\)\. Lee: no school menu posted yet\n🛒 List: 1 thing to buy, 1 request from the kids to OK\nOptions: Looks good; Plan dinners$/);
  assert.match(kim, /🍽 Dinners: Mon Tacos, Tue Pancakes\. 5 nights open\.\n🎒 Your lunches: Mon buying \(Chicken Tenders\), Tue early dismissal\. No school Wed–Fri 🎉\n💭 Want to pick a dinner for an open night\?\nOptions: Pick a dinner; Looks good$/);
  assert.match(lee, /Options: Pick a dinner; Looks good$/);
  assert.ok(!/🎒/.test(lee), 'no lunch line when no school menu is posted');
  assert.ok(!/🛒/.test(kim), 'no List line for the kids');
  // Off by default.
  const t2 = tabs();
  const b2 = loadBackend(t2, { FAMILY_PASSCODE: PASS });
  assert.strictEqual(b2.makeDigest(sun, everyone, ['Kim', 'Lee'], [], [], {}, b2.settingsMap()).length, 0);
  // A digest answer scores like any card and changes nothing else.
  b.appendObj('Review', Object.assign({ id: 'r900', created: sun + 'T07:00:00', status: 'open', answer: '' }, cards[0]));
  const r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: 'r900', answer: 'Looks good (Pat)' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.points, 1);
});

test('🤝 plan the week together: start, change a night, both say Looks good (api 87)', () => {
  const iso = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const today = iso(new Date());
  const t = tabs();
  t.Settings.push(['team_week', 'on'], ['team_points', 'on']);
  t.Meals.push(['m02', 'Tacos', 'i006', '', 'dinner', '', ''], ['m03', 'Chili', '', '', 'dinner', '', '']);
  t.Plan.push(['wk', '', 'm02', today, 'dinner', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  // Off by default for everyone else; a kid can't start it.
  assert.match(String(b.call({ action: 'teamWeekStart', pass: PASS, by: 'Kim' }).error), /parent/);
  let r = b.call({ action: 'teamWeekStart', pass: PASS, by: 'Pat' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.state.teamWeek.status, 'open');
  assert.deepStrictEqual(r.state.teamWeek.ok, { Pat: true, Sam: false });
  let card = rows(b, 'Review').map((x, i) => i && x).filter(Boolean).find((x) => x[2] === 'week_plan');
  assert.ok(card, 'the other parent gets a card');
  assert.strictEqual(card[6], 'Sam');
  assert.match(card[3], /^🤝 Pat set up the week .* \(T001\)\n🍽 .*Tacos.*\nOptions: Looks good; Change a night$/s);
  // Sam changes tonight: Sam's change is Sam's OK, Pat now has to look again.
  r = b.call({ action: 'planSet', pass: PASS, by: 'Sam', date: today, slot: 'dinner', meal_id: 'm03' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(r.state.teamWeek.ok, { Pat: false, Sam: true });
  assert.match(r.state.teamWeek.changes[0], /^Sam: \w{3} Tacos → Chili$/);
  const patCard = r.state.review.find((x) => x.type === 'week_plan' && x.audience === 'Pat' && x.status === 'open');
  assert.ok(patCard && /Sam changed the week/.test(patCard.detail), 'Pat gets the change');
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Pat', id: patCard.id, answer: 'Looks good (Pat)' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.team.status, 'set');
  // Points: start 2 + looked over 2 + set 3 for Pat; change 2 + set 3 for Sam.
  const pts = rows(b, 'Points').slice(1);
  const sum = (who) => pts.filter((x) => x[1] === who && /^team_/.test(x[3])).reduce((a, x) => a + Number(x[2]), 0);
  assert.strictEqual(sum('Pat'), 7);
  assert.strictEqual(sum('Sam'), 5);
});

test('🤝 teamwork points stay off until team_points is on (api 87)', () => {
  const t = tabs();
  t.Settings.push(['team_week', 'on']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  const r = b.call({ action: 'teamWeekStart', pass: PASS, by: 'Pat' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(rows(b, 'Points').slice(1).filter((x) => /^team_|^vote/.test(x[3])).length, 0);
  assert.ok(!r.state.points.rules.some((x) => x.group === 'team'), 'no Teamwork rules on the points sheet');
  // Planning together off: no game-plan block data and no starting.
  const b2 = fresh();
  assert.strictEqual(b2.call({ action: 'state', pass: PASS, by: 'Pat' }).state.teamWeek, null);
  assert.ok(b2.call({ action: 'teamWeekStart', pass: PASS, by: 'Pat' }).error);
});

test('🗳 family dinner vote: Thursday cards, one open night next week, winner goes on the plan (api 87)', () => {
  const add = (d, n) => new Date(new Date(d + 'T12:00:00').getTime() + n * 86400000).toISOString().slice(0, 10);
  const thu = '2026-12-17'; // a Thursday
  const t = tabs();
  t.Settings.push(['dinner_vote', 'on'], ['team_points', 'on']);
  t.Meals.push(['m02', 'Tacos', '', '', 'dinner', '', ''], ['m03', 'Chili', '', '', 'dinner', '', ''], ['m04', 'Pasta', '', '', 'dinner', '', ''], ['m05', 'Soup', '', '', 'dinner', '', '']);
  ['m02', 'm03', 'm04'].forEach((m, i) => t.Review.push(['r0' + (10 + i), '2026-11-01T10:00:00', 'vote', 'How do you feel about it? (' + m + ')', 'answered', '😍 (Kim)', 'Kim', '', '', '', '', '', '', '', '', '', '']));
  t.Review.push(['r020', '2026-11-01T10:00:00', 'vote', 'How do you feel about it? (m05)', 'answered', '👎 (Lee)', 'Lee', '', '', '', '', '', '', '', '', '', '']);
  // Tue is planned, so the vote is for Wed.
  t.Plan.push(['wk', '', 'm02', add(thu, 5), 'dinner', '', '']);
  const b = loadBackend(t, { FAMILY_PASSCODE: PASS });
  const meals = b.readTab('Meals'), plan = b.readTab('Plan'), review = b.readTab('Review'), st = b.settingsMap();
  assert.strictEqual(b.makeDinnerVote(add(thu, 1), ['Kim', 'Lee'], review, plan, meals, st).length, 0, 'only on Thursdays');
  const cards = b.makeDinnerVote(thu, ['Kim', 'Lee'], review, plan, meals, st);
  assert.strictEqual(cards.length, 2);
  assert.match(cards[0].detail, /^🗳 Family dinner vote! What should we have for dinner on Wed \d+\/\d+\? .* \(2026-12-23\) Options: /);
  assert.ok(!/Soup/.test(cards[0].detail), 'a meal a kid dislikes is left out');
  assert.ok(!/\(m02\)/.test(cards[0].detail), 'a meal already planned that week is left out');
  const opts = cards[0].detail.split('Options: ')[1].split('; ');
  assert.strictEqual(opts.length, 2);
  // Off: no cards.
  const t2 = tabs(); const b2 = loadBackend(t2, { FAMILY_PASSCODE: PASS });
  assert.strictEqual(b2.makeDinnerVote(thu, ['Kim', 'Lee'], [], [], b2.readTab('Meals'), b2.settingsMap()).length, 0);
  // Both vote for the same dinner: it's decided and planned for Wed.
  cards.forEach((c, i) => b.appendObj('Review', Object.assign({ id: 'r9' + (10 + i), created: thu + 'T07:00:00', status: 'open', answer: '' }, c)));
  let r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Kim', id: 'r910', answer: opts[1] + ' (Kim)' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.voted, null, 'not decided until everyone votes');
  assert.strictEqual(r.result.points, 2);
  r = b.call({ action: 'reviewAnswer', pass: PASS, by: 'Lee', id: 'r911', answer: opts[1] + ' (Lee)' });
  assert.strictEqual(r.result.voted.planned, true);
  const wed = r.state.plan.find((p) => String(p.date).slice(0, 10) === '2026-12-23' && p.slot === 'dinner');
  assert.ok(wed && wed.meal_id === r.result.voted.winner, 'the winner is on the plan');
  assert.strictEqual(rows(b, 'Points').slice(1).filter((x) => x[3] === 'vote_win').length, 2);
});

test('🧺 add on the site: siteCart marks rows carted at a blocked store, no job; taking out puts them back (api 88)', () => {
  const b = fresh();
  const s = rows(b, 'Settings');
  const i = s.findIndex((x) => x[0] === 'stores_ok');
  if (i >= 0) s[i][1] = 'GE=ok;WF=blocked;TGT=ok;AMZ=blocked'; else s.push(['stores_ok', 'GE=ok;WF=blocked;TGT=ok;AMZ=blocked']);
  rows(b, 'Products').push(['i002', 'WF', 'Organic Whole Milk', '64 fl oz', '', 'exact', 'test', '', "'B07ABCDEFG", '', 5.49, '', '', '', '', '']);
  let r = b.call({ action: 'add', pass: PASS, by: 'Pat', item_id: 'i002' });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.state.products.i002.WF.sku, 'B07ABCDEFG');
  const row = r.state.list.find((x) => x.item_id === 'i002');
  const jobs0 = r.state.cartJobs.length;
  r = b.call({ action: 'siteCart', pass: PASS, by: 'Sam', store: 'WF', ids: [row.id] });
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.result.changed, 1);
  let x = r.state.list.find((y) => y.id === row.id);
  assert.strictEqual(x.status, 'carted');
  assert.strictEqual(x.cart, 'WF');
  assert.strictEqual(r.state.cartJobs.length, jobs0);
  // A kid can't; a store Claude can reach says use Put in carts.
  assert.ok(b.call({ action: 'siteCart', pass: PASS, by: 'Kim', store: 'WF', ids: [row.id] }).error);
  assert.ok(b.call({ action: 'siteCart', pass: PASS, by: 'Pat', store: 'GE', ids: [row.id] }).error);
  // Taking it out of the cart in Poppy: back to needed, no job.
  r = b.call({ action: 'cartRemove', pass: PASS, by: 'Pat', ids: [row.id] });
  assert.strictEqual(r.ok, true, r.error);
  x = r.state.list.find((y) => y.id === row.id);
  assert.strictEqual(x.status, 'needed');
  assert.ok(!x.cart && !x.cart_want);
  assert.strictEqual(r.state.cartJobs.length, jobs0);
  // Carted again, then bought: leaves the cart with no job.
  b.call({ action: 'siteCart', pass: PASS, by: 'Pat', store: 'WF', ids: [row.id] });
  r = b.call({ action: 'update', pass: PASS, by: 'Pat', id: row.id, fields: { status: 'bought' } });
  assert.strictEqual(r.ok, true, r.error);
  x = (r.state.list.find((y) => y.id === row.id) || {});
  assert.ok(!x.cart_want);
  assert.strictEqual(r.state.cartJobs.length, jobs0);
});
