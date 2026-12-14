/**
 * Jubail Reserved Orders shim. Load after window.RO_CONFIG on the Jubail pages only.
 * Rewrites the shared employee/admin scripts onto /api/reserved-orders-jubail,
 * isolates sessionStorage, and ignores Jeddah live-sheet WebSocket pings.
 */
(function () {
    var cfg = window.RO_CONFIG || {};
    var region = String(cfg.region || '');
    var api = String(cfg.api || '').replace(/\/+$/, '');
    var src = '/api/reserved-orders';
    if (!api || api === src) return;

    // Jubail employees belong to one of these centers (shown as the Center column, chosen in the Jubail admin).
    if (region === 'jubail' && !Array.isArray(cfg.centers)) {
        cfg.centers = [
            { id: 'khafji', label: 'Khafji Center' },
            { id: 'jubail', label: 'Jubail Center' },
            { id: 'jubail3', label: 'Jubail 3' },
            { id: 'hafr', label: 'Hafr Albatin' }
        ];
        window.RO_CONFIG = cfg;
    }

    function rewriteUrl(url) {
        if (typeof url !== 'string') return url;
        var i = url.indexOf(src);
        if (i < 0) return url;
        var after = url.slice(i + src.length);
        if (after && after.charAt(0) !== '/' && after.charAt(0) !== '?' && after.charAt(0) !== '#') return url;
        return url.slice(0, i) + api + after;
    }

    var origFetch = window.fetch;
    if (typeof origFetch === 'function') {
        window.fetch = function (input, init) {
            if (typeof input === 'string') {
                input = rewriteUrl(input);
            } else if (input && typeof input.url === 'string' && typeof Request !== 'undefined') {
                var next = rewriteUrl(input.url);
                if (next !== input.url) input = new Request(next, input);
            }
            return origFetch.call(this, input, init);
        };
    }

    var prefix = region ? region + ':' : '';
    if (prefix && typeof Storage !== 'undefined' && Storage.prototype) {
        var proto = Storage.prototype;
        var origGet = proto.getItem;
        var origSet = proto.setItem;
        var origRemove = proto.removeItem;
        function isRoKey(key) {
            return typeof key === 'string' && key.indexOf('reserved-orders') === 0;
        }
        proto.getItem = function (key) {
            if (this === sessionStorage && isRoKey(key)) return origGet.call(this, prefix + key);
            return origGet.call(this, key);
        };
        proto.setItem = function (key, value) {
            if (this === sessionStorage && isRoKey(key)) return origSet.call(this, prefix + key, value);
            return origSet.call(this, key, value);
        };
        proto.removeItem = function (key) {
            if (this === sessionStorage && isRoKey(key)) return origRemove.call(this, prefix + key);
            return origRemove.call(this, key);
        };
    }

    var OrigWS = window.WebSocket;
    if (!OrigWS) return;

    function shouldIgnore(ev) {
        try {
            var msg = JSON.parse(ev.data);
            if (msg && msg.type === 'reserved_orders_updated') {
                return String(msg.region || '') !== region;
            }
        } catch (e) { /* keep */ }
        return false;
    }

    function WrappedWS(url, protocols) {
        var ws = protocols === undefined ? new OrigWS(url) : new OrigWS(url, protocols);
        var origAdd = ws.addEventListener.bind(ws);
        ws.addEventListener = function (type, fn, opt) {
            if (type !== 'message' || typeof fn !== 'function') return origAdd(type, fn, opt);
            return origAdd('message', function (ev) {
                if (shouldIgnore(ev)) return;
                return fn.call(this, ev);
            }, opt);
        };
        var userOnMessage = null;
        Object.defineProperty(ws, 'onmessage', {
            configurable: true,
            enumerable: true,
            get: function () { return userOnMessage; },
            set: function (fn) {
                userOnMessage = fn;
                origAdd('message', function (ev) {
                    if (shouldIgnore(ev)) return;
                    if (typeof userOnMessage === 'function') userOnMessage.call(ws, ev);
                });
            }
        });
        return ws;
    }
    WrappedWS.prototype = OrigWS.prototype;
    WrappedWS.CONNECTING = OrigWS.CONNECTING;
    WrappedWS.OPEN = OrigWS.OPEN;
    WrappedWS.CLOSING = OrigWS.CLOSING;
    WrappedWS.CLOSED = OrigWS.CLOSED;
    window.WebSocket = WrappedWS;
})();
