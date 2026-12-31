'use strict';
/**
 * Sends pages, scripts and styles compressed, and not at all when the browser already has the same version.
 *   app.use(compressAnswers)            JSON answers of the API
 *   app.use(textFiles(root))            .html .js .css .json .svg files, just before express.static
 * A browser asks for the newest version every time, so a new deploy is seen at once.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };

function wayFor(req) {
  const ok = String(req.headers['accept-encoding'] || '');
  return /\bbr\b/.test(ok) ? 'br' : /\bgzip\b/.test(ok) ? 'gzip' : '';
}
function squeeze(way, buf, done) {
  if (way === 'br') zlib.brotliCompress(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }, done);
  else zlib.gzip(buf, { level: 6 }, done);
}

function compressAnswers(req, res, next) {
  const way = wayFor(req);
  if (!way || req.method === 'HEAD') return next();
  const send = res.send.bind(res);
  res.send = (body) => {
    // res.json() calls send() again with the text.
    if (typeof body !== 'string' || body.length < 1500 || res.getHeader('Content-Encoding') || !/json|text/.test(String(res.getHeader('Content-Type') || ''))) return send(body);
    squeeze(way, Buffer.from(body, 'utf8'), (err, small) => {
      if (res.headersSent || res.writableEnded) return;
      if (err) { send(body); return; }
      res.setHeader('Content-Encoding', way);
      res.vary('Accept-Encoding');
      send(small);
    });
    return res;
  };
  return next();
}

function textFiles(root) {
  const base = path.resolve(root);
  const kept = new Map();   // file -> { mtimeMs, size, raw, tag, br, gzip }

  function find(url) {
    let name;
    try { name = decodeURIComponent(url); } catch { return null; }
    if (name.includes('\0') || name.split(/[\\/]/).some((part) => part.startsWith('.') || part === 'node_modules')) return null;
    if (name.endsWith('/')) name += 'index.html';
    const file = path.join(base, name);
    if (!file.startsWith(base + path.sep)) return null;
    return path.extname(file) ? file : `${file}.html`;
  }

  return function sendText(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const file = find(req.path);
    const type = file && TYPES[path.extname(file).toLowerCase()];
    if (!type) return next();
    return fs.stat(file, (none, st) => {
      if (none || !st.isFile() || st.size > 8e6) return next();
      let row = kept.get(file);
      const reply = () => {
        res.setHeader('Content-Type', type);
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        res.setHeader('ETag', row.tag);
        res.vary('Accept-Encoding');
        if (String(req.headers['if-none-match'] || '').split(/\s*,\s*/).includes(row.tag)) { res.statusCode = 304; return res.end(); }
        const way = row.raw.length > 1000 ? wayFor(req) : '';
        const out = (buf) => { if (way && buf !== row.raw) res.setHeader('Content-Encoding', way); res.setHeader('Content-Length', buf.length); res.end(req.method === 'HEAD' ? undefined : buf); };
        if (!way || row[way]) return out(way ? row[way] : row.raw);
        return squeeze(way, row.raw, (err, small) => { if (!err) row[way] = small; out(err ? row.raw : small); });
      };
      if (row && row.mtimeMs === st.mtimeMs && row.size === st.size) return reply();
      return fs.readFile(file, (err, raw) => {
        if (err) return next();
        row = { mtimeMs: st.mtimeMs, size: st.size, raw, tag: `W/"${crypto.createHash('sha1').update(raw).digest('base64url')}"` };
        kept.set(file, row);
        return reply();
      });
    });
  };
}

module.exports = { compressAnswers, textFiles };
