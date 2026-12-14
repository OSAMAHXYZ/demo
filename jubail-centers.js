/* Jubail region centers — shared by the Summary dashboard, the Jubail Reserved Orders admin and the Jubail sheet.
   Pure functions only (no DOM) so they can be unit tested in Node. */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.JubailCenters = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    /** id is used as the Summary channel id and the stored staff `center` value is the display name. */
    var CENTERS = [
        { id: 'khafji', name: 'Khafji Center', short: 'Khafji' },
        { id: 'jubail', name: 'Jubail Center', short: 'Jubail' },
        { id: 'jubail3', name: 'Jubail 3', short: 'Jubail 3' },
        { id: 'hafr', name: 'Hafr Albatin', short: 'Hafr Albatin' }
    ];
    var NAMES = CENTERS.map(function (c) { return c.name; });

    function clean(value) {
        return String(value == null ? '' : value).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    }

    /** A stored center value (display name, id or short name) -> center id, or ''. */
    function idOf(value) {
        var key = clean(value).toLowerCase();
        if (!key) return '';
        for (var i = 0; i < CENTERS.length; i += 1) {
            var c = CENTERS[i];
            if (key === c.id || key === c.name.toLowerCase() || key === c.short.toLowerCase()) return c.id;
        }
        return '';
    }

    function nameOf(value) {
        var id = idOf(value);
        for (var i = 0; i < CENTERS.length; i += 1) if (CENTERS[i].id === id) return CENTERS[i].name;
        return '';
    }

    /** Free text (Plant / showroom / branch column) -> center id by keyword, or ''. */
    function fromText(text) {
        var t = clean(text).toLowerCase();
        if (!t) return '';
        if (/khafji|khafgi|khafjy|الخفجي|خفجي/.test(t)) return 'khafji';
        if (/hafr|hafar|batin|baten|الباطن|حفر/.test(t)) return 'hafr';
        if (/(jubail|jubayl|jubial|الجبيل)\s*(-|_|#|no\.?)?\s*(3|iii|three|٣)\b/.test(t) || /\b(3|iii)\s*(jubail|الجبيل)/.test(t)) return 'jubail3';
        if (/jubail|jubayl|jubial|الجبيل/.test(t)) return 'jubail';
        return '';
    }

    function personKey(value) {
        return clean(value).replace(/[.]/g, ' ').replace(/\s+/g, ' ').toLowerCase();
    }
    function nameWords(key) {
        return key.replace(/\b(al|el)\s+(?=\S)/g, '$1').split(' ').filter(Boolean);
    }
    function shortNameOf(shortKey, fullKey) {
        var short = nameWords(shortKey);
        var full = nameWords(fullKey);
        if (short.length < 2 || short.length > full.length) return false;
        if (short[0] !== full[0] || short[short.length - 1] !== full[full.length - 1]) return false;
        return short.every(function (word) { return full.indexOf(word) >= 0; });
    }
    /** Same rule the Reserved Orders sheet uses to decide whose car a row is. */
    function samePerson(a, b) {
        var x = personKey(a);
        var y = personKey(b);
        if (!x || !y) return false;
        if (x === y) return true;
        if (x.split(' ').sort().join(' ') === y.split(' ').sort().join(' ')) return true;
        return shortNameOf(x, y) || shortNameOf(y, x);
    }

    /**
     * people: [{ name, matchedSalesman, editFor[], center, active }] (the public staff list).
     * Returns fn(salesmanName) -> center id ('' when the person has no center set).
     */
    function makeResolver(people) {
        var entries = [];
        (Array.isArray(people) ? people : []).forEach(function (person) {
            var id = idOf(person && person.center);
            if (!id) return;
            var names = [person.name, person.matchedSalesman].concat(Array.isArray(person.editFor) ? person.editFor : []);
            names.forEach(function (name) {
                var key = personKey(name);
                if (key) entries.push({ key: key, name: name, id: id });
            });
        });
        var cache = Object.create(null);
        return function resolve(salesman) {
            var key = personKey(salesman);
            if (!key) return '';
            if (key in cache) return cache[key];
            var hit = '';
            for (var i = 0; i < entries.length && !hit; i += 1) if (entries[i].key === key) hit = entries[i].id;
            for (var j = 0; j < entries.length && !hit; j += 1) if (samePerson(entries[j].name, salesman)) hit = entries[j].id;
            cache[key] = hit;
            return hit;
        };
    }

    return { CENTERS: CENTERS, NAMES: NAMES, idOf: idOf, nameOf: nameOf, fromText: fromText, samePerson: samePerson, makeResolver: makeResolver };
});
