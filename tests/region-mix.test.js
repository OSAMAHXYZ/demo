'use strict';
/* node tests/region-mix.test.js */
const assert = require('assert');
const Mix = require('../region-mix');

// ids
assert.strictEqual(Mix.idFor('jubail', 'esal', ['esal', 'jubail']), 'mix_esal_jubail');
assert.deepStrictEqual(Mix.parts('mix_esal_jubail'), ['esal', 'jubail']);
['esal', 'mix_esal', 'mix_esal_esal', 'mix_a_b_c', '', null].forEach((id) => assert.strictEqual(Mix.isMix(id), false));

// rows: repeats inside one file stay, a row in both files counts once
const bo = (n, who) => ({ 'Back Order Number': n, 'Salesman Name': who });
const a = [bo('1', 'A'), bo('1', 'A'), bo('2', 'A')];
const b = [bo('2', 'B'), bo('3', 'B')];
let out = Mix.mergeRows([{ region: 'esal', rows: a, at: 1 }, { region: 'jubail', rows: b, at: 2 }], 'order');
assert.deepStrictEqual(out.map((r) => r['Back Order Number'] + r['Salesman Name']), ['1A', '1A', '2B', '3B']);
assert.strictEqual(out[3]._rsRegion, 'jubail');
assert.ok(!Object.keys(out[3]).includes('_rsRegion'));

// cars: each region's file is the source for its own search area
const car = (VIN, area) => ({ VIN, 'Search Area Desc': area });
out = Mix.mergeRows([
    { region: 'esal', at: 9, areas: ['Retail Electronic Sales'], rows: [car('V1', 'Retail Electronic Sales'), car('V2', 'BIT Eastern'), car('V3', 'Retail West'), car('V4', 'Retail Electronic Sales')] },
    { region: 'jubail', at: 1, areas: ['BIT Eastern'], rows: [car('V2', 'BIT Eastern'), car('V3', 'Retail West'), car('V4', 'Retail West'), car('V5', 'Retail Electronic Sales'), car('V6', 'BIT Eastern')] }
], 'vin');
const count = (area) => out.filter((r) => r['Search Area Desc'] === area).map((r) => r.VIN).sort().join();
assert.strictEqual(count('Retail Electronic Sales'), 'V1,V4');
assert.strictEqual(count('BIT Eastern'), 'V2,V6');
assert.strictEqual(count('Retail West'), 'V3');

// settings
const people = Mix.mergeTargets([[{ name: 'Sara', target: 10 }, { name: 'Employee 9', target: 0 }], [{ name: 'sara', target: 5 }, { name: 'Zaki', target: 31 }]]);
assert.deepStrictEqual(people.map((p) => [p.id, p.name, p.target]), [[1, 'Sara', 15], [2, 'Zaki', 31]]);

// a day with one file keeps the other region's cars from its last file
const v = (vin, area) => ({ vin, vehicleSearchArea: area, age: 1 });
const day = (id, at, vehicles) => ({ id, at, vehicles, dateKey: id.slice(1) });
const month = Mix.mergeActiveMonth([
    { month: '2026-12', days: { '2026-12-01': day('a2026-12-01', 1, [v('J1', 'Retail Electronic Sales')]) }, timeline: [] },
    { month: '2026-12', days: { '2026-12-01': day('b2026-12-01', 1, [v('K1', 'BIT Eastern')]), '2026-12-02': day('b2026-12-02', 2, [v('K1', 'BIT Eastern'), v('K2', 'BIT Eastern')]) }, timeline: [] }
], [['Retail Electronic Sales'], ['BIT Eastern']]);
assert.strictEqual(month.days['2026-12-01'].count, 2);
assert.deepStrictEqual(month.days['2026-12-02'].vehicles.map((x) => x.vin).sort(), ['J1', 'K1', 'K2']);

console.log('region-mix: ok');
