'use strict';
const http = require('http');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execSync, execFile, spawnSync } = require('child_process');
const U = require('./util');
const Eggs = require('./eggs');

const DATA = process.env.DRIX_DATA || path.join(os.homedir(), '.drix-panel');
Eggs.loadImported(path.join(DATA, 'eggs.json'));
const SERVERS_DIR = path.join(DATA, 'servers');
const BACKUPS_DIR = path.join(DATA, 'backups');
const ACT_DIR = path.join(DATA, 'activity');
const CONFIG_FILE = path.join(DATA, 'config.json');
const DB_FILE = path.join(DATA, 'servers.json');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const ASSETS = { 'logo.png': 'image/png', 'favicon.png': 'image/png', 'admin.js': 'text/javascript; charset=utf-8' };
const MAX_BUF = 200000;
const ON_LINUX = process.platform === 'linux' || process.platform === 'android';
for (const d of [SERVERS_DIR, BACKUPS_DIR, ACT_DIR]) fs.mkdirSync(d, { recursive: true });

const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJSON = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const rid = () => crypto.randomBytes(4).toString('hex');
const USERS_FILE = path.join(DATA, 'users.json');
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => ({ salt, hash: crypto.scryptSync(String(pw), salt, 32).toString('hex') });
const checkPw = (u, pw) => { const h = crypto.scryptSync(String(pw), u.salt, 32), e = Buffer.from(u.hash, 'hex'); return h.length === e.length && crypto.timingSafeEqual(h, e); };
const DUMMY = { salt: '0'.repeat(32), hash: '0'.repeat(64) };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) { let bits = 0, value = 0, out = ''; for (const b of buf) { value = (value << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; out += B32[(value >>> bits) & 31]; } } if (bits) out += B32[(value << (5 - bits)) & 31]; return out; }
function base32Decode(s) { let bits = 0, value = 0; const out = []; for (const c of String(s).toUpperCase().replace(/=+$/, '')) { const n = B32.indexOf(c); if (n < 0) throw new Error('Invalid base32'); value = (value << 5) | n; bits += 5; if (bits >= 8) { bits -= 8; out.push((value >>> bits) & 255); } } return Buffer.from(out); }
function totp(secret, time = Date.now()) { const key = base32Decode(secret), counter = BigInt(Math.floor(time / 30000)), msg = Buffer.alloc(8); msg.writeUInt32BE(Number((counter >> 32n) & 0xffffffffn), 0); msg.writeUInt32BE(Number(counter & 0xffffffffn), 4); const h = crypto.createHmac('sha1', key).update(msg).digest(), off = h[h.length - 1] & 15; return String((h.readUInt32BE(off) & 0x7fffffff) % 1000000).padStart(6, '0'); }
function validTotp(secret, code) { const v = String(code || '').replace(/\s/g, ''); if (!/^\d{6}$/.test(v)) return false; const a = Buffer.from(v); for (const d of [-30000, 0, 30000]) { const b = Buffer.from(totp(secret, Date.now() + d)); if (crypto.timingSafeEqual(a, b)) return true; } return false; }
function normRecovery(code) { return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

const num = (x, min = 0, max = 1e9) => { const n = parseInt(x, 10); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : 0; };
const pubUser = u => ({ id: u.id, email: u.email, name: u.name || '', avatar: u.avatar || '', role: u.role, twoFactorEnabled: !!(u.twoFactor && u.twoFactor.enabled) });

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const json = (res, code, obj) => {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
};
const readBody = (req, limit = 5e6) => new Promise((ok, no) => {
  let n = 0, over = false; const c = [];
  req.on('data', d => { n += d.length; if (over) return; if (n > limit) { over = true; c.length = 0; return; } c.push(d); });
  req.on('end', () => (over ? no(new HttpError(413, 'Kandungan terlalu besar')) : ok(Buffer.concat(c))));
  req.on('error', no);
});
const readJSONBody = async (req, limit = 1e6) => {
  const b = await readBody(req, limit);
  if (!b.length) return {};
  try { return JSON.parse(b.toString()); } catch { throw new HttpError(400, 'Invalid JSON'); }
};
const clientIp = req => {
  const h = req.headers;
  return String(h['cf-connecting-ip'] || String(h['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?').replace(/^::ffff:/, '');
};

function killTree(proc, sig) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: 'ignore' });
    else process.kill(-proc.pid, sig);
  } catch { try { proc.kill(sig); } catch {} }
}

const dirOf = id => path.join(SERVERS_DIR, id);
function safe(id, rel = '', follow = true) {
  const base = dirOf(id);
  const full = path.resolve(base, '.' + path.sep + String(rel || '').replace(/^[/\\]+/, ''));
  if (full !== base && !full.startsWith(base + path.sep)) throw new HttpError(400, 'Invalid path');
  // symlink guard: the real location must stay inside the server directory
  let realBase; try { realBase = fs.realpathSync(base); } catch { return full; }
  let probe = follow || full === base ? full : path.dirname(full);
  for (;;) {
    try {
      const rp = fs.realpathSync(probe);
      if (rp !== realBase && !rp.startsWith(realBase + path.sep)) throw new HttpError(400, 'Laluan keluar dari folder server (symlink) tidak dibenarkan');
      break;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      const parent = path.dirname(probe);
      if (parent === probe || probe === base) break;
      probe = parent;
    }
  }
  return full;
}
const lanIps = () => {
  try { return Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address); } catch { return []; }
};
let tunnelInfo = null;
const setTunnel = t => { tunnelInfo = t ? { url: t.url, provider: t.provider, password: t.password || null } : null; };
const subst = (str, env) => String(str).replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (m, k) => (env[k] !== undefined ? env[k] : m));


async function sendSmtpMail(cfg, to, subject, body) {
  const host = String(cfg.host || '').trim(), port = Number(cfg.port) || (cfg.mode === 'ssl' ? 465 : 587);
  const from = String(cfg.from || '').trim(), fromName = String(cfg.fromName || '').trim();
  if (!host || !from || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) throw new Error('SMTP host dan email pengirim perlu dikonfigurasi');
  for (const v of [host, from, fromName, to, subject]) if (/[\r\n]/.test(v)) throw new Error('Nilai SMTP tidak sah');
  let socket;
  const waitConnect = (s, event) => new Promise((resolve, reject) => { s.once(event, resolve); s.once('error', reject); });
  if (cfg.mode === 'ssl') { socket = tls.connect({ host, port, servername: host }); await waitConnect(socket, 'secureConnect'); }
  else { socket = net.connect({ host, port }); await waitConnect(socket, 'connect'); }
  socket.setTimeout(15000, () => socket.destroy(new Error('SMTP timeout')));
  const reply = s => new Promise((resolve, reject) => {
    let data = '';
    const done = code => { s.removeListener('data', onData); s.removeListener('error', onError); resolve({ code, data }); };
    const onError = e => { s.removeListener('data', onData); reject(e); };
    const onData = chunk => { data += chunk.toString(); const m = data.match(/(?:^|\r?\n)(\d{3}) [^\r\n]*(?:\r?\n|$)/); if (m) done(Number(m[1])); };
    s.on('data', onData); s.once('error', onError);
  });
  const expect = async (s, allowed) => { const r = await reply(s); if (!allowed.includes(r.code)) throw new Error('SMTP menolak arahan (' + r.code + ')'); return r; };
  const command = async (line, allowed) => { const wait = expect(socket, allowed); socket.write(line + '\r\n'); return wait; };
  try {
    await expect(socket, [220]);
    await command('EHLO drix-panel', [250]);
    if (cfg.mode === 'starttls') {
      await command('STARTTLS', [220]);
      const raw = socket; socket = tls.connect({ socket: raw, servername: host }); await waitConnect(socket, 'secureConnect');
      await command('EHLO drix-panel', [250]);
    }
    if (cfg.username) {
      await command('AUTH LOGIN', [334]);
      await command(Buffer.from(String(cfg.username)).toString('base64'), [334]);
      await command(Buffer.from(String(cfg.password || '')).toString('base64'), [235]);
    }
    await command('MAIL FROM:<' + from + '>', [250]);
    await command('RCPT TO:<' + to + '>', [250, 251]);
    await command('DATA', [354]);
    const enc = x => Buffer.from(String(x), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').trim();
    const label = fromName ? '=?UTF-8?B?' + Buffer.from(fromName).toString('base64') + '?= ' : '';
    const msg = 'From: ' + label + '<' + from + '>\r\nTo: <' + to + '>\r\nSubject: =?UTF-8?B?' + Buffer.from(subject).toString('base64') + '?=\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' + enc(body) + '\r\n.';
    const sent = expect(socket, [250]); socket.write(msg + '\r\n'); await sent;
    const quit = expect(socket, [221]).catch(() => {}); socket.write('QUIT\r\n'); await quit;
  } finally { socket.destroy(); }
}
function start(opts = {}) {
  const cfg = readJSON(CONFIG_FILE, {});
  let users = readJSON(USERS_FILE, []);
  const saveUsers = () => writeJSON(USERS_FILE, users);
  let admin = users.find(u => u.role === 'admin'), adminPlain = null;
  if (!admin) {
    adminPlain = opts.password || cfg.password || crypto.randomBytes(9).toString('base64url');
    admin = { id: rid(), email: String(opts.adminEmail || 'admin@drix.local').trim().toLowerCase(), role: 'admin', created: Date.now(), ...hashPw(adminPlain) };
    users.push(admin); saveUsers();
    if (cfg.password) { delete cfg.password; writeJSON(CONFIG_FILE, cfg); }
  } else if (opts.password) {
    adminPlain = opts.password; Object.assign(admin, hashPw(adminPlain)); saveUsers();
  }

  /* ================= database ================= */
  let db = readJSON(DB_FILE, []);
  const save = () => writeJSON(DB_FILE, db);
  const find = id => { const s = db.find(x => x.id === id); if (!s) throw new HttpError(404, 'Server not found'); return s; };

  const overlap = (a, b) => a === b || a === '0.0.0.0' || b === '0.0.0.0';
  const portConflict = (ip, port, ignoreId) => {
    for (const s of db) for (const a of s.allocs || []) if (a.port === port && overlap(a.ip, ip) && a.id !== ignoreId) return s;
    return null;
  };
  const tcpBusy = port => new Promise(ok => {
    const t = net.createServer();
    t.once('error', () => ok(true));
    t.once('listening', () => t.close(() => ok(false)));
    t.listen(port, '0.0.0.0');
  });
  async function pickPort(startPort) {
    let p = Math.max(1024, startPort);
    for (let i = 0; i < 3000 && p <= 65535; i++, p++) {
      if (portConflict('0.0.0.0', p)) continue;
      if (await tcpBusy(p)) continue;
      return p;
    }
    throw new HttpError(409, 'Tiada port kosong ditemui');
  }
  const primary = s => (s.allocs || []).find(a => a.primary) || (s.allocs || [])[0] || null;

  // migrate older servers
  let dirty = false;
  for (const s of db) {
    if (!s.egg) { s.egg = 'custom'; dirty = true; }
    if (s.description === undefined) { s.description = ''; dirty = true; }
    if (!s.env) { s.env = {}; dirty = true; }
    if (!s.schedules) { s.schedules = []; dirty = true; }
    if (s.backupLimit === undefined) { s.backupLimit = 5; dirty = true; }
    if (!s.owner) { s.owner = admin.id; dirty = true; }
    if (!s.limits) { s.limits = { ram: 0, cpu: 0, disk: 0 }; dirty = true; }
    if (s.portLimit === undefined) { s.portLimit = 0; dirty = true; }
    if (!s.docker) { s.docker = { enabled: false, image: '' }; dirty = true; }
    if (!Array.isArray(s.allocs) || !s.allocs.length) {
      let p = 3000; while (portConflict('0.0.0.0', p)) p++;
      s.allocs = [{ id: rid(), ip: '0.0.0.0', port: p, notes: '', primary: true }]; dirty = true;
    }
  }
  if (dirty) save();

  /* ================= network info ================= */
  const pub = { ip: null, t: 0 };
  async function publicIp() {
    if (Date.now() - pub.t < 600000) return pub.ip;
    pub.t = Date.now();
    try {
      const res = await U.request('https://api.ipify.org', { timeout: 3000 });
      let d = ''; for await (const c of res) d += c;
      pub.ip = /^[\d.]+$/.test(d.trim()) ? d.trim() : null;
    } catch { pub.ip = null; }
    return pub.ip;
  }
  publicIp();

  /* ================= activity ================= */
  const acts = new Map(), actTimers = new Map();
  const actFile = id => path.join(ACT_DIR, id + '.json');
  const actList = id => { if (!acts.has(id)) acts.set(id, readJSON(actFile(id), [])); return acts.get(id); };
  function act(id, event, desc, req) {
    const l = actList(id);
    l.unshift({ t: Date.now(), event, desc, ip: req ? clientIp(req) : 'sistem', user: req && req.user ? req.user.email : null });
    if (l.length > 300) l.length = 300;
    clearTimeout(actTimers.get(id));
    actTimers.set(id, setTimeout(() => { try { writeJSON(actFile(id), l); } catch {} }, 800));
  }

  /* ================= runtime ================= */
  const rts = new Map();
  const rt = id => {
    if (!rts.has(id)) rts.set(id, { proc: null, buf: '', clients: new Set(), status: 'offline', startedAt: 0, stopTimer: null, restart: false, stats: null, disk: 0, backing: false, holdSeen: false, lastError: '' });
    return rts.get(id);
  };
  const broadcast = (r, msg) => { const d = `data: ${JSON.stringify(msg)}\n\n`; for (const c of r.clients) c.write(d); };
  const log = (r, text) => {
    if (/ready to be copied/i.test(text)) r.holdSeen = true;
    r.buf += text;
    if (r.buf.length > MAX_BUF) r.buf = r.buf.slice(-MAX_BUF);
    broadcast(r, { t: 'log', d: text });
  };
  const setStatus = (r, s) => { r.status = s; broadcast(r, { t: 'status', s }); };

  /* ---------- CPU throttle (SIGSTOP/SIGCONT duty cycle, Linux/Android/macOS) ---------- */
  const signalGroup = (r, sig) => { if (!r.proc || process.platform === 'win32') return; try { process.kill(-r.proc.pid, sig); } catch {} };
  const resume = r => { if (r.paused) { signalGroup(r, 'SIGCONT'); r.paused = false; } r.w = 1; };
  setInterval(() => {
    const t = Date.now() % 100;
    for (const r of rts.values()) {
      if (!r.proc || !(r.w < 1)) { if (r.paused) { signalGroup(r, 'SIGCONT'); r.paused = false; } continue; }
      const run = t < r.w * 100;
      if (run && r.paused) { signalGroup(r, 'SIGCONT'); r.paused = false; }
      else if (!run && !r.paused) { signalGroup(r, 'SIGSTOP'); r.paused = true; }
    }
  }, 20).unref();

  /* ---------- stats sampler ---------- */
  let CLK = 100, PAGE = 4096;
  if (ON_LINUX) { try { CLK = Number(execSync('getconf CLK_TCK').toString()) || 100; PAGE = Number(execSync('getconf PAGESIZE').toString()) || 4096; } catch {} }
  function snapshot() {
    const m = new Map();
    if (ON_LINUX) {
      let names = [];
      try { names = fs.readdirSync('/proc'); } catch {}
      for (const d of names) {
        if (!/^\d+$/.test(d)) continue;
        try {
          const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
          const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
          m.set(Number(d), { ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]), rss: Number(f[21]) * PAGE, pcpu: 0 });
        } catch {}
      }
    } else if (process.platform !== 'win32') {
      try {
        const out = execSync('ps -A -o pid=,ppid=,pcpu=,rss=', { maxBuffer: 1e7 }).toString();
        for (const line of out.trim().split('\n')) {
          const [pid, ppid, pcpu, rss] = line.trim().split(/\s+/).map(Number);
          m.set(pid, { ppid, ticks: 0, rss: rss * 1024, pcpu });
        }
      } catch {}
    }
    return m;
  }
  function treeOf(m, root) {
    const kids = new Map();
    for (const [pid, p] of m) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(pid); }
    const out = [], stack = [root];
    while (stack.length) { const pid = stack.pop(); if (m.has(pid)) out.push(pid); for (const k of kids.get(pid) || []) stack.push(k); }
    return out;
  }
  const prevTicks = new Map();
  setInterval(() => {
    const running = [...rts.entries()].filter(([, r]) => r.proc);
    if (!running.length) return;
    const m = snapshot(), now = Date.now();
    for (const [id, r] of running) {
      if (r.docker) continue;
      let ticks = 0, rss = 0, pcpu = 0;
      for (const pid of treeOf(m, r.proc.pid)) { const p = m.get(pid); ticks += p.ticks; rss += p.rss; pcpu += p.pcpu; }
      let cpu = pcpu;
      if (ON_LINUX) {
        const prev = prevTicks.get(id);
        cpu = prev && now > prev.t ? Math.max(0, (ticks - prev.ticks) / CLK / ((now - prev.t) / 1000) * 100) : 0;
        prevTicks.set(id, { ticks, t: now });
      }
      r.stats = { cpu: Math.round(cpu * 10) / 10, mem: rss };
      const sv = db.find(x => x.id === id), lim = sv && sv.limits;
      if (lim) {
        if (lim.ram > 0 && rss > lim.ram * 1048576) {
          r.overRam = (r.overRam || 0) + 1;
          if (r.overRam >= 2) {
            log(r, `\n[drix] Melebihi had RAM (${(rss / 1048576).toFixed(0)} MB > ${lim.ram} MB). Proses dihentikan.\n`);
            act(id, 'server:limit.ram', `Dihentikan: guna ${(rss / 1048576).toFixed(0)} MB, had ${lim.ram} MB`);
            resume(r); killTree(r.proc, 'SIGKILL'); r.overRam = 0;
          }
        } else r.overRam = 0;
        if (lim.cpu > 0 && ON_LINUX) {
          const U = r.stats.cpu, w = r.w === undefined ? 1 : r.w;
          if (U > lim.cpu * 1.08) r.w = Math.max(0.03, w * lim.cpu / U);
          else if (U < lim.cpu * 0.85 && w < 1) r.w = Math.min(1, w * 1.2 + 0.02);
        } else if (r.w < 1) resume(r);
      }
    }
  }, 2000).unref();
  async function sampleDisk() {
    for (const s of db) {
      const r = rt(s.id);
      if (r.diskBusy) continue;
      r.diskBusy = true;
      try { r.disk = await U.dirSize(dirOf(s.id)); } finally { r.diskBusy = false; }
    }
  }
  setInterval(sampleDisk, 30000).unref();
  sampleDisk();

  /* ================= env / startup ================= */
  function envFor(s) {
    const egg = Eggs.get(s.egg), p = primary(s), env = {};
    for (const v of egg.variables) env[v.env] = String(s.env[v.env] !== undefined ? s.env[v.env] : v.default);
    const ip = p ? p.ip : '0.0.0.0', port = p ? p.port : 0;
    env.SERVER_IP = ip; env.SERVER_IP_PROP = ip === '0.0.0.0' ? '' : ip;
    env.SERVER_PORT = String(port); env.SERVER_PORTV6 = String(port + 1); env.PORT = String(port);
    env.SERVER_ID = s.id; env.SERVER_MEMORY = String((s.limits && s.limits.ram) || 0);
    return env;
  }
  function applyConfig(s, env) {
    for (const c of Eggs.get(s.egg).config || []) {
      const file = path.join(dirOf(s.id), c.file);
      if (!fs.existsSync(file)) continue;
      const map = {};
      for (const [k, val] of Object.entries(c.find)) map[k] = subst(val, env);
      U.patchProperties(file, map);
    }
  }
  function githubConfig(body = {}) {
    const repo = String(body.repo || '').trim(), branch = String(body.branch || 'main').trim(), folder = String(body.folder || 'github-app').trim();
    let u; try { u = new URL(repo); } catch {}
    const parts = u && u.pathname.split('/').filter(Boolean);
    if (!u || u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com' || u.username || u.password || u.port || !parts || parts.length !== 2 || !/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+(?:\.git)?$/.test(parts[1])) throw new HttpError(400, 'Masukkan URL repo GitHub awam yang sah');
    if (!/^[A-Za-z0-9._/-]{1,100}$/.test(branch) || branch.startsWith('-') || branch.split('/').some(x => !x || x === '.' || x === '..')) throw new HttpError(400, 'Nama branch tidak sah');
    if (!folder || path.isAbsolute(folder) || folder.split(/[\\/]/).some(x => !x || x === '.' || x === '..') || !/^[A-Za-z0-9._/-]{1,120}$/.test(folder)) throw new HttpError(400, 'Folder mesti laluan relatif dalam fail server');
    return { repo: repo.replace(/\.git$/i, ''), branch, folder, autoSync: !!body.autoSync };
  }
  function syncGithub(s) {
    const g = s.github;
    if (!g || !g.repo) return '';
    const target = safe(s.id, g.folder); fs.mkdirSync(path.dirname(target), { recursive: true });
    const gitDir = path.join(target, '.git');
    if (fs.existsSync(target) && !fs.existsSync(gitDir)) throw new Error('Folder ' + g.folder + ' wujud tetapi bukan clone Git');
    const args = fs.existsSync(gitDir) ? ['-C', target, 'pull', '--ff-only', 'origin', g.branch] : ['clone', '--depth', '1', '--branch', g.branch, g.repo, target];
    const out = spawnSync('git', args, { cwd: dirOf(s.id), encoding: 'utf8', timeout: 120000, maxBuffer: 2e6 });
    if (out.error || out.status !== 0) throw new Error(String((out.stderr || (out.error && out.error.message) || 'Git gagal').trim()).slice(-1000));
    return String(out.stdout || '').trim();
  }
  const binaryOf = s => (s.egg === 'bedrock' ? path.join(dirOf(s.id), process.platform === 'win32' ? 'bedrock_server.exe' : 'bedrock_server') : null);

  /* ================= docker ================= */
  const dockerState = { available: null, version: '', error: '', t: 0 };
  function dockerCheck(force) {
    if (!force && dockerState.available !== null && Date.now() - dockerState.t < 30000) return dockerState;
    try {
      const out = require('child_process').execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
      dockerState.available = !!out; dockerState.version = out; dockerState.error = out ? '' : 'Daemon Docker tidak memberi respons';
    } catch (e) {
      const msg = String((e.stderr && e.stderr.toString()) || e.message || '');
      dockerState.available = false; dockerState.version = '';
      dockerState.error = e.code === 'ENOENT' ? 'Docker tidak dipasang pada mesin ini'
        : /permission denied/i.test(msg) ? 'Tiada kebenaran akses Docker (tambah user ke kumpulan "docker")'
        : /cannot connect|is the docker daemon running/i.test(msg) ? 'Daemon Docker tidak berjalan'
        : (msg.split('\n').find(x => x.trim()) || 'Docker tidak tersedia').slice(0, 200);
    }
    dockerState.t = Date.now();
    return dockerState;
  }
  const cname = s => 'drix-' + s.id;
  const dockerImage = s => (s.docker && s.docker.image) || Eggs.get(s.egg).image;
  const dockerCmd = args => { try { const c = spawn('docker', args, { stdio: 'ignore' }); c.on('error', () => {}); } catch {} };
  const IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._\-\/:@]{0,199}$/;
  function dockerArgs(s, env, cmd) {
    const egg = Eggs.get(s.egg), L = s.limits || {};
    const a = ['run', '--rm', '-i', '--init', '--name', cname(s), '--label', 'drix.panel=1', '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL', '--pids-limit', '1024',
      '-v', dirOf(s.id) + ':/home/container', '-w', '/home/container', '-e', 'HOME=/home/container'];
    if (typeof process.getuid === 'function' && process.getuid() !== 0) a.push('-u', process.getuid() + ':' + process.getgid());
    if (L.ram > 0) a.push('--memory', L.ram + 'm', '--memory-swap', L.ram + 'm');
    if (L.cpu > 0) a.push('--cpus', String(Math.max(0.01, L.cpu / 100)));
    for (const al of s.allocs) {
      const host = al.ip === '0.0.0.0' ? '' : al.ip + ':';
      for (const pr of al.primary ? [egg.proto] : ['tcp', 'udp']) a.push('-p', `${host}${al.port}:${al.port}/${pr}`);
      if (al.primary && egg.id === 'bedrock') a.push('-p', `${host}${al.port + 1}:${al.port + 1}/udp`);
    }
    for (const [k, v] of Object.entries(env)) a.push('-e', `${k}=${v}`);
    a.push('--entrypoint', 'sh', dockerImage(s), '-c', cmd);
    return a;
  }
  const UNITS = { b: 1, kb: 1e3, kib: 1024, mb: 1e6, mib: 1048576, gb: 1e9, gib: 1073741824, tb: 1e12, tib: 1099511627776 };
  const parseMem = t => { const m = /([\d.]+)\s*([A-Za-z]+)/.exec(String(t || '')); return m ? Math.round(parseFloat(m[1]) * (UNITS[m[2].toLowerCase()] || 1)) : 0; };
  const dockerBusy = new Set();
  setInterval(() => {
    for (const [id, r] of rts) {
      if (!r.proc || !r.docker || dockerBusy.has(id)) continue;
      dockerBusy.add(id);
      execFile('docker', ['stats', '--no-stream', '--format', '{{.CPUPerc}};{{.MemUsage}};{{.NetIO}}', 'drix-' + id], { timeout: 8000 }, (err, out) => {
        dockerBusy.delete(id);
        if (err || !r.proc) return;
        const [c, m, n] = String(out).trim().split(';');
        const [netIn, netOut] = String(n || '').split('/').map(x => parseMem(x));
        r.stats = { cpu: Math.round((parseFloat(c) || 0) * 10) / 10, mem: parseMem(String(m || '').split('/')[0]), netIn: netIn || 0, netOut: netOut || 0 };
      });
    }
  }, 3000).unref();
  // remove containers left over from a previous panel run (panel restarts stop servers, like non-docker mode)
  setTimeout(() => {
    if (!dockerCheck(true).available) return;
    execFile('docker', ['ps', '-aq', '--filter', 'label=drix.panel=1'], { timeout: 8000 }, (err, out) => {
      const ids = String(out || '').split(/\s+/).filter(Boolean);
      if (!err && ids.length) dockerCmd(['rm', '-f', ...ids]);
    });
  }, 300).unref();

  /* ================= power ================= */
  function startProc(s) {
    const r = rt(s.id);
    if (r.proc) return;
    if (r.status === 'installing' || r.status === 'restoring') throw new HttpError(409, 'Server sedang ' + r.status);
    if (!Eggs.get(s.egg).minecraft && s.github && s.github.autoSync) { try { const out = syncGithub(s); log(r, '[drix] GitHub sync (' + s.github.folder + '): ' + (out || 'selesai') + '\n'); } catch (e) { log(r, '[drix] GitHub sync gagal: ' + e.message + '\n'); throw new HttpError(409, 'Sync GitHub gagal: ' + e.message); } }
    const bin = binaryOf(s);
    if (bin && !fs.existsSync(bin)) { log(r, '\n[drix] bedrock_server belum dipasang. Tekan Reinstall di tab Settings.\n'); throw new HttpError(409, 'Bedrock belum dipasang, guna Reinstall di Settings'); }
    const env = envFor(s);
    const useDocker = !!(s.docker && s.docker.enabled);
    if (useDocker) {
      const st = dockerCheck(true);
      if (!st.available) { log(r, `\n[drix] Mod Docker dihidupkan tetapi Docker tidak tersedia: ${st.error}\n`); throw new HttpError(409, 'Docker tidak tersedia: ' + st.error); }
      env.SERVER_IP = '0.0.0.0'; env.SERVER_IP_PROP = '';
    }
    try { applyConfig(s, env); } catch (e) { log(r, `[drix] gagal kemas kini config: ${e.message}\n`); }
    const cmd = subst(s.cmd, env);
    log(r, `\n[drix] ${useDocker ? '[docker ' + dockerImage(s) + '] ' : ''}${env.SERVER_IP}:${env.SERVER_PORT} $ ${cmd}\n`);
    let proc;
    try {
      proc = useDocker
        ? spawn('docker', dockerArgs(s, env, cmd), { cwd: dirOf(s.id) })
        : spawn(cmd, { cwd: dirOf(s.id), shell: true, detached: process.platform !== 'win32', env: { ...process.env, ...env } });
    } catch (e) { log(r, `[drix] gagal start: ${e.message}\n`); throw new HttpError(500, e.message); }
    r.proc = proc; r.docker = useDocker; r.startedAt = Date.now(); setStatus(r, 'running');
    proc.stdin.on('error', () => {});
    proc.stdout.on('data', d => log(r, d.toString()));
    proc.stderr.on('data', d => log(r, d.toString()));
    proc.on('error', e => log(r, `[drix] error: ${e.message}\n`));
    proc.on('close', code => {
      clearTimeout(r.stopTimer);
      r.proc = null; r.docker = false; r.startedAt = 0; r.stats = null; r.w = 1; r.paused = false; prevTicks.delete(s.id);
      log(r, `\n[drix] proses tamat (code ${code})\n`);
      setStatus(r, 'offline');
      if (r.restart) { r.restart = false; setTimeout(() => { try { startProc(s); } catch {} }, 500); }
    });
  }
  function stopProc(s) {
    const r = rt(s.id);
    if (!r.proc) return;
    setStatus(r, 'stopping'); resume(r);
    if (s.stopCmd) { try { r.proc.stdin.write(s.stopCmd + '\n'); } catch {} } else if (r.docker) dockerCmd(['stop', '-t', '15', cname(s)]); else killTree(r.proc, 'SIGTERM');
    clearTimeout(r.stopTimer);
    r.stopTimer = setTimeout(() => { if (r.docker) dockerCmd(['kill', cname(s)]); else killTree(r.proc, 'SIGKILL'); }, r.docker ? 20000 : 15000);
  }
  function doPower(s, action) {
    const r = rt(s.id);
    if (action === 'start') startProc(s);
    else if (action === 'stop') stopProc(s);
    else if (action === 'kill') { clearTimeout(r.stopTimer); resume(r); if (r.docker) dockerCmd(['kill', cname(s)]); else killTree(r.proc, 'SIGKILL'); }
    else if (action === 'restart') { if (r.proc) { r.restart = true; stopProc(s); } else startProc(s); }
    else throw new HttpError(400, 'Action tidak sah');
  }

  /* ================= install ================= */
  async function installServer(s) {
    const r = rt(s.id), egg = Eggs.get(s.egg);
    if (!egg.installer) throw new HttpError(400, 'Egg ini tiada installer');
    if (r.proc) throw new HttpError(409, 'Hentikan server dahulu');
    if (r.status === 'installing' || r.status === 'restoring') throw new HttpError(409, 'Server sedang ' + r.status);
    setStatus(r, 'installing');
    log(r, `\n[drix] Memasang egg "${egg.name}"...\n`);
    act(s.id, 'server:install.start', `Pemasangan ${egg.name} bermula`);
    (async () => {
      try {
        await egg.installer({ dir: dirOf(s.id), env: envFor(s), log: line => log(r, '[drix] ' + line + '\n') });
        try { applyConfig(s, envFor(s)); } catch {}
        log(r, '[drix] Pemasangan selesai. Tekan Start.\n');
        act(s.id, 'server:install.done', 'Pemasangan selesai');
      } catch (e) {
        log(r, `[drix] Pemasangan GAGAL: ${e.message}\n`);
        act(s.id, 'server:install.fail', 'Pemasangan gagal: ' + e.message);
      } finally { setStatus(r, 'offline'); sampleDisk(); }
    })();
  }

  /* ================= backups ================= */
  const bdir = id => path.join(BACKUPS_DIR, id);
  const listBackups = id => readJSON(path.join(bdir(id), 'index.json'), []);
  const saveBackups = (id, l) => { fs.mkdirSync(bdir(id), { recursive: true }); writeJSON(path.join(bdir(id), 'index.json'), l); };
  const bfile = (sid, id) => path.join(bdir(sid), id + '.zip');
  async function withSaveHold(s, fn) {
    const r = rt(s.id);
    if (s.egg !== 'bedrock' || !r.proc) return fn();
    const w = t => { try { r.proc.stdin.write(t + '\n'); } catch {} };
    r.holdSeen = false; w('save hold'); await U.sleep(1000);
    for (let i = 0; i < 12 && !r.holdSeen; i++) { w('save query'); await U.sleep(1000); }
    try { return await fn(); } finally { w('save resume'); }
  }
  async function createBackup(s, { name, ignore = '' } = {}) {
    const r = rt(s.id);
    if (r.backing) throw new HttpError(409, 'Backup lain sedang berjalan');
    if (r.status === 'restoring' || r.status === 'installing') throw new HttpError(409, 'Server sedang ' + r.status);
    let list = listBackups(s.id);
    const limit = Number(s.backupLimit) || 0;
    if (limit > 0 && list.length >= limit) {
      const old = list.filter(b => !b.locked).sort((a, b) => a.created - b.created);
      while (list.length >= limit && old.length) {
        const o = old.shift();
        try { fs.rmSync(bfile(s.id, o.id), { force: true }); } catch {}
        list = list.filter(x => x.id !== o.id);
      }
      if (list.length >= limit) throw new HttpError(400, 'Had backup dicapai dan semua backup dikunci');
      saveBackups(s.id, list);
    }
    r.backing = true; r.lastError = '';
    const id = crypto.randomBytes(6).toString('hex'), file = bfile(s.id, id);
    fs.mkdirSync(bdir(s.id), { recursive: true });
    try {
      await withSaveHold(s, () => U.zipDir(dirOf(s.id), file, U.makeIgnore(ignore)));
      const b = { id, name: String(name || ('Backup ' + new Date().toLocaleString())).slice(0, 80), size: fs.statSync(file).size, created: Date.now(), locked: false };
      list = listBackups(s.id); list.push(b); saveBackups(s.id, list);
      act(s.id, 'server:backup.create', `Backup "${b.name}" dicipta (${(b.size / 1048576).toFixed(1)} MB)`);
      return b;
    } catch (e) {
      try { fs.rmSync(file, { force: true }); } catch {}
      r.lastError = e.message; act(s.id, 'server:backup.fail', 'Backup gagal: ' + e.message);
      throw e;
    } finally { r.backing = false; }
  }
  async function restoreBackup(s, id, truncate) {
    const r = rt(s.id);
    if (r.proc || r.status !== 'offline') throw new HttpError(409, 'Hentikan server dahulu');
    if (r.backing) throw new HttpError(409, 'Backup sedang berjalan');
    const b = listBackups(s.id).find(x => x.id === id);
    if (!b) throw new HttpError(404, 'Backup tidak ditemui');
    setStatus(r, 'restoring');
    log(r, `\n[drix] Memulihkan backup "${b.name}"...\n`);
    (async () => {
      try {
        const dir = dirOf(s.id);
        if (truncate) for (const n of fs.readdirSync(dir)) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
        const n = await U.unzipFile(bfile(s.id, id), dir);
        log(r, `[drix] Pemulihan selesai (${n} fail).\n`);
        act(s.id, 'server:backup.restore', `Backup "${b.name}" dipulihkan`);
      } catch (e) {
        log(r, `[drix] Pemulihan GAGAL: ${e.message}\n`);
        act(s.id, 'server:backup.restore.fail', 'Pemulihan gagal: ' + e.message);
      } finally { setStatus(r, 'offline'); sampleDisk(); }
    })();
  }

  /* ================= schedules ================= */
  const running = new Set();
  async function doTask(s, t) {
    const r = rt(s.id);
    if (t.action === 'command') {
      if (!r.proc) throw new Error('Server tidak berjalan');
      r.proc.stdin.write(t.payload + '\n');
      act(s.id, 'schedule:task.command', 'Command dihantar: ' + t.payload);
    } else if (t.action === 'power') {
      doPower(s, t.payload);
      act(s.id, 'schedule:task.power', 'Power: ' + t.payload);
    } else if (t.action === 'backup') {
      await createBackup(s, { name: 'Jadual ' + new Date().toLocaleString(), ignore: t.payload });
    }
  }
  async function runSchedule(s, sch, manual) {
    if (running.has(sch.id)) return;
    running.add(sch.id);
    sch.lastRun = Date.now(); save();
    act(s.id, 'schedule:run', `Jadual "${sch.name}" ${manual ? 'dijalankan manual' : 'dijalankan'}`);
    try {
      if (sch.onlyOnline && !rt(s.id).proc) { act(s.id, 'schedule:skip', `Jadual "${sch.name}" dilangkau (server offline)`); return; }
      for (const t of sch.tasks) {
        if (t.offset) await U.sleep(t.offset * 1000);
        try { await doTask(s, t); } catch (e) { act(s.id, 'schedule:task.fail', `Tugas ${t.action} gagal: ${e.message}`); break; }
      }
    } finally { running.delete(sch.id); }
  }
  let lastMin = 0;
  setInterval(() => {
    const now = new Date(), key = Math.floor(now.getTime() / 60000);
    if (key === lastMin) return;
    lastMin = key;
    for (const s of db) for (const sch of s.schedules) {
      if (!sch.active) continue;
      const p = U.parseCron(sch.cron);
      if (p && U.cronMatch(p, now)) runSchedule(s, sch, false).catch(() => {});
    }
  }, 15000).unref();
  function cleanSchedule(b) {
    const name = String(b.name || '').trim().slice(0, 60);
    if (!name) throw new HttpError(400, 'Nama jadual diperlukan');
    const cron = {};
    for (const k of ['minute', 'hour', 'dom', 'month', 'dow']) cron[k] = String(b.cron && b.cron[k] !== undefined && b.cron[k] !== '' ? b.cron[k] : '*').trim();
    if (!U.parseCron(cron)) throw new HttpError(400, 'Ungkapan cron tidak sah');
    const tasks = (Array.isArray(b.tasks) ? b.tasks : []).slice(0, 10).map(t => {
      const action = String(t.action), payload = String(t.payload || '').slice(0, 500);
      if (!['command', 'power', 'backup'].includes(action)) throw new HttpError(400, 'Jenis tugas tidak sah');
      if (action === 'power' && !['start', 'stop', 'restart', 'kill'].includes(payload)) throw new HttpError(400, 'Power action tidak sah');
      if (action === 'command' && !payload.trim()) throw new HttpError(400, 'Command tidak boleh kosong');
      return { action, payload, offset: Math.max(0, Math.min(900, parseInt(t.offset, 10) || 0)) };
    });
    if (!tasks.length) throw new HttpError(400, 'Sekurang-kurangnya satu tugas diperlukan');
    return { name, cron, active: b.active !== false, onlyOnline: !!b.onlyOnline, tasks };
  }
  const schView = sch => ({ ...sch, nextRun: sch.active ? U.nextRun(sch.cron) : null, running: running.has(sch.id) });

  const allowedIps = () => ['0.0.0.0', '127.0.0.1', ...lanIps()];
  const canAccess = (u, sv) => u.role === 'admin' || sv.owner === u.id;
  const needAdmin = rq => { if (!rq.user || rq.user.role !== 'admin') throw new HttpError(403, 'Perlu akses admin'); };
  function setEnv(sv, envObj, changed) {
    const known = new Map(Eggs.get(sv.egg).variables.map(x => [x.env, x]));
    for (const [k, val] of Object.entries(envObj || {})) {
      const def = known.get(k);
      if (!def) continue;
      const v = String(val).slice(0, 500);
      if (/[\r\n]/.test(v)) throw new HttpError(400, 'Nilai tidak boleh mengandungi baris baharu');
      if (def.options && !def.options.includes(v)) throw new HttpError(400, `Nilai tidak sah untuk ${def.name}`);
      if (sv.env[k] !== v) { sv.env[k] = v; if (changed) changed.push(k); }
    }
  }
  async function diskGuard(sv, extra) {
    const lim = sv.limits && sv.limits.disk;
    if (!lim) return;
    const r = rt(sv.id);
    r.disk = await U.dirSize(dirOf(sv.id));
    if (r.disk + extra > lim * 1048576) throw new HttpError(507, `Had disk dicapai (${lim} MB)`);
  }
  const cleanLimits = b => ({ ram: num(b && b.ram, 0, 1e7), cpu: num(b && b.cpu, 0, 100000), disk: num(b && b.disk, 0, 1e8) });

  /* ================= views ================= */
  function view(s) {
    const r = rt(s.id), egg = Eggs.get(s.egg), p = primary(s), env = envFor(s);
    return {
      id: s.id, name: s.name, description: s.description, egg: egg.id, eggName: egg.name, proto: egg.proto, minecraft: !!egg.minecraft,
      status: r.status, startedAt: r.startedAt, uptime: r.startedAt ? Date.now() - r.startedAt : 0,
      cpu: r.stats ? r.stats.cpu : 0, mem: r.stats ? r.stats.mem : 0, disk: r.disk || 0, backing: r.backing,
      netTraffic: r.docker && r.stats ? { inbound: r.stats.netIn || 0, outbound: r.stats.netOut || 0 } : null,
      address: p ? { ip: p.ip, port: p.port } : null,
      cmd: s.cmd, stopCmd: s.stopCmd || '', preview: subst(s.cmd, env), backupLimit: s.backupLimit, dir: dirOf(s.id),
      owner: s.owner, ownerEmail: (users.find(u => u.id === s.owner) || {}).email || '-', limits: s.limits, portLimit: s.portLimit || 0,
      docker: { enabled: !!(s.docker && s.docker.enabled), image: (s.docker && s.docker.image) || '', defaultImage: egg.image, active: !!r.docker },
      variables: egg.variables.map(v => ({ ...v, value: s.env[v.env] !== undefined ? s.env[v.env] : v.default }))
    };
  }

  /* ================= auth ================= */
  const sessions = new Map(), attempts = new Map(), glob = { n: 0, t: Date.now() }, resetTokens = new Map(), resetLimits = new Map(), loginChallenges = new Map(), twoFactorSetup = new Map();
  const dropSessions = (uid, keep) => { for (const [t, e] of sessions) if (e.uid === uid && t !== keep) sessions.delete(t); };
  const cookieOf = req => { const m = /(?:^|;\s*)drix=([a-f0-9]+)/.exec(req.headers.cookie || ''); return m && m[1]; };
  const userOf = req => {
    const t = cookieOf(req), e = t && sessions.get(t);
    if (e && e.exp >= Date.now()) { const account = users.find(u => u.id === e.uid) || null; if (account && (!account.twoFactor?.enabled || e.twoFactor)) return account; sessions.delete(t); }
    if (e) sessions.delete(t);
    const auth = String(req.headers.authorization || ''), raw = /^Bearer\s+(drix_[A-Za-z0-9_-]+)$/.exec(auth);
    const key = raw ? raw[1] : String(req.headers['x-api-key'] || '');
    if (!key.startsWith('drix_')) return null;
    const digest = sha(key);
    for (const u of users) for (const k of u.apiKeys || []) { try { const saved = Buffer.from(k.hash, 'hex'); if (saved.length === digest.length && crypto.timingSafeEqual(saved, digest)) return u; } catch {} }
    return null;
  };

  const verifyTwoFactor = (u, code, consume = true) => {
    if (u.twoFactor && u.twoFactor.enabled && validTotp(u.twoFactor.secret, code)) return true;
    const hash = sha(normRecovery(code)).toString('hex'), i = (u.twoFactor && u.twoFactor.recovery || []).indexOf(hash);
    if (i < 0) return false; if (consume) { u.twoFactor.recovery.splice(i, 1); saveUsers(); } return true;
  };

  /* ================= http ================= */
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname, q = u.searchParams;

      if (req.method === 'GET' && p === '/docs.html') {
        const account = userOf(req);
        if (!account || account.role !== 'admin') { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end('Admin access required. Sign in to Administration first.'); }
        const b = fs.readFileSync(path.join(PUBLIC_DIR, 'docs.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(b);
      }
      if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/reset-password' || p === '/administration' || p.startsWith('/administration/'))) {
        const b = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(b);
      }
      if (req.method === 'GET' && p.startsWith('/assets/')) {
        const n = p.slice(8);
        if (!ASSETS[n]) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': ASSETS[n], 'Cache-Control': n.endsWith('.js') ? 'no-cache' : 'public, max-age=86400' });
        return res.end(fs.readFileSync(path.join(PUBLIC_DIR, n)));
      }
      if (!p.startsWith('/api/')) { res.writeHead(404); return res.end('Not found'); }

      if (p === '/api/password-reset/request' && req.method === 'POST') {
        const b = await readJSONBody(req), email = String(b.email || '').trim().toLowerCase(), ip = clientIp(req), now = Date.now();
        const count = resetLimits.get('ip:' + ip) || { n: 0, t: now }; if (now - count.t > 60000) { count.n = 0; count.t = now; }
        if (count.n >= 5) return json(res, 200, { ok: true, message: 'Jika email berdaftar, pautan reset akan dihantar.' }); count.n++; resetLimits.set('ip:' + ip, count);
        const userCount = resetLimits.get('email:' + email) || { n: 0, t: now }; if (now - userCount.t > 900000) { userCount.n = 0; userCount.t = now; }
        if (EMAIL_RE.test(email) && userCount.n < 3) {
          userCount.n++; resetLimits.set('email:' + email, userCount); const account = users.find(x => x.email === email), smtp = cfg.smtp || {};
          if (account && smtp.host && smtp.from && smtp.publicUrl) {
            for (const [k, v] of resetTokens) if (v.exp < now) resetTokens.delete(k);
            const token = crypto.randomBytes(32).toString('hex'), tokenHash = sha(token).toString('hex'); resetTokens.set(tokenHash, { uid: account.id, exp: now + 20 * 60000 });
            const link = smtp.publicUrl.replace(/\/$/, '') + '/reset-password?token=' + token;
            sendSmtpMail(smtp, account.email, 'Reset kata laluan Drix Panel', 'Kami menerima permintaan reset kata laluan untuk akaun anda. Pautan ini sah selama 20 minit dan boleh digunakan sekali sahaja:\n\n' + link + '\n\nJika anda tidak meminta reset, abaikan email ini.').catch(e => { resetTokens.delete(tokenHash); console.error('SMTP reset gagal:', e.message); });
          }
        }
        return json(res, 200, { ok: true, message: 'Jika email berdaftar, pautan reset akan dihantar.' });
      }
      if (p === '/api/password-reset/confirm' && req.method === 'POST') {
        const b = await readJSONBody(req), token = String(b.token || ''), password = String(b.password || ''), digest = sha(token).toString('hex'), entry = resetTokens.get(digest);
        if (!entry || entry.exp < Date.now()) { resetTokens.delete(digest); throw new HttpError(400, 'Pautan reset tidak sah atau sudah tamat tempoh'); }
        if (password.length < 8 || password.length > 1024) throw new HttpError(400, 'Password mesti 8 hingga 1024 aksara');
        const account = users.find(x => x.id === entry.uid); if (!account) throw new HttpError(400, 'Pautan reset tidak sah');
        Object.assign(account, hashPw(password)); saveUsers(); dropSessions(account.id);
        for (const [k, v] of resetTokens) if (v.uid === account.id) resetTokens.delete(k);
        act('_panel', 'auth:password-reset', 'Password reset: ' + account.email, req);
        return json(res, 200, { ok: true });
      }
      if (p === '/api/login' && req.method === 'POST') {
        const ip = clientIp(req);
        const a = attempts.get(ip) || { n: 0, t: Date.now() };
        if (Date.now() - a.t > 60000) { a.n = 0; a.t = Date.now(); }
        if (Date.now() - glob.t > 60000) { glob.n = 0; glob.t = Date.now(); }
        if (a.n >= 10 || glob.n >= 40) throw new HttpError(429, 'Terlalu banyak cubaan, cuba lagi sebentar');
        const body = await readJSONBody(req);
        a.n++; glob.n++; attempts.set(ip, a);
        if (attempts.size > 500) attempts.clear();
        const email = String(body.email || '').trim().toLowerCase();
        const u = users.find(x => x.email === email);
        const good = u ? checkPw(u, body.password || '') : (checkPw(DUMMY, body.password || ''), false);
        if (!u || !good) {
          act('_panel', 'auth:fail', `Login gagal: ${email.slice(0, 60) || '(kosong)'}`, req);
          throw new HttpError(401, 'Email atau password salah');
        }
        if (u.twoFactor && u.twoFactor.enabled) { const challenge = crypto.randomBytes(24).toString('hex'); loginChallenges.set(challenge, { uid: u.id, exp: Date.now() + 5 * 60000, attempts: 0 }); return json(res, 200, { ok: true, requires2fa: true, challenge }); }
        const tok = crypto.randomBytes(24).toString('hex');
        sessions.set(tok, { uid: u.id, exp: Date.now() + 7 * 864e5, twoFactor: !!(u.twoFactor && u.twoFactor.enabled) });
        req.user = u;
        act('_panel', 'auth:login', `Login berjaya: ${u.email}`, req);
        res.setHeader('Set-Cookie', `drix=${tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 86400}${/https/i.test(String(req.headers['x-forwarded-proto'] || '')) ? '; Secure' : ''}`);
        return json(res, 200, { ok: true, user: pubUser(u) });
      }
      if (p === '/api/login/2fa' && req.method === 'POST') {
        const b = await readJSONBody(req), challenge = String(b.challenge || ''), entry = loginChallenges.get(challenge), account = entry && users.find(x => x.id === entry.uid);
        if (!entry || entry.exp < Date.now() || !account) { loginChallenges.delete(challenge); throw new HttpError(401, 'Sesi log masuk tamat. Cuba semula.'); }
        if (!verifyTwoFactor(account, b.code, true)) { entry.attempts++; if (entry.attempts >= 5) loginChallenges.delete(challenge); throw new HttpError(401, 'Kod 2FA atau kod pemulihan tidak sah'); }
        loginChallenges.delete(challenge); const tok = crypto.randomBytes(24).toString('hex'); sessions.set(tok, { uid: account.id, exp: Date.now() + 7 * 864e5, twoFactor: true });
        req.user = account; act('_panel', 'auth:login', 'Login 2FA berjaya: ' + account.email, req);
        res.setHeader('Set-Cookie', 'drix=' + tok + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + (7 * 86400) + (/https/i.test(String(req.headers['x-forwarded-proto'] || '')) ? '; Secure' : ''));
        return json(res, 200, { ok: true, user: pubUser(account) });
      }
      if (p === '/api/logout') {
        sessions.delete(cookieOf(req));
        res.setHeader('Set-Cookie', 'drix=; HttpOnly; Path=/; Max-Age=0');
        return json(res, 200, { ok: true });
      }
      req.user = userOf(req);
      if (!req.user) throw new HttpError(401, 'unauthorized');

      if (p === '/api/me' && req.method === 'GET') return json(res, 200, { ok: true, user: pubUser(req.user) });
      if (p === '/api/me' && req.method === 'DELETE') {
        const u = req.user, b = await readJSONBody(req);
        if (!checkPw(u, b.password || '')) throw new HttpError(401, 'Password semasa salah');
        if (u.role === 'admin' && users.filter(x => x.role === 'admin').length <= 1) throw new HttpError(409, 'Create another administrator before deleting this account');
        const owned = db.filter(x => x.owner === u.id);
        for (const sv of owned) {
          const r = rt(sv.id); clearTimeout(r.stopTimer); r.restart = false; resume(r);
          if (r.proc) {
            if (r.docker) spawnSync('docker', ['rm', '-f', cname(sv)], { timeout: 15000, stdio: 'ignore' });
            killTree(r.proc, 'SIGKILL');
          }
          for (const c of r.clients) { try { c.end(); } catch {} }
          r.clients.clear();
          clearTimeout(actTimers.get(sv.id)); actTimers.delete(sv.id); acts.delete(sv.id);
          fs.rmSync(dirOf(sv.id), { recursive: true, force: true });
          fs.rmSync(bdir(sv.id), { recursive: true, force: true });
          fs.rmSync(actFile(sv.id), { force: true });
          rts.delete(sv.id);
        }
        db = db.filter(x => x.owner !== u.id); save();
        users = users.filter(x => x.id !== u.id); saveUsers(); dropSessions(u.id); twoFactorSetup.delete(u.id);
        res.setHeader('Set-Cookie', 'drix=; HttpOnly; Path=/; Max-Age=0');
        return json(res, 200, { ok: true, deletedServers: owned.length });
      }
      if (p === '/api/me/2fa' && req.method === 'GET') { const t = req.user.twoFactor; return json(res, 200, { enabled: !!(t && t.enabled), recoveryLeft: t && t.enabled ? (t.recovery || []).length : 0 }); }
      if (p === '/api/me/2fa/setup' && req.method === 'POST') {
        const u = req.user, b = await readJSONBody(req); if (u.twoFactor && u.twoFactor.enabled) throw new HttpError(409, '2FA sudah diaktifkan');
        if (!checkPw(u, b.password || '')) throw new HttpError(401, 'Password semasa salah');
        const secret = base32Encode(crypto.randomBytes(20)); twoFactorSetup.set(u.id, { secret, exp: Date.now() + 10 * 60000 });
        const uri = 'otpauth://totp/' + encodeURIComponent('Drix Panel:' + u.email) + '?secret=' + secret + '&issuer=' + encodeURIComponent('Drix Panel') + '&algorithm=SHA1&digits=6&period=30';
        return json(res, 200, { secret, uri, expiresIn: 600 });
      }
      if (p === '/api/me/2fa/enable' && req.method === 'POST') {
        const u = req.user, pending = twoFactorSetup.get(u.id), b = await readJSONBody(req);
        if (!pending || pending.exp < Date.now()) { twoFactorSetup.delete(u.id); throw new HttpError(400, 'Setup tamat tempoh. Mulakan semula.'); }
        if (!validTotp(pending.secret, b.code)) throw new HttpError(400, 'Kod authenticator tidak sah');
        const recovery = Array.from({ length: 8 }, () => { const c = crypto.randomBytes(5).toString('hex').toUpperCase(); return c.slice(0, 5) + '-' + c.slice(5); });
        u.twoFactor = { enabled: true, secret: pending.secret, recovery: recovery.map(c => sha(normRecovery(c)).toString('hex')), enabledAt: Date.now() }; twoFactorSetup.delete(u.id); saveUsers();
        const current = cookieOf(req); if (current && sessions.has(current)) sessions.get(current).twoFactor = true; dropSessions(u.id, current);
        act('_panel', 'auth:2fa-enable', '2FA diaktifkan untuk ' + u.email, req); return json(res, 200, { ok: true, recovery });
      }
      if (p === '/api/me/2fa/disable' && req.method === 'POST') {
        const u = req.user, b = await readJSONBody(req); if (!u.twoFactor || !u.twoFactor.enabled) throw new HttpError(400, '2FA belum diaktifkan');
        if (!checkPw(u, b.password || '')) throw new HttpError(401, 'Password salah');
        if (!verifyTwoFactor(u, b.code, true)) throw new HttpError(401, 'Kod 2FA atau kod pemulihan tidak sah');
        delete u.twoFactor; saveUsers(); twoFactorSetup.delete(u.id); act('_panel', 'auth:2fa-disable', '2FA dimatikan untuk ' + u.email, req); return json(res, 200, { ok: true });
      }
      if (p === '/api/me' && req.method === 'PATCH') {
        const b = await readJSONBody(req), u = req.user, changed = [];
        if (b.name !== undefined) { const name = String(b.name || '').trim().slice(0, 80); if (name !== (u.name || '')) { u.name = name; changed.push('name'); } }
        if (b.email !== undefined) {
          const email = String(b.email || '').trim().toLowerCase();
          if (!EMAIL_RE.test(email) || email.length > 120) throw new HttpError(400, 'Email tidak sah');
          if (email !== u.email && !checkPw(u, b.currentPassword || '')) throw new HttpError(401, 'Password semasa diperlukan untuk menukar email');
          if (users.some(x => x.email === email && x.id !== u.id)) throw new HttpError(409, 'Email sudah digunakan');
          if (email !== u.email) { u.email = email; changed.push('email'); }
        }
        if (b.avatar !== undefined) {
          const avatar = String(b.avatar || '');
          if (avatar && (avatar.length > 700000 || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(avatar))) throw new HttpError(400, 'Gambar mesti PNG, JPG atau WebP dan kurang 500 KB');
          if (avatar !== (u.avatar || '')) { u.avatar = avatar; changed.push('avatar'); }
        }
        if (b.password) {
          if (!checkPw(u, b.currentPassword || '')) throw new HttpError(401, 'Password semasa salah');
          if (String(b.password).length < 8) throw new HttpError(400, 'Password minimum 8 aksara');
          Object.assign(u, hashPw(b.password)); changed.push('password'); dropSessions(u.id, cookieOf(req));
        }
        saveUsers(); if (changed.length) act('_panel', 'user:profile', 'Profil ' + u.email + ' dikemas kini: ' + changed.join(', '), req);
        return json(res, 200, { ok: true, user: pubUser(u) });
      }
      if (p === '/api/me/keys' && req.method === 'GET') return json(res, 200, (req.user.apiKeys || []).map(k => ({ id: k.id, label: k.label, created: k.created, last4: k.last4 })));
      if (p === '/api/me/keys' && req.method === 'POST') {
        const b = await readJSONBody(req), u = req.user; u.apiKeys = u.apiKeys || [];
        if (u.apiKeys.length >= 20) throw new HttpError(400, 'Had maksimum 20 API key');
        const token = 'drix_' + crypto.randomBytes(32).toString('base64url'), id = rid();
        u.apiKeys.push({ id, hash: sha(token).toString('hex'), last4: token.slice(-4), label: String(b.label || 'API key').trim().slice(0, 60) || 'API key', created: Date.now() });
        saveUsers(); act('_panel', 'user:key-create', 'API key dicipta untuk ' + u.email, req);
        return json(res, 200, { id, token });
      }
      const keyMatch = p.match(/^\/api\/me\/keys\/([a-f0-9]+)$/);
      if (keyMatch && req.method === 'DELETE') {
        const u = req.user; u.apiKeys = u.apiKeys || []; const i = u.apiKeys.findIndex(k => k.id === keyMatch[1]);
        if (i < 0) throw new HttpError(404, 'API key tidak ditemui');
        u.apiKeys.splice(i, 1); saveUsers(); act('_panel', 'user:key-delete', 'API key dipadam untuk ' + u.email, req); return json(res, 200, { ok: true });
      }
      if (p === '/api/admin/language') {
        needAdmin(req);
        if (req.method === 'GET') return json(res, 200, { language: cfg.language || 'en' });
        if (req.method === 'POST') {
          const b = await readJSONBody(req), language = String(b.language || '');
          if (!/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(language)) throw new HttpError(400, 'Kod bahasa tidak sah');
          cfg.language = language; writeJSON(CONFIG_FILE, cfg);
          return json(res, 200, { ok: true, language });
        }
      }
      if (p === '/api/admin/smtp' && req.method === 'GET') { needAdmin(req); const m = cfg.smtp || {}; return json(res, 200, { host: m.host || '', port: m.port || 587, mode: m.mode || 'starttls', username: m.username || '', passwordSet: !!m.password, from: m.from || '', fromName: m.fromName || '', publicUrl: m.publicUrl || '' }); }
      if (p === '/api/admin/smtp' && req.method === 'POST') {
        needAdmin(req); const b = await readJSONBody(req), host = String(b.host || '').trim(), from = String(b.from || '').trim().toLowerCase(), publicUrl = String(b.publicUrl || '').trim().replace(/\/$/, ''), mode = ['ssl', 'starttls', 'none'].includes(b.mode) ? b.mode : 'starttls', port = Number(b.port);
        if (host.length > 255 || /[\s\r\n]/.test(host)) throw new HttpError(400, 'Host SMTP tidak sah');
        if (from && (!EMAIL_RE.test(from) || from.length > 120)) throw new HttpError(400, 'Email pengirim tidak sah');
        if (publicUrl) { try { const url = new URL(publicUrl); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) throw new Error(); } catch { throw new HttpError(400, 'URL panel mesti bermula dengan http:// atau https://'); } }
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'Port SMTP mesti antara 1 hingga 65535');
        const old = cfg.smtp || {}, password = b.clearPassword ? '' : (b.password ? String(b.password) : (old.password || ''));
        cfg.smtp = { host, port, mode, username: String(b.username || '').slice(0, 200), password, from, fromName: String(b.fromName || '').replace(/[\r\n]/g, '').slice(0, 80), publicUrl }; writeJSON(CONFIG_FILE, cfg);
        return json(res, 200, { ok: true, passwordSet: !!password });
      }
      if (p === '/api/admin/smtp/test' && req.method === 'POST') { needAdmin(req); const body = await readJSONBody(req), to = String(body.to || '').trim().toLowerCase(); if (!EMAIL_RE.test(to)) throw new HttpError(400, 'Email penerima ujian tidak sah'); try { await sendSmtpMail(cfg.smtp || {}, to, 'Ujian SMTP Drix Panel', 'Konfigurasi SMTP anda berjaya menghantar email ujian.'); return json(res, 200, { ok: true }); } catch (e) { throw new HttpError(400, 'Ujian SMTP gagal: ' + e.message); } }
      if (p === '/api/system') {
        return json(res, 200, { cpus: Math.max(1, os.cpus().length), load: os.loadavg()[0], total: os.totalmem(), free: os.freemem(), uptime: os.uptime(), host: os.hostname(), platform: process.platform, arch: process.arch });
      }
      if (p === '/api/admin/eggs/import' && req.method === 'POST') {
        needAdmin(req);
        const body = await readJSONBody(req, 2e6);
        try {
          const egg = Eggs.importEgg(body.egg);
          act('_panel', 'egg:import', `Imported egg: ${egg.name} (${egg.id})`, req);
          return json(res, 201, egg);
        } catch (e) { throw new HttpError(400, 'Egg import failed: ' + e.message); }
      }
      if (p === '/api/eggs') return json(res, 200, Eggs.list());
      if (p === '/api/netinfo') return json(res, 200, { lan: lanIps(), publicIp: await publicIp(), host: os.hostname(), tunnel: req.user.role === 'admin' ? tunnelInfo : null });
      if (p === '/api/freeport') return json(res, 200, { port: await pickPort(Number(q.get('from')) || 3000) });
      if (p === '/api/activity') {
        const all = [];
        for (const s of db) if (canAccess(req.user, s)) for (const e of actList(s.id)) all.push({ ...e, server: s.name, sid: s.id });
        if (req.user.role === 'admin') for (const e of actList('_panel')) all.push({ ...e, server: 'Panel', sid: null });
        all.sort((a, b) => b.t - a.t);
        return json(res, 200, all.slice(0, 200));
      }

      /* ---- admin: overview & accounts ---- */
      if (p === '/api/admin/overview') {
        needAdmin(req);
        return json(res, 200, {
          servers: db.length, running: db.filter(x => rt(x.id).status === 'running').length, users: users.length, admins: users.filter(u => u.role === 'admin').length,
          system: { cpus: Math.max(1, os.cpus().length), load: os.loadavg()[0], total: os.totalmem(), free: os.freemem(), host: os.hostname(), platform: process.platform, arch: process.arch },
          lan: lanIps(), publicIp: await publicIp(), tunnel: tunnelInfo, docker: { available: dockerState.available, version: dockerState.version, error: dockerState.error }
        });
      }
      if (p === '/api/docker') { needAdmin(req); const st = dockerCheck(q.get('refresh') === '1'); return json(res, 200, { available: st.available, version: st.version, error: st.error, uid: typeof process.getuid === 'function' ? process.getuid() : null }); }
      if (p === '/api/admin/users' && req.method === 'GET') {
        needAdmin(req);
        return json(res, 200, users.map(u => ({ ...pubUser(u), created: u.created, servers: db.filter(x => x.owner === u.id).length })));
      }
      if (p === '/api/admin/users' && req.method === 'POST') {
        needAdmin(req);
        const b = await readJSONBody(req);
        const email = String(b.email || '').trim().toLowerCase();
        if (!EMAIL_RE.test(email) || email.length > 120) throw new HttpError(400, 'Email tidak sah');
        if (users.some(u => u.email === email)) throw new HttpError(409, 'Email sudah digunakan');
        if (String(b.password || '').length < 8) throw new HttpError(400, 'Password minimum 8 aksara');
        const role = b.role === 'admin' ? 'admin' : 'user';
        const u = { id: rid(), email, role, created: Date.now(), ...hashPw(b.password) };
        users.push(u); saveUsers();
        act('_panel', 'user:create', `Akaun ${email} (${role}) dicipta`, req);
        return json(res, 200, { ...pubUser(u), created: u.created, servers: 0 });
      }
      const um = p.match(/^\/api\/admin\/users\/([a-f0-9]+)$/);
      if (um) {
        needAdmin(req);
        const u = users.find(x => x.id === um[1]);
        if (!u) throw new HttpError(404, 'Akaun tidak ditemui');
        if (req.method === 'PATCH') {
          const b = await readJSONBody(req), changed = [];
          if (b.email !== undefined) {
            const email = String(b.email).trim().toLowerCase();
            if (!EMAIL_RE.test(email) || email.length > 120) throw new HttpError(400, 'Email tidak sah');
            if (users.some(x => x.email === email && x.id !== u.id)) throw new HttpError(409, 'Email sudah digunakan');
            if (email !== u.email) { u.email = email; changed.push('email'); }
          }
          if (b.role !== undefined && b.role !== u.role) {
            const role = b.role === 'admin' ? 'admin' : 'user';
            if (u.role === 'admin' && role !== 'admin' && users.filter(x => x.role === 'admin').length < 2) throw new HttpError(400, 'Mesti ada sekurang-kurangnya satu admin');
            u.role = role; changed.push('role');
          }
          if (b.password) {
            if (String(b.password).length < 8) throw new HttpError(400, 'Password minimum 8 aksara');
            Object.assign(u, hashPw(b.password)); changed.push('password');
            dropSessions(u.id, u.id === req.user.id ? cookieOf(req) : null);
          }
          saveUsers();
          if (changed.length) act('_panel', 'user:update', `Akaun ${u.email} dikemas kini: ${changed.join(', ')}`, req);
          return json(res, 200, { ...pubUser(u), created: u.created, servers: db.filter(x => x.owner === u.id).length });
        }
        if (req.method === 'DELETE') {
          if (u.id === req.user.id) throw new HttpError(400, 'Tidak boleh memadam akaun sendiri');
          if (db.some(x => x.owner === u.id)) throw new HttpError(409, 'Akaun ini masih memiliki server. Tukar pemilik atau padam server dahulu');
          users = users.filter(x => x !== u); saveUsers(); dropSessions(u.id);
          act('_panel', 'user:delete', `Akaun ${u.email} dipadam`, req);
          return json(res, 200, { ok: true });
        }
      }

      if (p === '/api/servers' && req.method === 'GET') return json(res, 200, db.filter(x => canAccess(req.user, x)).map(view));
      if (p === '/api/servers' && req.method === 'POST') {
        needAdmin(req);
        const b = await readJSONBody(req);
        const name = String(b.name || '').trim().slice(0, 60);
        if (!name) throw new HttpError(400, 'Nama diperlukan');
        const egg = Eggs.get(b.egg || 'nodejs');
        const owner = b.owner ? users.find(u => u.id === b.owner) : req.user;
        if (!owner) throw new HttpError(400, 'Akaun pengguna tidak ditemui');
        const ip = String(b.ip || '').trim() || '0.0.0.0';
        if (!allowedIps().includes(ip)) throw new HttpError(400, 'IP tidak tersedia pada mesin ini');
        const port = b.port ? Number(b.port) : await pickPort(egg.defaultPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'Port tidak sah');
        const clash = portConflict(ip, port);
        if (clash) throw new HttpError(409, `${ip}:${port} sudah digunakan oleh "${clash.name}"`);
        const s = {
          id: rid(), name, description: String(b.description || '').slice(0, 200), egg: egg.id, owner: owner.id,
          cmd: b.cmd ? String(b.cmd) : Eggs.startupFor(egg), stopCmd: egg.stop || '', env: {}, schedules: [],
          limits: cleanLimits(b), portLimit: b.portLimit === undefined || b.portLimit === '' ? 3 : num(b.portLimit, 0, 1000),
          backupLimit: b.backupLimit === undefined || b.backupLimit === '' ? 5 : num(b.backupLimit, 0, 100),
          allocs: [{ id: rid(), ip, port, notes: '', primary: true }],
          docker: { enabled: !!(b.docker && b.docker.enabled), image: '' }
        };
        if (b.docker && b.docker.image) { if (!IMAGE_RE.test(String(b.docker.image))) throw new HttpError(400, 'Nama image Docker tidak sah'); s.docker.image = String(b.docker.image); }
        setEnv(s, b.env);
        if (egg.variables.some(v => v.env === 'MEMORY') && s.limits.ram && !(b.env && b.env.MEMORY)) s.env.MEMORY = String(Math.max(128, Math.floor(s.limits.ram * 0.8)));
        fs.mkdirSync(dirOf(s.id), { recursive: true });
        for (const [fn, content] of Object.entries(egg.files || {})) {
          const f = safe(s.id, fn);
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.writeFileSync(f, String(content));
        }
        db.push(s); save();
        act(s.id, 'server:create', `Server dicipta untuk ${owner.email} (egg ${egg.name}, ${ip}:${port})`, req);
        act('_panel', 'server:create', `Server "${name}" dicipta untuk ${owner.email}`, req);
        if (egg.installer) installServer(s).catch(() => {});
        sampleDisk();
        return json(res, 200, view(s));
      }

      const m = p.match(/^\/api\/servers\/([a-f0-9]+)\/?([a-z]*)$/);
      if (!m) throw new HttpError(404, 'Not found');
      const s = find(m[1]), r = rt(s.id), a = m[2];
      if (!canAccess(req.user, s)) throw new HttpError(404, 'Server not found');


      if (a === 'addons') {
        if (s.egg !== 'bedrock') throw new HttpError(400, 'Addons tersedia hanya untuk egg Minecraft Bedrock');
        const apiKey = String(process.env.CURSEFORGE_API_KEY || '').trim();
        if (!apiKey) throw new HttpError(503, 'Set CURSEFORGE_API_KEY before using CurseForge Addons');
        if (req.method === 'GET') {
          const term = String(q.get('search') || '').trim().slice(0, 100);
          const index = Math.max(0, Math.min(9900, Number(q.get('index')) || 0));
          const url = new URL('https://api.curseforge.com/v1/mods/search');
          url.searchParams.set('gameId', '78022'); url.searchParams.set('classId', '4984');
          url.searchParams.set('pageSize', '20'); url.searchParams.set('index', String(index));
          if (term) url.searchParams.set('searchFilter', term);
          try {
            const data = await U.getJSON(url.toString(), { headers: { 'x-api-key': apiKey, Accept: 'application/json' } });
            return json(res, 200, { data: (data.data || []).map(x => ({ id: x.id, name: x.name, summary: x.summary, author: (x.authors || []).map(a => a.name).join(', '), url: x.links && x.links.websiteUrl, logo: x.logo && x.logo.url, downloads: x.downloadCount })), total: data.pagination && data.pagination.totalCount || 0 });
          } catch (e) { throw new HttpError(502, 'CurseForge search failed: ' + e.message); }
        }
        if (req.method === 'POST') {
          if (r.proc || r.status !== 'offline') throw new HttpError(409, 'Stop the server before installing an addon');
          const b = await readJSONBody(req), modId = Number(b.modId);
          if (!Number.isSafeInteger(modId) || modId < 1) throw new HttpError(400, 'Invalid CurseForge addon');
          const headers = { 'x-api-key': apiKey, Accept: 'application/json' };
          let file;
          try {
            const files = (await U.getJSON(`https://api.curseforge.com/v1/mods/${modId}/files?pageSize=50&index=0`, { headers })).data || [];
            file = files.filter(x => /\.(mcaddon|mcpack)$/i.test(String(x.fileName || ''))).sort((a, b) => String(b.fileDate || '').localeCompare(String(a.fileDate || '')))[0];
          }
          catch (e) { throw new HttpError(502, 'Could not load CurseForge file: ' + e.message); }
          const fileName = String(file && file.fileName || '');
          if (!file) throw new HttpError(404, 'No .mcaddon or .mcpack file is available for this CurseForge project');
          if (!/\.(mcaddon|mcpack)$/i.test(fileName)) throw new HttpError(400, 'CurseForge file is not a .mcaddon or .mcpack Bedrock package');
          let downloadUrl = file.downloadUrl;
          if (!downloadUrl) {
            try { downloadUrl = (await U.getJSON(`https://api.curseforge.com/v1/mods/${modId}/files/${file.id}/download-url`, { headers })).data; }
            catch (e) { throw new HttpError(502, 'CurseForge did not provide a download URL: ' + e.message); }
          }
          if (typeof downloadUrl !== 'string' || !/^https:\/\//i.test(downloadUrl)) throw new HttpError(400, 'CurseForge download URL is unavailable');
          const temp = path.join(os.tmpdir(), 'drix-addon-' + rid()), staging = temp + '-unpack';
          fs.mkdirSync(temp, { recursive: true });
          try {
            const archive = path.join(temp, 'addon.zip');
            await U.download(downloadUrl, archive, null, { headers: { 'x-api-key': apiKey }, timeout: 60000 });
            if (fs.statSync(archive).size > 200 * 1024 * 1024) throw new Error('Addon archive exceeds 200 MB');
            await U.unzipFile(archive, staging, { maxBytes: 500 * 1024 * 1024 });
            const expandNested = async dir => {
              let entries; try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
              for (const e of entries) {
                const item = path.join(dir, e.name);
                if (e.isDirectory() && !e.isSymbolicLink()) await expandNested(item);
                else if (e.isFile() && /\.mcpack$/i.test(e.name)) {
                  const nested = item + '-unpacked';
                  await U.unzipFile(item, nested, { maxBytes: 500 * 1024 * 1024 });
                  await expandNested(nested);
                }
              }
            };
            await expandNested(staging);
            const packs = [];
            const scan = async dir => {
              let entries; try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
              if (entries.some(e => e.isFile() && e.name.toLowerCase() === 'manifest.json')) { packs.push(dir); return; }
              for (const e of entries) if (e.isDirectory() && !e.isSymbolicLink()) await scan(path.join(dir, e.name));
            };
            await scan(staging);
            if (!packs.length) throw new Error('No Bedrock pack manifest was found in the download');
            const worldName = String(s.env.LEVEL_NAME || 'Bedrock level'), worldDir = safe(s.id, 'worlds/' + worldName), installed = [];
            for (const [i, packDir] of packs.entries()) {
              const manifest = JSON.parse(fs.readFileSync(path.join(packDir, 'manifest.json'), 'utf8'));
              if (!manifest.header || !manifest.header.uuid || !Array.isArray(manifest.header.version)) continue;
              const types = (manifest.modules || []).map(x => String(x.type || '').toLowerCase());
              const kind = types.some(x => x === 'resources' || x === 'resources_pack') ? 'resource' : 'behavior';
              const folder = kind === 'resource' ? 'resource_packs' : 'behavior_packs';
              const baseName = String(manifest.header.name || path.basename(packDir)).replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 80) || `addon-${i + 1}`;
              const dest = safe(s.id, `${folder}/${baseName}-${String(manifest.header.uuid).slice(0, 8)}`);
              fs.rmSync(dest, { recursive: true, force: true }); fs.cpSync(packDir, dest, { recursive: true });
              fs.mkdirSync(worldDir, { recursive: true });
              const listFile = path.join(worldDir, kind === 'resource' ? 'world_resource_packs.json' : 'world_behavior_packs.json');
              let list = []; try { list = JSON.parse(fs.readFileSync(listFile, 'utf8')); if (!Array.isArray(list)) list = []; } catch {}
              const entry = { pack_id: manifest.header.uuid, version: manifest.header.version };
              if (!list.some(x => x.pack_id === entry.pack_id)) list.push(entry);
              fs.writeFileSync(listFile, JSON.stringify(list, null, 2) + '\n');
              installed.push({ name: manifest.header.name || baseName, kind });
            }
            if (!installed.length) throw new Error('No valid Bedrock pack manifests found');
            act(s.id, 'server:addon.install', `CurseForge addon installed: ${fileName}`, req);
            return json(res, 200, { ok: true, installed });
          } catch (e) { throw new HttpError(400, 'Addon install failed: ' + e.message); }
          finally { fs.rmSync(temp, { recursive: true, force: true }); fs.rmSync(staging, { recursive: true, force: true }); }
        }
      }

      if (a === 'plugins') {
        if (!['paper', 'velocity'].includes(s.egg)) throw new HttpError(400, 'Modrinth plugins are available only for Paper and Velocity');
        const loader = s.egg, headers = { Accept: 'application/json', 'User-Agent': 'DrixPanel/0.1.0 (plugin installer)' };
        if (req.method === 'GET') {
          if (q.has('project')) {
            const project = String(q.get('project') || ''), chosenLoader = String(q.get('loader') || loader), gameVersion = String(q.get('gameVersion') || '');
            const allowed = s.egg === 'paper' ? ['paper', 'spigot', 'bukkit'] : ['velocity'];
            if (!/^[A-Za-z0-9_-]{2,64}$/.test(project) || !allowed.includes(chosenLoader)) throw new HttpError(400, 'Invalid plugin compatibility selection');
            if (gameVersion && !/^\d+(?:\.\d+){1,3}$/.test(gameVersion)) throw new HttpError(400, 'Invalid Minecraft version');
            const versionsUrl = new URL(`https://api.modrinth.com/v2/project/${encodeURIComponent(project)}/version`);
            versionsUrl.searchParams.set('loaders', JSON.stringify([chosenLoader]));
            if (gameVersion) versionsUrl.searchParams.set('game_versions', JSON.stringify([gameVersion]));
            try {
              const all = await U.getJSON(versionsUrl.toString(), { headers });
              const versions = (Array.isArray(all) ? all : []).filter(v => v.status === 'listed' && Array.isArray(v.loaders) && v.loaders.includes(chosenLoader) && Array.isArray(v.files) && v.files.some(f => /\.jar$/i.test(String(f.filename || ''))));
              const gameVersions = [...new Set(versions.flatMap(v => v.game_versions || []))].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
              return json(res, 200, { loader: chosenLoader, gameVersions, latest: versions[0] ? { version: versions[0].version_number, name: versions[0].name } : null, compatible: versions.length > 0 });
            } catch (e) { throw new HttpError(502, 'Could not load compatible plugin versions: ' + e.message); }
          }
          const term = String(q.get('search') || '').trim().slice(0, 100);
          const url = new URL('https://api.modrinth.com/v2/search');
          url.searchParams.set('limit', '20'); url.searchParams.set('index', 'relevance');
          url.searchParams.set('facets', JSON.stringify([[`categories:${loader}`], ['project_type:plugin']]));
          if (term) url.searchParams.set('query', term);
          try {
            let data = { hits: [] }, searchError = '';
            if (q.get('installed') !== '1') {
              try { data = await U.getJSON(url.toString(), { headers }); } catch (e) { searchError = 'Modrinth search unavailable: ' + e.message; }
            }
            const dir = safe(s.id, 'plugins'); let installed = [];
            try { installed = fs.readdirSync(dir, { withFileTypes: true }).filter(x => x.isFile() && x.name.toLowerCase().endsWith('.jar')).map(x => { const st = fs.statSync(path.join(dir, x.name)); return { filename: x.name, size: st.size, modified: st.mtimeMs }; }).sort((a, b) => a.filename.localeCompare(b.filename)); } catch {}
            const recorded = Array.isArray(s.pluginPackages) ? s.pluginPackages : [];
            const installedFor = x => {
              if (recorded.some(p => p.project === x.project_id)) return true;
              const keys = [x.slug, x.title].filter(Boolean).map(v => String(v).toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean);
              return installed.some(f => { const name = f.filename.toLowerCase().replace(/\.jar$/, '').replace(/[^a-z0-9]/g, ''); return keys.some(k => name.startsWith(k)); });
            };
            return json(res, 200, { hits: (data.hits || []).map(x => ({ id: x.project_id, slug: x.slug, title: x.title, description: x.description, author: x.author, downloads: x.downloads, icon: x.icon_url, installed: installedFor(x), url: `https://modrinth.com/plugin/${x.slug}` })), installed, searchError });
          } catch (e) { throw new HttpError(502, 'Modrinth search failed: ' + e.message); }
        }
        if (req.method === 'POST') {
          if (r.proc || r.status !== 'offline') throw new HttpError(409, 'Stop the server before installing a plugin');
          const b = await readJSONBody(req), project = String(b.project || '').trim();
          const chosenLoader = String(b.loader || loader), gameVersion = String(b.gameVersion || '');
          const allowed = s.egg === 'paper' ? ['paper', 'spigot', 'bukkit'] : ['velocity'];
          if (!allowed.includes(chosenLoader)) throw new HttpError(400, 'Loader is not supported by this server');
          if (gameVersion && !/^\d+(?:\.\d+){1,3}$/.test(gameVersion)) throw new HttpError(400, 'Invalid Minecraft version');
          if (Array.isArray(s.pluginPackages) && s.pluginPackages.some(x => x.project === project)) throw new HttpError(409, 'This Modrinth plugin is already installed');
          if (!/^[A-Za-z0-9_-]{2,64}$/.test(project)) throw new HttpError(400, 'Invalid Modrinth project');
          const mcVersion = gameVersion;
          const url = new URL(`https://api.modrinth.com/v2/project/${encodeURIComponent(project)}/version`);
          url.searchParams.set('loaders', JSON.stringify([chosenLoader]));
          if (mcVersion && mcVersion !== 'latest' && /^\d+(?:\.\d+){1,3}$/.test(mcVersion)) url.searchParams.set('game_versions', JSON.stringify([mcVersion]));
          let versions;
          try { versions = await U.getJSON(url.toString(), { headers }); } catch (e) { throw new HttpError(502, 'Could not load compatible Modrinth versions: ' + e.message); }
          const version = Array.isArray(versions) && versions.find(v => v.status === 'listed' && Array.isArray(v.loaders) && v.loaders.includes(chosenLoader) && Array.isArray(v.files) && v.files.some(f => /\.jar$/i.test(String(f.filename || ''))));
          if (!version) throw new HttpError(404, `No compatible ${chosenLoader} plugin version with a .jar file was found`);
          const file = version.files.find(f => f.primary && /\.jar$/i.test(String(f.filename || ''))) || version.files.find(f => /\.jar$/i.test(String(f.filename || '')));
          let downloadUrl; try { downloadUrl = new URL(file.url); } catch { throw new HttpError(400, 'Modrinth download URL is invalid'); }
          if (downloadUrl.protocol !== 'https:' || !['cdn.modrinth.com', 'cdn-raw.modrinth.com'].includes(downloadUrl.hostname)) throw new HttpError(400, 'Modrinth download host is not allowed');
          const filename = path.basename(String(file.filename || '')).replace(/[^A-Za-z0-9._+-]/g, '_');
          if (!filename || !filename.toLowerCase().endsWith('.jar')) throw new HttpError(400, 'Modrinth file is not a .jar');
          const dir = safe(s.id, 'plugins'), dest = safe(s.id, 'plugins/' + filename, false);
          fs.mkdirSync(dir, { recursive: true });
          if (fs.existsSync(dest)) throw new HttpError(409, 'A plugin with this filename is already installed');
          const temp = path.join(os.tmpdir(), 'drix-plugin-' + rid() + '.jar');
          try {
            await U.download(downloadUrl.toString(), temp, null, { headers, timeout: 60000 });
            const size = fs.statSync(temp).size;
            if (!size || size > 100 * 1024 * 1024) throw new Error('Plugin file is empty or exceeds 100 MB');
            await diskGuard(s, size);
            fs.renameSync(temp, dest);
            if (!Array.isArray(s.pluginPackages)) s.pluginPackages = [];
            s.pluginPackages.push({ project, slug: String(b.slug || '').slice(0, 100), title: String(b.title || '').slice(0, 120), loader: chosenLoader, gameVersion: gameVersion || '', filename, version: version.version_number, installedAt: Date.now() });
            save(); sampleDisk();
            act(s.id, 'server:plugin.install', `Modrinth plugin installed: ${filename}`, req);
            return json(res, 200, { ok: true, filename, version: version.version_number });
          } catch (e) { throw new HttpError(400, 'Plugin install failed: ' + e.message); }
          finally { fs.rmSync(temp, { force: true }); }
        }
        if (req.method === 'DELETE') {
          if (r.proc || r.status !== 'offline') throw new HttpError(409, 'Stop the server before removing a plugin');
          const filename = String(q.get('filename') || '');
          if (path.basename(filename) !== filename || !/^[A-Za-z0-9._+-]+\.jar$/i.test(filename)) throw new HttpError(400, 'Invalid plugin filename');
          const file = safe(s.id, 'plugins/' + filename);
          if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, 'Installed plugin not found');
          fs.unlinkSync(file);
          if (Array.isArray(s.pluginPackages)) { s.pluginPackages = s.pluginPackages.filter(x => x.filename !== filename); save(); }
          sampleDisk(); act(s.id, 'server:plugin.remove', `Plugin removed: ${filename}`, req);
          return json(res, 200, { ok: true, filename });
        }
      }

      if (a === 'github') {
        if (Eggs.get(s.egg).minecraft) throw new HttpError(400, 'GitHub uploader is unavailable for Minecraft eggs');
        if (req.method === 'GET') return json(res, 200, s.github || { repo: '', branch: 'main', folder: 'github-app', autoSync: false });
        if (req.method === 'POST') {
          if (r.proc || r.status !== 'offline') throw new HttpError(409, 'Hentikan server sebelum clone atau ubah konfigurasi GitHub');
          const g = githubConfig(await readJSONBody(req)); s.github = g;
          try { const output = syncGithub(s); save(); act(s.id, 'server:github.sync', 'Repo GitHub disegerakkan ke ' + g.folder, req); return json(res, 200, { ok: true, github: g, output }); }
          catch (e) { throw new HttpError(400, 'Clone/sync GitHub gagal: ' + e.message); }
        }
      }
      if (a === '') {
        if (req.method === 'GET') return json(res, 200, view(s));
        if (req.method === 'PATCH') {
          const b = await readJSONBody(req), changed = [], adm = req.user.role === 'admin';
          if (typeof b.name === 'string' && b.name.trim()) { s.name = b.name.trim().slice(0, 60); changed.push('nama'); }
          if (typeof b.description === 'string') { s.description = b.description.slice(0, 200); changed.push('deskripsi'); }
          if (b.env && typeof b.env === 'object') setEnv(s, b.env, changed);
          if (adm) {
            if (typeof b.cmd === 'string') { s.cmd = b.cmd; changed.push('startup'); }
            if (typeof b.stopCmd === 'string') { s.stopCmd = b.stopCmd; changed.push('stop command'); }
            if (b.backupLimit !== undefined) { s.backupLimit = num(b.backupLimit, 0, 100); changed.push('had backup'); }
            if (b.portLimit !== undefined) { s.portLimit = num(b.portLimit, 0, 1000); changed.push('had port'); }
            if (b.limits && typeof b.limits === 'object') { s.limits = cleanLimits(b.limits); changed.push('had RAM/CPU/disk'); }
            if (b.docker && typeof b.docker === 'object') {
              const img = String(b.docker.image || '').trim();
              if (img && !IMAGE_RE.test(img)) throw new HttpError(400, 'Nama image Docker tidak sah');
              s.docker = { enabled: !!b.docker.enabled, image: img }; changed.push('mod docker');
            }
            if (b.owner) {
              const o = users.find(u => u.id === b.owner);
              if (!o) throw new HttpError(400, 'Akaun pengguna tidak ditemui');
              if (o.id !== s.owner) { s.owner = o.id; changed.push('pemilik'); }
            }
          } else if (b.cmd !== undefined || b.stopCmd !== undefined || b.limits !== undefined || b.owner !== undefined || b.docker !== undefined || b.backupLimit !== undefined || b.portLimit !== undefined) {
            throw new HttpError(403, 'Hanya admin boleh menukar tetapan ini');
          }
          save();
          if (changed.length) act(s.id, 'server:settings.update', 'Kemas kini: ' + changed.join(', '), req);
          return json(res, 200, view(s));
        }
        if (req.method === 'DELETE') {
          needAdmin(req);
          if (r.proc) { resume(r); if (r.docker) spawnSync('docker', ['rm', '-f', cname(s)], { timeout: 15000, stdio: 'ignore' }); else killTree(r.proc, 'SIGKILL'); }
          fs.rmSync(dirOf(s.id), { recursive: true, force: true });
          fs.rmSync(bdir(s.id), { recursive: true, force: true });
          fs.rmSync(actFile(s.id), { force: true });
          db = db.filter(x => x.id !== s.id); rts.delete(s.id); acts.delete(s.id); save();
          act('_panel', 'server:delete', `Server "${s.name}" dipadam`, req);
          return json(res, 200, { ok: true });
        }
      }

      if (a === 'power' && req.method === 'POST') {
        const { action } = await readJSONBody(req);
        if (r.status === 'installing' || r.status === 'restoring') throw new HttpError(409, 'Server sedang ' + r.status);
        doPower(s, action);
        act(s.id, 'server:power.' + action, 'Power action: ' + action, req);
        return json(res, 200, view(s));
      }
      if (a === 'egg' && req.method === 'POST') {
        const b = await readJSONBody(req);
        const egg = Eggs.EGGS[b.egg];
        if (!egg) throw new HttpError(400, 'Egg tidak sah');
        if (r.proc || r.status !== 'offline') throw new HttpError(409, 'Hentikan server dahulu');
        const old = Eggs.get(s.egg);
        s.egg = egg.id; s.cmd = Eggs.startupFor(egg); s.stopCmd = egg.stop || ''; s.env = {};
        if (s.limits && s.limits.ram && egg.variables.some(v => v.env === 'MEMORY')) s.env.MEMORY = String(Math.max(128, Math.floor(s.limits.ram * 0.8)));
        if (s.docker && s.docker.image && s.docker.image === old.image) s.docker.image = '';
        if (b.sampleFiles !== false) {
          for (const [fn, content] of Object.entries(egg.files || {})) {
            const f = safe(s.id, fn);
            if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, String(content)); }
          }
        }
        save();
        act(s.id, 'server:egg.change', `Egg ditukar: ${old.name} -> ${egg.name}`, req);
        if (b.install !== false && egg.installer) installServer(s).catch(() => {});
        return json(res, 200, view(s));
      }
      if (a === 'reinstall' && req.method === 'POST') {
        await installServer(s);
        act(s.id, 'server:reinstall', 'Reinstall dimulakan', req);
        return json(res, 200, view(s));
      }
      if (a === 'command' && req.method === 'POST') {
        const { cmd } = await readJSONBody(req);
        if (!r.proc) throw new HttpError(409, 'Server tidak berjalan');
        r.proc.stdin.write(String(cmd) + '\n');
        act(s.id, 'server:console.command', 'Command: ' + String(cmd).slice(0, 120), req);
        return json(res, 200, { ok: true });
      }
      if (a === 'logs' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify({ t: 'init', d: r.buf, s: r.status })}\n\n`);
        r.clients.add(res);
        req.on('close', () => r.clients.delete(res));
        return;
      }
      if (a === 'activity' && req.method === 'GET') return json(res, 200, actList(s.id));

      /* ---- saved database connections ---- */
      if (a === 'databases') {
        s.databases = Array.isArray(s.databases) ? s.databases : [];
        if (req.method === 'GET') {
          const id = q.get('show');
          if (id) { const d = s.databases.find(x => x.id === id); if (!d) throw new HttpError(404, 'Database connection not found'); return json(res, 200, d); }
          return json(res, 200, s.databases.map(({ password, ...d }) => d));
        }
        if (req.method === 'POST') {
          const b = await readJSONBody(req), name = String(b.name || '').trim().slice(0, 60), host = String(b.host || '').trim(), database = String(b.database || '').trim(), username = String(b.username || '').trim(), password = String(b.password || ''), port = Number(b.port || 3306);
          if (!name) throw new HttpError(400, 'Connection name is required');
          if (!host || host.length > 253 || !/^[A-Za-z0-9.:-]+$/.test(host)) throw new HttpError(400, 'Enter a valid database host');
          if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'Port must be between 1 and 65535');
          if (!/^[A-Za-z0-9_$-]{1,64}$/.test(database)) throw new HttpError(400, 'Database name may contain letters, numbers, underscore, dollar sign, and hyphen');
          if (!/^[A-Za-z0-9_$.-]{1,128}$/.test(username)) throw new HttpError(400, 'Database username is invalid');
          if (!password || password.length > 512 || /[\r\n]/.test(password)) throw new HttpError(400, 'Enter a valid database password');
          const d = { id: rid(), name, host, port, database, username, password, created: Date.now() };
          s.databases.push(d); save(); act(s.id, 'server:database.connection.create', 'Database connection saved: ' + name, req);
          const { password: hidden, ...safeDb } = d; return json(res, 201, safeDb);
        }
        if (req.method === 'DELETE') {
          const id = String(q.get('id') || ''), d = s.databases.find(x => x.id === id);
          if (!d) throw new HttpError(404, 'Database connection not found');
          s.databases = s.databases.filter(x => x !== d); save(); act(s.id, 'server:database.connection.delete', 'Database connection deleted: ' + d.name, req);
          return json(res, 200, { ok: true });
        }
      }

      /* ---- network / allocations ---- */
      if (a === 'network') {
        if (req.method === 'GET') return json(res, 200, { allocs: s.allocs, lan: lanIps(), publicIp: await publicIp(), proto: Eggs.get(s.egg).proto });
        if (req.method === 'POST') {
          const b = await readJSONBody(req);
          const ip = String(b.ip || '0.0.0.0'), port = Number(b.port);
          if (!['0.0.0.0', '127.0.0.1', ...lanIps()].includes(ip)) throw new HttpError(400, 'IP tidak tersedia pada mesin ini');
          if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'Port tidak sah');
          const clash = portConflict(ip, port);
          if (clash) throw new HttpError(409, `${ip}:${port} sudah digunakan oleh "${clash.name}"`);
          if (req.user.role !== 'admin' && s.portLimit > 0 && s.allocs.length >= s.portLimit) throw new HttpError(403, `Had port dicapai (${s.portLimit}). Hubungi admin untuk tambah.`);
          const al = { id: rid(), ip, port, notes: String(b.notes || '').slice(0, 100), primary: !s.allocs.length };
          s.allocs.push(al); save();
          act(s.id, 'server:allocation.create', `Allocation ${ip}:${port} ditambah`, req);
          return json(res, 200, al);
        }
        if (req.method === 'PATCH') {
          const b = await readJSONBody(req);
          const al = s.allocs.find(x => x.id === b.id);
          if (!al) throw new HttpError(404, 'Allocation tidak ditemui');
          if (typeof b.notes === 'string') al.notes = b.notes.slice(0, 100);
          if (b.primary === true && !al.primary) {
            for (const x of s.allocs) x.primary = false;
            al.primary = true;
            act(s.id, 'server:allocation.primary', `Allocation utama ditukar kepada ${al.ip}:${al.port}`, req);
          }
          save();
          return json(res, 200, { ok: true });
        }
        if (req.method === 'DELETE') {
          const al = s.allocs.find(x => x.id === q.get('id'));
          if (!al) throw new HttpError(404, 'Allocation tidak ditemui');
          if (s.allocs.length <= 1) throw new HttpError(400, 'Server mesti mempunyai sekurang-kurangnya satu port');
          s.allocs = s.allocs.filter(x => x !== al);
          if (al.primary) s.allocs[0].primary = true;
          save();
          act(s.id, 'server:allocation.delete', `Allocation ${al.ip}:${al.port} dipadam`, req);
          return json(res, 200, { ok: true });
        }
      }

      /* ---- backups ---- */
      if (a === 'backups') {
        if (req.method === 'GET') {
          const dl = q.get('download');
          if (dl) {
            if (!/^[a-f0-9]{12}$/.test(dl)) throw new HttpError(400, 'ID tidak sah');
            const b = listBackups(s.id).find(x => x.id === dl);
            if (!b) throw new HttpError(404, 'Backup tidak ditemui');
            const fname = (s.name.replace(/[^A-Za-z0-9._-]+/g, '_') || 'server') + '-' + new Date(b.created).toISOString().slice(0, 10) + '.zip';
            res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': b.size, 'Content-Disposition': `attachment; filename="${fname}"` });
            act(s.id, 'server:backup.download', `Backup "${b.name}" dimuat turun`, req);
            return fs.createReadStream(bfile(s.id, dl)).pipe(res);
          }
          return json(res, 200, { backups: listBackups(s.id).sort((x, y) => y.created - x.created), limit: s.backupLimit, backing: r.backing, error: r.lastError, status: r.status });
        }
        if (req.method === 'POST') {
          const b = await readJSONBody(req);
          if (b.op === 'create') {
            if (r.backing) throw new HttpError(409, 'Backup lain sedang berjalan');
            createBackup(s, { name: b.name, ignore: b.ignore }).catch(() => {});
            await U.sleep(50);
            return json(res, 202, { ok: true });
          }
          if (b.op === 'lock') {
            const list = listBackups(s.id), x = list.find(y => y.id === b.id);
            if (!x) throw new HttpError(404, 'Backup tidak ditemui');
            x.locked = !!b.locked; saveBackups(s.id, list);
            act(s.id, 'server:backup.lock', `Backup "${x.name}" ${x.locked ? 'dikunci' : 'dibuka kunci'}`, req);
            return json(res, 200, { ok: true });
          }
          if (b.op === 'restore') { await restoreBackup(s, String(b.id), b.truncate !== false); return json(res, 202, { ok: true }); }
          throw new HttpError(400, 'Operasi tidak sah');
        }
        if (req.method === 'DELETE') {
          const id = String(q.get('id') || '');
          if (!/^[a-f0-9]{12}$/.test(id)) throw new HttpError(400, 'ID tidak sah');
          const list = listBackups(s.id), x = list.find(y => y.id === id);
          if (!x) throw new HttpError(404, 'Backup tidak ditemui');
          if (x.locked) throw new HttpError(400, 'Backup dikunci, buka kunci dahulu');
          try { fs.rmSync(bfile(s.id, id), { force: true }); } catch {}
          saveBackups(s.id, list.filter(y => y.id !== id));
          act(s.id, 'server:backup.delete', `Backup "${x.name}" dipadam`, req);
          return json(res, 200, { ok: true });
        }
      }

      /* ---- schedules ---- */
      if (a === 'schedules') {
        if (req.method === 'GET') return json(res, 200, s.schedules.map(schView));
        if (req.method === 'POST') {
          if (q.get('run')) {
            const sch = s.schedules.find(x => x.id === q.get('run'));
            if (!sch) throw new HttpError(404, 'Jadual tidak ditemui');
            if (running.has(sch.id)) throw new HttpError(409, 'Jadual sedang berjalan');
            runSchedule(s, sch, true).catch(() => {});
            return json(res, 202, { ok: true });
          }
          if (s.schedules.length >= 20) throw new HttpError(400, 'Had 20 jadual setiap server');
          const sch = { id: rid(), ...cleanSchedule(await readJSONBody(req)), lastRun: 0 };
          s.schedules.push(sch); save();
          act(s.id, 'schedule:create', `Jadual "${sch.name}" dicipta`, req);
          return json(res, 200, schView(sch));
        }
        if (req.method === 'PATCH') {
          const sch = s.schedules.find(x => x.id === q.get('id'));
          if (!sch) throw new HttpError(404, 'Jadual tidak ditemui');
          Object.assign(sch, cleanSchedule(await readJSONBody(req))); save();
          act(s.id, 'schedule:update', `Jadual "${sch.name}" dikemas kini`, req);
          return json(res, 200, schView(sch));
        }
        if (req.method === 'DELETE') {
          const sch = s.schedules.find(x => x.id === q.get('id'));
          if (!sch) throw new HttpError(404, 'Jadual tidak ditemui');
          s.schedules = s.schedules.filter(x => x !== sch); save();
          act(s.id, 'schedule:delete', `Jadual "${sch.name}" dipadam`, req);
          return json(res, 200, { ok: true });
        }
      }

      /* ---- files ---- */
      if (a === 'files' && req.method === 'GET') {
        const dir = safe(s.id, q.get('path'));
        if (!fs.statSync(dir).isDirectory()) throw new HttpError(400, 'Bukan folder');
        const items = fs.readdirSync(dir, { withFileTypes: true }).map(e => {
          let st = {}, link = false;
          try { st = fs.lstatSync(path.join(dir, e.name)); link = st.isSymbolicLink(); if (link) { try { st = fs.statSync(path.join(dir, e.name)); } catch {} } } catch {}
          return { name: e.name, dir: e.isDirectory() || !!(link && st.isDirectory && st.isDirectory()), link, size: st.size || 0, mtime: st.mtimeMs || 0 };
        }).sort((x, y) => (y.dir - x.dir) || x.name.localeCompare(y.name));
        return json(res, 200, items);
      }
      if (a === 'files' && req.method === 'POST') {
        const b = await readJSONBody(req);
        const base = dirOf(s.id);
        const relOf = abs => path.relative(base, abs).split(path.sep).join('/');
        const exists = p2 => { try { fs.lstatSync(p2); return true; } catch { return false; } };
        const isDir = p2 => { try { return fs.statSync(p2).isDirectory(); } catch { return false; } };
        const list = v => { if (!Array.isArray(v) || !v.length) throw new HttpError(400, 'Tiada item dipilih'); return v.slice(0, 500).map(x => String(x)); };
        const okName = n => { n = String(n || '').trim(); if (!n || n === '.' || n === '..' || /[\/\\\0]/.test(n) || n.length > 255) throw new HttpError(400, 'Nama tidak sah'); return n; };
        const uniq = (dir, name) => {
          if (!exists(path.join(dir, name))) return name;
          const ext = path.extname(name), stem = path.basename(name, ext);
          for (let i = 1; i < 1000; i++) { const n2 = `${stem} (${i})${ext}`; if (!exists(path.join(dir, n2))) return n2; }
          throw new HttpError(409, 'Tidak dapat menjana nama unik');
        };
        const sizeOf = p2 => { try { const st = fs.lstatSync(p2); if (st.isSymbolicLink()) return 0; if (!st.isDirectory()) return st.size; let t = 0; for (const n of fs.readdirSync(p2)) t += sizeOf(path.join(p2, n)); return t; } catch { return 0; } };
        const inside = (dir, src) => dir === src || dir.startsWith(src + path.sep);

        if (b.op === 'rename') {
          const src = safe(s.id, b.from, false);
          if (src === base) throw new HttpError(400, 'Tidak boleh ubah nama root');
          if (!exists(src)) throw new HttpError(404, 'Item tidak ditemui');
          const name = okName(b.name), dst = path.join(path.dirname(src), name);
          if (exists(dst)) throw new HttpError(409, `"${name}" sudah wujud`);
          fs.renameSync(src, dst);
          act(s.id, 'server:file.rename', `${relOf(src)} -> ${relOf(dst)}`, req);
          return json(res, 200, { ok: true });
        }
        if (b.op === 'move' || b.op === 'copy') {
          const destDir = safe(s.id, b.dest);
          if (!isDir(destDir)) throw new HttpError(400, 'Folder destinasi tidak wujud');
          const jobs = list(b.items).map(it => {
            const src = safe(s.id, it, false);
            if (src === base) throw new HttpError(400, 'Tidak boleh memilih root');
            if (!exists(src)) throw new HttpError(404, `"${it}" tidak ditemui`);
            if (isDir(src) && inside(destDir, src)) throw new HttpError(400, `Tidak boleh letak "${path.basename(src)}" ke dalam dirinya sendiri`);
            const name = path.basename(src);
            if (b.op === 'move') { if (path.join(destDir, name) === src) return null; if (exists(path.join(destDir, name))) throw new HttpError(409, `"${name}" sudah wujud di destinasi`); return { src, dst: path.join(destDir, name) }; }
            return { src, dst: path.join(destDir, uniq(destDir, name)) };
          }).filter(Boolean);
          if (b.op === 'copy') await diskGuard(s, jobs.reduce((t, j) => t + sizeOf(j.src), 0));
          for (const j of jobs) {
            if (b.op === 'move') fs.renameSync(j.src, j.dst);
            else fs.cpSync(j.src, j.dst, { recursive: true, filter: sp => { try { return !fs.lstatSync(sp).isSymbolicLink(); } catch { return false; } } });
          }
          act(s.id, 'server:file.' + b.op, `${jobs.length} item ${b.op === 'move' ? 'dipindah' : 'disalin'} ke /${relOf(destDir)}`, req);
          if (b.op === 'copy') sampleDisk();
          return json(res, 200, { ok: true, count: jobs.length });
        }
        if (b.op === 'delete') {
          let n = 0;
          for (const it of list(b.items)) { const src = safe(s.id, it, false); if (src === base) continue; fs.rmSync(src, { recursive: true, force: true }); n++; }
          act(s.id, 'server:file.delete', `${n} item dipadam`, req);
          sampleDisk();
          return json(res, 200, { ok: true, count: n });
        }
        if (b.op === 'compress') {
          const cwdAbs = safe(s.id, b.cwd || '');
          if (!isDir(cwdAbs)) throw new HttpError(400, 'Folder tidak sah');
          const items = list(b.items).map(it => safe(s.id, it, false));
          const rels = items.map(x => { if (path.dirname(x) !== cwdAbs) throw new HttpError(400, 'Semua item mesti berada dalam folder semasa'); if (!exists(x)) throw new HttpError(404, 'Item tidak ditemui'); return path.basename(x); });
          let name = okName(b.name || 'archive'); if (!/\.zip$/i.test(name)) name += '.zip';
          name = uniq(cwdAbs, name);
          await diskGuard(s, items.reduce((t, x) => t + sizeOf(x), 0));
          const out = path.join(cwdAbs, name);
          try { await U.zipDir(cwdAbs, out, (rel, d) => rel === name || !rels.some(x => rel === x || rel.startsWith(x + '/'))); }
          catch (e) { try { fs.rmSync(out, { force: true }); } catch {} throw new HttpError(400, 'Gagal zip: ' + e.message); }
          act(s.id, 'server:file.compress', `${rels.length} item di-zip ke ${relOf(out)}`, req);
          sampleDisk();
          return json(res, 200, { ok: true, name });
        }
        if (b.op === 'decompress') {
          const zf = safe(s.id, b.file);
          if (!fs.existsSync(zf) || !fs.statSync(zf).isFile()) throw new HttpError(400, 'Archive file not found');
          const archiveName = String(b.file || '').toLowerCase();
          const zipArchive = /\.(?:zip|mcpack|mcaddon)$/.test(archiveName);
          const tarArchive = /\.(?:tar|tgz|tar\.gz|tz|tar\.z|tbz2|tar\.bz2|txz|tar\.xz)$/.test(archiveName);
          if (!zipArchive && !tarArchive) throw new HttpError(400, 'Unsupported archive format');
          const dest = safe(s.id, b.dest === undefined ? path.posix.dirname(String(b.file)) : b.dest);
          const lim = s.limits && s.limits.disk ? s.limits.disk * 1048576 : 0;
          r.disk = await U.dirSize(base);
          const maxBytes = lim ? Math.max(1, lim - r.disk) : 4e9;
          fs.mkdirSync(dest, { recursive: true });
          let n;
          try {
            if (zipArchive) n = await U.unzipFile(zf, dest, { maxBytes });
            else {
              const listing = spawnSync('tar', ['-tf', zf], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 20000 });
              if (listing.error) throw listing.error;
              if (listing.status !== 0) throw new Error(String(listing.stderr || 'Could not read TAR archive').trim());
              const entries = listing.stdout.split('\n').filter(Boolean);
              if (!entries.length || entries.length > 50000) throw new Error('Archive is empty or has too many entries');
              for (const entry of entries) {
                const rel = entry.replace(/\\/g, '/').replace(/^\.\//, '');
                if (!rel || path.posix.isAbsolute(rel) || path.posix.normalize(rel) === '..' || path.posix.normalize(rel).startsWith('../')) throw new Error('Archive contains an unsafe path');
              }
              const verbose = spawnSync('tar', ['-tvf', zf], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 20000 });
              if (verbose.error) throw verbose.error;
              if (verbose.status !== 0 || verbose.stdout.split('\n').filter(Boolean).some(line => !['-', 'd'].includes(line[0]))) throw new Error('Links or special files in TAR archives are not allowed');
              const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'drix-unarchive-'));
              try {
                const unpacked = spawnSync('tar', ['-xf', zf, '-C', staging, '--no-same-owner', '--no-same-permissions'], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 60000 });
                if (unpacked.error) throw unpacked.error;
                if (unpacked.status !== 0) throw new Error(String(unpacked.stderr || 'Could not extract TAR archive').trim());
                const size = await U.dirSize(staging);
                if (size > maxBytes) throw new Error('Archive exceeds disk limit');
                const copyTree = (from, relative = '') => {
                  for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
                    const rel = relative ? relative + '/' + ent.name : ent.name;
                    if (ent.isSymbolicLink() || (!ent.isDirectory() && !ent.isFile())) throw new Error('Special files in TAR archives are not allowed');
                    const target = safe(s.id, path.posix.join(String(b.dest === undefined ? path.posix.dirname(String(b.file)) : b.dest), rel), false);
                    const source = path.join(from, ent.name);
                    if (ent.isDirectory()) { fs.mkdirSync(target, { recursive: true }); copyTree(source, rel); }
                    else { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(source, target); n++; }
                  }
                };
                n = 0; copyTree(staging);
              } finally { fs.rmSync(staging, { recursive: true, force: true }); }
            }
          } catch (e) { throw new HttpError(/exceeds disk limit|melebihi had/i.test(e.message) ? 507 : 400, 'Unarchive failed: ' + e.message); }
          act(s.id, 'server:file.decompress', `${relOf(zf)} unarchived (${n} files)`, req);
          sampleDisk();
          return json(res, 200, { ok: true, count: n });
        }
        throw new HttpError(400, 'Operasi tidak sah');
      }
      if (a === 'file') {
        const f = safe(s.id, q.get('path'), req.method !== 'DELETE');
        if (req.method === 'GET') {
          const st = fs.statSync(f);
          if (!st.isFile()) throw new HttpError(400, 'Bukan fail');
          if (st.size > 2e6) throw new HttpError(413, 'Fail terlalu besar untuk edit (>2MB). Guna download.');
          const fd = fs.openSync(f, 'r'); const head = Buffer.alloc(Math.min(8192, st.size));
          try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
          if (head.includes(0)) throw new HttpError(415, 'Fail binari tidak boleh diedit. Guna Download.');
          return json(res, 200, { content: fs.readFileSync(f, 'utf8'), size: st.size, mtime: st.mtimeMs });
        }
        if (req.method === 'PUT') {
          const b = await readJSONBody(req, 8e6);
          await diskGuard(s, Buffer.byteLength(String(b.content || '')));
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.writeFileSync(f, String(b.content === undefined || b.content === null ? '' : b.content));
          act(s.id, 'server:file.write', 'Fail disimpan: ' + (q.get('path') || ''), req);
          return json(res, 200, { ok: true });
        }
        if (req.method === 'DELETE') {
          if (f === dirOf(s.id)) throw new HttpError(400, 'Tidak boleh padam root');
          fs.rmSync(f, { recursive: true, force: true });
          act(s.id, 'server:file.delete', 'Dipadam: ' + (q.get('path') || ''), req);
          sampleDisk();
          return json(res, 200, { ok: true });
        }
      }
      if (a === 'mkdir' && req.method === 'POST') {
        const b = await readJSONBody(req);
        fs.mkdirSync(safe(s.id, b.path), { recursive: true });
        act(s.id, 'server:file.mkdir', 'Folder dicipta: ' + b.path, req);
        return json(res, 200, { ok: true });
      }
      if (a === 'upload' && req.method === 'PUT') {
        const f = safe(s.id, q.get('path'));
        await diskGuard(s, Number(req.headers['content-length']) || 0);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        const ws = fs.createWriteStream(f);
        req.pipe(ws);
        ws.on('finish', () => { act(s.id, 'server:file.upload', 'Upload: ' + q.get('path'), req); sampleDisk(); json(res, 200, { ok: true }); });
        ws.on('error', e => json(res, 500, { error: e.message }));
        return;
      }
      if (a === 'download' && req.method === 'GET') {
        const f = safe(s.id, q.get('path'));
        const st = fs.statSync(f);
        if (st.isDirectory()) {
          const tmp = path.join(os.tmpdir(), 'drix-dl-' + crypto.randomBytes(6).toString('hex') + '.zip');
          try { await U.zipDir(f, tmp); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw new HttpError(500, 'Gagal zip folder: ' + e.message); }
          const nm = ((path.basename(f) || s.name).replace(/[^A-Za-z0-9._-]+/g, '_') || 'folder') + '.zip';
          res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': fs.statSync(tmp).size, 'Content-Disposition': `attachment; filename="${nm}"` });
          res.on('close', () => fs.rm(tmp, { force: true }, () => {}));
          return fs.createReadStream(tmp).pipe(res);
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Content-Disposition': `attachment; filename="${path.basename(f).replace(/"/g, '')}"` });
        return fs.createReadStream(f).pipe(res);
      }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (res.headersSent) return res.end();
      json(res, e.status || (e.code === 'ENOENT' ? 404 : 500), { error: e.message });
    }
  });

  setInterval(() => { for (const r of rts.values()) for (const c of r.clients) c.write(': ping\n\n'); }, 20000).unref();
  const shutdown = () => { for (const [id, r] of rts) if (r.proc) { resume(r); if (r.docker) spawnSync('docker', ['rm', '-f', 'drix-' + id], { timeout: 15000, stdio: 'ignore' }); else killTree(r.proc, 'SIGTERM'); } setTimeout(() => process.exit(0), 300); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);

  return new Promise((resolve, reject) => {
    let port = opts.port || 3000; const host = opts.host || '0.0.0.0'; let tries = 0;
    server.on('error', e => {
      if (e.code === 'EADDRINUSE' && tries++ < 20) { port++; server.listen(port, host); } else reject(e);
    });
    server.on('listening', () => resolve({ port, host, admin: { email: admin.email, password: adminPlain } }));
    server.listen(port, host);
  });
}

module.exports = { start, setTunnel };
