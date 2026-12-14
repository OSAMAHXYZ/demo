/**
 * Jubail centers: keyword detection from Plant text + employee -> center resolution.
 * Run: node jubail-centers.test.js
 */
"use strict";
const assert = require("assert");
const JC = require("./jubail-centers.js");

assert.deepStrictEqual(JC.CENTERS.map((c) => c.name), ["Khafji Center", "Jubail Center", "Jubail 3", "Hafr Albatin"]);

// stored values (display name, id or short name) map to the same center
assert.strictEqual(JC.idOf("Khafji Center"), "khafji");
assert.strictEqual(JC.idOf("jubail3"), "jubail3");
assert.strictEqual(JC.idOf("  Hafr Albatin "), "hafr");
assert.strictEqual(JC.idOf("Somewhere"), "");
assert.strictEqual(JC.nameOf("hafr"), "Hafr Albatin");

// Plant / showroom text
assert.strictEqual(JC.fromText("Khafji Showroom"), "khafji");
assert.strictEqual(JC.fromText("ALJ Hafr Al Batin"), "hafr");
assert.strictEqual(JC.fromText("Hafr Albatin"), "hafr");
assert.strictEqual(JC.fromText("Jubail 3"), "jubail3");
assert.strictEqual(JC.fromText("Jubail-3 Center"), "jubail3");
assert.strictEqual(JC.fromText("Jubail Center"), "jubail");
assert.strictEqual(JC.fromText("Jubail Main"), "jubail");
assert.strictEqual(JC.fromText("الخفجي"), "khafji");
assert.strictEqual(JC.fromText("حفر الباطن"), "hafr");
assert.strictEqual(JC.fromText("الجبيل"), "jubail");
assert.strictEqual(JC.fromText("Dammam"), "");
assert.strictEqual(JC.fromText("—"), "");

// Employee -> center resolution uses the same short/long name matching as the Reserved Orders sheet
const resolve = JC.makeResolver([
    { name: "Samaher Abdulmoghni Al Amri", center: "Khafji Center" },
    { name: "Zaki Al Jubran", center: "Jubail 3", editFor: ["Ali Alharbi"] },
    { name: "Nobody Center", center: "" },
    { name: "Hamad Al Otaibi", matchedSalesman: "Hamad Otaibi", center: "Hafr Albatin" },
]);
assert.strictEqual(resolve("Samaher Al Amri"), "khafji");
assert.strictEqual(resolve("samaher abdulmoghni al amri"), "khafji");
assert.strictEqual(resolve("Zaki Al Jubran"), "jubail3");
assert.strictEqual(resolve("Ali Alharbi"), "jubail3");
assert.strictEqual(resolve("Hamad Otaibi"), "hafr");
assert.strictEqual(resolve("Nobody Center"), "");
assert.strictEqual(resolve("Unknown Person"), "");
assert.strictEqual(resolve(""), "");

console.log("jubail-centers: all tests passed");
