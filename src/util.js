'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const http = require('http');
const https = require('https');
const { promisify } = require('util');
const inflateRaw = promisify(zlib.inflateRaw);

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 DrixPanel';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- crc32 ---------------- */
const CRC_T = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf, prev = 0) {
  let c = (prev ^ 0xFFFFFFFF) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function dosDT(ms) {
  const d = new Date(ms);
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time, date];
}

/* ---------------- zip (create) ---------------- */
async function zipDir(src, dest, ignore = () => false) {
  const out = fs.createWriteStream(dest);
  const done = new Promise((ok, no) => { out.on('finish', ok); out.on('error', no); });
  const write = b => new Promise((ok, no) => out.write(b, e => (e ? no(e) : ok())));
  let offset = 0;
  const central = [];
  const put = async b => { await write(b); offset += b.length; };

  async function addEntry(abs, name, isDir) {
    const st = await fs.promises.stat(abs);
    const nameB = Buffer.from(name, 'utf8');
    const [t, d] = dosDT(st.mtimeMs);
    const lho = offset;
    const method = isDir ? 0 : 8;
    const flags = (isDir ? 0 : 8) | 0x800;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(t, 10); lh.writeUInt16LE(d, 12); lh.writeUInt16LE(nameB.length, 26);
    await put(lh); await put(nameB);
    let crc = 0, csize = 0, usize = 0;
    if (!isDir) {
      if (st.size >= 0xFFFFFFFF) throw new Error('Fail terlalu besar untuk zip: ' + name);
      const rs = fs.createReadStream(abs);
      const df = zlib.createDeflateRaw();
      rs.on('data', c => { crc = crc32(c, crc); usize += c.length; });
      rs.on('error', e => df.destroy(e));
      rs.pipe(df);
      for await (const c of df) { csize += c.length; await put(c); }
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc, 4); dd.writeUInt32LE(csize, 8); dd.writeUInt32LE(usize, 12);
      await put(dd);
    }
    central.push({ nameB, flags, method, t, d, crc, csize, usize, lho, mode: st.mode & 0o777, isDir });
  }
  async function walk(abs, rel) {
    const ents = await fs.promises.readdir(abs, { withFileTypes: true });
    for (const e of ents) {
      const a = path.join(abs, e.name), r = rel ? rel + '/' + e.name : e.name;
      if (e.isSymbolicLink() || ignore(r, e.isDirectory())) continue;
      if (e.isDirectory()) { await addEntry(a, r + '/', true); await walk(a, r); }
      else if (e.isFile()) await addEntry(a, r, false);
    }
  }
  try {
    await walk(src, '');
    if (central.length > 65535) throw new Error('Terlalu banyak fail untuk satu backup (>65535)');
    const cdStart = offset;
    for (const c of central) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE((3 << 8) | 20, 4); h.writeUInt16LE(20, 6);
      h.writeUInt16LE(c.flags, 8); h.writeUInt16LE(c.method, 10); h.writeUInt16LE(c.t, 12); h.writeUInt16LE(c.d, 14);
      h.writeUInt32LE(c.crc, 16); h.writeUInt32LE(c.csize, 20); h.writeUInt32LE(c.usize, 24); h.writeUInt16LE(c.nameB.length, 28);
      const mode = (c.isDir ? 0o040000 : 0o100000) | (c.mode || 0o644);
      h.writeUInt32LE((((mode << 16) | (c.isDir ? 0x10 : 0)) >>> 0), 38);
      h.writeUInt32LE(c.lho, 42);
      await put(h); await put(c.nameB);
    }
    const cdSize = offset - cdStart;
    if (offset >= 0xFFFFFFFF) throw new Error('Backup melebihi 4GB (zip64 tidak disokong)');
    const e = Buffer.alloc(22);
    e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(central.length, 8); e.writeUInt16LE(central.length, 10);
    e.writeUInt32LE(cdSize, 12); e.writeUInt32LE(cdStart, 16);
    await put(e);
    out.end(); await done;
    return central.length;
  } catch (e) { out.destroy(); throw e; }
}

/* ---------------- zip (extract) ---------------- */
async function readFull(fh, len, pos) {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, pos + got);
    if (!bytesRead) throw new Error('Fail zip terpotong');
    got += bytesRead;
  }
  return buf;
}
async function unzipFile(file, dest, { keep = [], onFile, maxBytes = 0 } = {}) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    const tailLen = Math.min(size, 65557);
    const tail = await readFull(fh, tailLen, size - tailLen);
    let i = tailLen - 22;
    while (i >= 0 && tail.readUInt32LE(i) !== 0x06054b50) i--;
    if (i < 0) throw new Error('Bukan fail zip yang sah');
    const n = tail.readUInt16LE(i + 10), cdSize = tail.readUInt32LE(i + 12), cdOff = tail.readUInt32LE(i + 16);
    const cd = await readFull(fh, cdSize, cdOff);
    const base = path.resolve(dest);
    if (maxBytes) {
      let total = 0, q = 0;
      for (let k = 0; k < n; k++) { total += cd.readUInt32LE(q + 24); q += 46 + cd.readUInt16LE(q + 28) + cd.readUInt16LE(q + 30) + cd.readUInt16LE(q + 32); }
      if (total > maxBytes) throw new Error(`Saiz selepas ekstrak (${(total / 1048576).toFixed(0)} MB) melebihi had (${(maxBytes / 1048576).toFixed(0)} MB)`);
    }
    let p = 0, count = 0;
    for (let k = 0; k < n; k++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('Zip rosak (central directory)');
      const made = cd.readUInt16LE(p + 4) >> 8, method = cd.readUInt16LE(p + 10), csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
      const nlen = cd.readUInt16LE(p + 28), elen = cd.readUInt16LE(p + 30), clen = cd.readUInt16LE(p + 32);
      const ext = cd.readUInt32LE(p + 38), lho = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nlen).replace(/\\/g, '/');
      p += 46 + nlen + elen + clen;
      const target = path.resolve(base, name);
      if (target !== base && !target.startsWith(base + path.sep)) throw new Error('Laluan tidak sah dalam zip: ' + name);
      if (name.endsWith('/')) { await fs.promises.mkdir(target, { recursive: true }); continue; }
      if (keep.includes(name) && fs.existsSync(target)) continue;
      const lh = await readFull(fh, 30, lho);
      const start = lho + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      const raw = csize ? await readFull(fh, csize, start) : Buffer.alloc(0);
      let data;
      if (method === 0) data = raw;
      else if (method === 8) data = await inflateRaw(raw, { maxOutputLength: usize + 1024 });
      else throw new Error('Kaedah mampatan zip tidak disokong: ' + method);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, data);
      const perm = made === 3 ? ((ext >>> 16) & 0o777) : 0;
      if (perm) { try { await fs.promises.chmod(target, perm); } catch {} }
      count++;
      if (onFile && count % 200 === 0) onFile(count, n);
    }
    return count;
  } finally { await fh.close(); }
}

/* ---------------- http ---------------- */
function request(url, { headers = {}, timeout = 20000, maxRedirects = 5 } = {}) {
  return new Promise((ok, no) => {
    const initialHost = new URL(url).host;
    const go = (u, left) => {
      const lib = u.startsWith('https') ? https : http;
      const safeHeaders = new URL(u).host === initialHost ? headers : Object.fromEntries(Object.entries(headers).filter(([k]) => !['x-api-key', 'authorization'].includes(k.toLowerCase())));
      const req = lib.get(u, { headers: { 'User-Agent': UA, ...safeHeaders }, timeout }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (left <= 0) return no(new Error('Terlalu banyak redirect'));
          return go(new URL(res.headers.location, u).toString(), left - 1);
        }
        if (res.statusCode !== 200) { res.resume(); return no(new Error('HTTP ' + res.statusCode + ' dari ' + new URL(u).host)); }
        ok(res);
      });
      req.on('timeout', () => req.destroy(new Error('Sambungan tamat masa')));
      req.on('error', no);
    };
    go(url, maxRedirects);
  });
}
async function getJSON(url, o) {
  const res = await request(url, o);
  const c = [];
  for await (const d of res) c.push(d);
  return JSON.parse(Buffer.concat(c).toString());
}
async function download(url, dest, onProgress, o) {
  const res = await request(url, o);
  const total = Number(res.headers['content-length']) || 0;
  let got = 0;
  const ws = fs.createWriteStream(dest);
  res.on('data', c => { got += c.length; if (onProgress) onProgress(got, total); });
  await new Promise((ok, no) => { res.pipe(ws); ws.on('finish', ok); ws.on('error', no); res.on('error', no); });
  return got;
}

/* ---------------- cron ---------------- */
const RANGES = { minute: [0, 59], hour: [0, 23], dom: [1, 31], month: [1, 12], dow: [0, 7] };
function parseField(str, min, max) {
  const set = new Set();
  for (const part of String(str).trim().split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) return null;
    let a, b;
    if (m[1] === '*') { a = min; b = max; }
    else if (m[1].includes('-')) { [a, b] = m[1].split('-').map(Number); }
    else { a = Number(m[1]); b = m[2] ? max : a; }
    if (a < min || b > max || a > b) return null;
    for (let v = a; v <= b; v += step) set.add(v);
  }
  return set;
}
function parseCron(c) {
  const out = {};
  for (const k of Object.keys(RANGES)) {
    const s = parseField(c[k] === undefined || c[k] === '' ? '*' : c[k], RANGES[k][0], RANGES[k][1]);
    if (!s) return null;
    out[k] = s;
  }
  if (out.dow.has(7)) out.dow.add(0);
  out.domStar = String(c.dom || '*').trim() === '*';
  out.dowStar = String(c.dow || '*').trim() === '*';
  return out;
}
function cronMatch(p, d) {
  if (!p.minute.has(d.getMinutes()) || !p.hour.has(d.getHours()) || !p.month.has(d.getMonth() + 1)) return false;
  const a = p.dom.has(d.getDate()), b = p.dow.has(d.getDay());
  if (p.domStar && p.dowStar) return true;
  if (!p.domStar && !p.dowStar) return a || b;
  return p.domStar ? b : a;
}
function nextRun(c, from = Date.now()) {
  const p = parseCron(c);
  if (!p) return null;
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatch(p, d)) return d.getTime();
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

/* ---------------- misc ---------------- */
function patchProperties(file, map) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return false; }
  const seen = new Set();
  const lines = txt.split(/\r?\n/).map(l => {
    const m = /^\s*([A-Za-z0-9_.\-]+)\s*=/.exec(l);
    if (m && Object.prototype.hasOwnProperty.call(map, m[1])) { seen.add(m[1]); return m[1] + '=' + map[m[1]]; }
    return l;
  });
  for (const k of Object.keys(map)) if (!seen.has(k)) lines.push(k + '=' + map[k]);
  fs.writeFileSync(file, lines.join('\n'));
  return true;
}
function makeIgnore(text) {
  const pats = String(text || '').split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith('#')).map(p => {
    const anch = p.startsWith('/');
    p = p.replace(/^\/+/, '').replace(/\/+$/, '');
    const re = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '[^/]');
    return new RegExp(anch ? `^${re}$` : `(^|/)${re}$`);
  });
  return rel => pats.some(r => r.test(rel));
}
async function dirSize(dir) {
  let total = 0;
  async function walk(d) {
    let ents;
    try { ents = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) { try { total += (await fs.promises.stat(p)).size; } catch {} }
    }
  }
  await walk(dir);
  return total;
}

module.exports = { sleep, crc32, zipDir, unzipFile, request, getJSON, download, parseCron, parseField, nextRun, cronMatch, patchProperties, makeIgnore, dirSize };
