'use strict';
/* node tests/car-match.test.js */
const assert = require('assert');
const { match, rules } = require('../car-match');

const table = (rows) => ({ rows, columns: Array.from(new Set(rows.flatMap((r) => Object.keys(r)))).map((name) => ({ name })) });
const order = (Region, no, date, colour, more) => Object.assign({ Region, 'Back Order Number': no, 'Order Date': date, 'Confirm Flag': 'Confirmed', 'Model Year': '2026', Product: 'CAMRY', 'Alj Suffix': 'AA', 'Salesman Name': 'S', 'Exterior Color 1': colour, 'Interior Color 1': '40' }, more);
const car = (VIN, area, ext, more) => Object.assign({ VIN, Product: 'CAMRY', 'ALJ Suffix': 'AA', 'Model Year': '2026', 'Exterior Color': ext, 'Interior Color': 'NEUTRAL BEIGE 40', 'Secondary Status Descripiton': 'Vehicle allocation completed', 'Search Area Desc': area, 'Allocation date': '2026-12-01' }, more);
const regions = [
  { id: 'a', city: 'A', at: 1, rtlAreas: ['Area A'], files: { rtl: 1, backorder: 1 } },
  { id: 'b', city: 'B', at: 2, rtlAreas: ['Area B'], files: { rtl: 1, backorder: 1 } }
];
function run(orders, cars, rule) {
  const day = (v) => (/^\d{4}-/.test(v) ? v : '');
  const tableOf = (list, id) => (id === 'backorder' ? table(orders) : id === 'rtl' ? table(cars[list[0].id] || []) : id === 'reserved' ? table([{ Order: '900000' }]) : table([]));
  const out = match(regions, rule || {}, { tableOf, dayOf: day, today: () => '2026-12-30' });
  return Object.assign(out, { got: Object.fromEntries(out.orders.map((o) => [o.no, o.car ? `${o.kind}:${o.car.vin}` : o.kind])) });
}

// the oldest order of all regions gets the car, and its own region comes first
let r = run([order('B', '100002', '2026-02-01', '089'), order('A', '100001', '2026-03-01', '089')], { a: [car('V1', 'Area A', 'White 089')] });
assert.deepStrictEqual(r.got, { 100002: 'between:V1', 100001: 'waiting' });
assert.deepStrictEqual(r.orders.map((o) => `${o.place}/${o.of}`), ['1/2', '2/2']);
r = run([order('B', '100002', '2026-02-01', '089')], { a: [car('V1', 'Area A', 'White 089'), car('V2', 'Area B', 'White 089')] });
assert.strictEqual(r.got[100002], 'own:V2');

// status, colour, model year and confirmation
const cars = { a: [car('V1', 'Area A', 'White 089', { 'Secondary Status Descripiton': 'Sales Order Created' })] };
assert.strictEqual(run([order('B', '100002', '2026-02-01', '089')], cars).got[100002], 'waiting');
assert.strictEqual(run([order('B', '100002', '2026-02-01', '089')], cars, { statuses: ['Sales Order Created'] }).got[100002], 'between:V1');
assert.strictEqual(run([order('B', '100002', '2026-02-01', '218')], { a: [car('V1', 'Area A', 'White 089')] }).got[100002], 'waiting');
assert.strictEqual(run([order('B', '100002', '2026-02-01', '089', { 'Model Year': '2027' })], { a: [car('V1', 'Area A', 'White 089')] }).got[100002], 'waiting');
assert.deepStrictEqual(run([order('B', '100002', '2026-02-01', '089', { 'Confirm Flag': 'Not_Confirmed' })], { a: [car('V1', 'Area A', 'White 089')] }).got, {});
// an order that already has a reserved car is left out
assert.deepStrictEqual(run([order('B', '900000', '2026-02-01', '089')], { a: [car('V1', 'Area A', 'White 089')] }).got, {});

// an area is read from the file with the newest cars, so a car that left it is not offered
r = run([order('A', '100001', '2026-02-01', '089')], { a: [car('OLD', 'Area C', 'White 089', { 'Allocation date': '2026-11-01' })], b: [car('NEW', 'Area C', 'Black 218')] });
assert.strictEqual(r.got[100001], 'waiting');

// product and suffix
const fits = rules(['CAMRY', 'COROLLA', 'COROLLA CR']);
assert.ok(fits('RAV 4', 'AA', 'RAV4', 'AA') && fits('FORTUNER', 'G2', 'FORTUNER', 'G2 GX2 4X2') && fits('HILUX DC', '1', 'HILUX DC', '01') && fits('CAMRY HEV', 'AA', 'CAMRY', 'AA'));
assert.ok(!fits('COROLLA CR', 'C5', 'COROLLA', 'C5') && !fits('CAMRY', 'AA', 'CAMRY', 'AB'));
console.log('car-match: ok');
