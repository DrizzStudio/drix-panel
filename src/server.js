'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');

const DATA = process.env.DRIX_DATA || path.join(os.homedir(), '.drix-panel');
const SERVERS_DIR = path.join(DATA, 'servers');
const CONFIG_FILE = path.join(DATA, 'config.json');
const DB_FILE = path.join(DATA, 'servers.json');
const HTML_FILE = path.join(__dirname, '..', 'public', 'index.html');
const MAX_BUF = 200000;
fs.mkdirSync(SERVERS_DIR, { recursive: true });

const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJSON = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));
const sha = s => crypto.createHash('sha256').update(String(s)).digest();

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const json = (res, code, obj) => {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
};
const readBody = (req, limit = 5e6) => new Promise((ok, no) => {
  let n = 0; const c = [];
  req.on('data', d => { n += d.length; if (n > limit) { no(new HttpError(413, 'Body too large')); req.destroy(); return; } c.push(d); });
  req.on('end', () => ok(Buffer.concat(c)));
  req.on('error', no);
});
const readJSONBody = async req => {
  const b = await readBody(req, 1e6);
  if (!b.length) return {};
  try { return JSON.parse(b.toString()); } catch { throw new HttpError(400, 'Invalid JSON'); }
};

function killTree(proc, sig) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: 'ignore' });
    else process.kill(-proc.pid, sig);
  } catch { try { proc.kill(sig); } catch {} }
}

const dirOf = id => path.join(SERVERS_DIR, id);
function safe(id, rel = '') {
  const base = dirOf(id);
  const full = path.resolve(base, '.' + path.sep + String(rel || '').replace(/^[/\\]+/, ''));
  if (full !== base && !full.startsWith(base + path.sep)) throw new HttpError(400, 'Invalid path');
  return full;
}

function start(opts = {}) {
  const cfg = readJSON(CONFIG_FILE, {});
  if (!cfg.password) { cfg.password = crypto.randomBytes(6).toString('base64url'); writeJSON(CONFIG_FILE, cfg); }
  const password = opts.password || cfg.password;

  let db = readJSON(DB_FILE, []);
  const save = () => writeJSON(DB_FILE, db);
  const find = id => { const s = db.find(x => x.id === id); if (!s) throw new HttpError(404, 'Server not found'); return s; };

  // ---------- runtime ----------
  const rts = new Map();
  const rt = id => {
    if (!rts.has(id)) rts.set(id, { proc: null, buf: '', clients: new Set(), status: 'offline', startedAt: 0, stopTimer: null, restart: false, stats: null });
    return rts.get(id);
  };
  const broadcast = (r, msg) => { const d = `data: ${JSON.stringify(msg)}\n\n`; for (const c of r.clients) c.write(d); };
  const log = (r, text) => {
    r.buf += text;
    if (r.buf.length > MAX_BUF) r.buf = r.buf.slice(-MAX_BUF);
    broadcast(r, { t: 'log', d: text });
  };
  const setStatus = (r, s) => { r.status = s; broadcast(r, { t: 'status', s }); };

  // ---------- stats (CPU / RAM per server) ----------
  const IS_LINUX = process.platform === 'linux';
  let CLK = 100, PAGE = 4096;
  if (IS_LINUX) {
    try { CLK = Number(execSync('getconf CLK_TCK').toString()) || 100; PAGE = Number(execSync('getconf PAGESIZE').toString()) || 4096; } catch {}
  }
  function snapshot() {
    const m = new Map();
    if (IS_LINUX) {
      for (const d of fs.readdirSync('/proc')) {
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
      let ticks = 0, rss = 0, pcpu = 0;
      for (const pid of treeOf(m, r.proc.pid)) { const p = m.get(pid); ticks += p.ticks; rss += p.rss; pcpu += p.pcpu; }
      let cpu = pcpu;
      if (IS_LINUX) {
        const prev = prevTicks.get(id);
        cpu = prev && now > prev.t ? Math.max(0, (ticks - prev.ticks) / CLK / ((now - prev.t) / 1000) * 100) : 0;
        prevTicks.set(id, { ticks, t: now });
      }
      r.stats = { cpu: Math.round(cpu * 10) / 10, mem: rss };
    }
  }, 2000).unref();

  function startProc(s) {
    const r = rt(s.id);
    if (r.proc) return;
    log(r, `\n[drix] $ ${s.cmd}\n`);
    let proc;
    try {
      proc = spawn(s.cmd, { cwd: dirOf(s.id), shell: true, detached: process.platform !== 'win32', env: { ...process.env, SERVER_ID: s.id } });
    } catch (e) { log(r, `[drix] gagal start: ${e.message}\n`); return; }
    r.proc = proc; r.startedAt = Date.now(); setStatus(r, 'running');
    proc.stdout.on('data', d => log(r, d.toString()));
    proc.stderr.on('data', d => log(r, d.toString()));
    proc.on('error', e => log(r, `[drix] error: ${e.message}\n`));
    proc.on('close', code => {
      clearTimeout(r.stopTimer);
      r.proc = null; r.startedAt = 0; r.stats = null; prevTicks.delete(s.id);
      log(r, `\n[drix] proses tamat (code ${code})\n`);
      setStatus(r, 'offline');
      if (r.restart) { r.restart = false; setTimeout(() => startProc(s), 500); }
    });
  }
  function stopProc(s) {
    const r = rt(s.id);
    if (!r.proc) return;
    setStatus(r, 'stopping');
    if (s.stopCmd) { try { r.proc.stdin.write(s.stopCmd + '\n'); } catch {} }
    else killTree(r.proc, 'SIGTERM');
    clearTimeout(r.stopTimer);
    r.stopTimer = setTimeout(() => killTree(r.proc, 'SIGKILL'), 15000);
  }
  const view = s => { const r = rt(s.id); return { id: s.id, name: s.name, cmd: s.cmd, stopCmd: s.stopCmd || '', status: r.status, startedAt: r.startedAt, uptime: r.startedAt ? Date.now() - r.startedAt : 0, cpu: r.stats ? r.stats.cpu : 0, mem: r.stats ? r.stats.mem : 0 }; };

  // ---------- auth ----------
  const sessions = new Map();
  const attempts = new Map();
  const cookieOf = req => { const m = /(?:^|;\s*)drix=([a-f0-9]+)/.exec(req.headers.cookie || ''); return m && m[1]; };
  const authed = req => { const t = cookieOf(req); const e = t && sessions.get(t); if (!e) return false; if (e < Date.now()) { sessions.delete(t); return false; } return true; };

  // ---------- http ----------
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname;
      const q = u.searchParams;

      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        const b = fs.readFileSync(HTML_FILE);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(b);
      }
      if (!p.startsWith('/api/')) { res.writeHead(404); return res.end('Not found'); }

      if (p === '/api/login' && req.method === 'POST') {
        const ip = req.socket.remoteAddress;
        const a = attempts.get(ip) || { n: 0, t: Date.now() };
        if (Date.now() - a.t > 60000) { a.n = 0; a.t = Date.now(); }
        if (a.n >= 10) throw new HttpError(429, 'Terlalu banyak cubaan, cuba lagi sebentar');
        const body = await readJSONBody(req);
        a.n++; attempts.set(ip, a);
        if (!crypto.timingSafeEqual(sha(body.password || ''), sha(password))) throw new HttpError(401, 'Password salah');
        const tok = crypto.randomBytes(24).toString('hex');
        sessions.set(tok, Date.now() + 7 * 864e5);
        res.setHeader('Set-Cookie', `drix=${tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 86400}`);
        return json(res, 200, { ok: true });
      }
      if (p === '/api/logout') {
        sessions.delete(cookieOf(req));
        res.setHeader('Set-Cookie', 'drix=; HttpOnly; Path=/; Max-Age=0');
        return json(res, 200, { ok: true });
      }
      if (!authed(req)) throw new HttpError(401, 'unauthorized');

      if (p === '/api/me') return json(res, 200, { ok: true });
      if (p === '/api/system') {
        return json(res, 200, { cpus: os.cpus().length, load: os.loadavg()[0], total: os.totalmem(), free: os.freemem(), uptime: os.uptime(), host: os.hostname() });
      }
      if (p === '/api/servers' && req.method === 'GET') return json(res, 200, db.map(view));
      if (p === '/api/servers' && req.method === 'POST') {
        const b = await readJSONBody(req);
        const name = String(b.name || '').trim().slice(0, 60);
        if (!name) throw new HttpError(400, 'Nama diperlukan');
        const s = { id: crypto.randomBytes(4).toString('hex'), name, cmd: String(b.cmd || 'echo "Tukar start command di Settings"'), stopCmd: String(b.stopCmd || '') };
        fs.mkdirSync(dirOf(s.id), { recursive: true });
        for (const [fn, content] of Object.entries(b.files || {})) {
          const f = safe(s.id, fn);
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.writeFileSync(f, String(content));
        }
        db.push(s); save();
        return json(res, 200, view(s));
      }

      const m = p.match(/^\/api\/servers\/([a-f0-9]+)\/?([a-z]*)$/);
      if (!m) throw new HttpError(404, 'Not found');
      const s = find(m[1]);
      const r = rt(s.id);
      const act = m[2];

      if (act === '') {
        if (req.method === 'GET') return json(res, 200, view(s));
        if (req.method === 'PATCH') {
          const b = await readJSONBody(req);
          if (typeof b.name === 'string' && b.name.trim()) s.name = b.name.trim().slice(0, 60);
          if (typeof b.cmd === 'string') s.cmd = b.cmd;
          if (typeof b.stopCmd === 'string') s.stopCmd = b.stopCmd;
          save(); return json(res, 200, view(s));
        }
        if (req.method === 'DELETE') {
          if (r.proc) { killTree(r.proc, 'SIGKILL'); }
          fs.rmSync(dirOf(s.id), { recursive: true, force: true });
          db = db.filter(x => x.id !== s.id); rts.delete(s.id); save();
          return json(res, 200, { ok: true });
        }
      }
      if (act === 'power' && req.method === 'POST') {
        const { action } = await readJSONBody(req);
        if (action === 'start') startProc(s);
        else if (action === 'stop') stopProc(s);
        else if (action === 'kill') { clearTimeout(r.stopTimer); killTree(r.proc, 'SIGKILL'); }
        else if (action === 'restart') { if (r.proc) { r.restart = true; stopProc(s); } else startProc(s); }
        else throw new HttpError(400, 'Action tidak sah');
        return json(res, 200, view(s));
      }
      if (act === 'command' && req.method === 'POST') {
        const { cmd } = await readJSONBody(req);
        if (!r.proc) throw new HttpError(409, 'Server tidak berjalan');
        r.proc.stdin.write(String(cmd) + '\n');
        return json(res, 200, { ok: true });
      }
      if (act === 'logs' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify({ t: 'init', d: r.buf, s: r.status })}\n\n`);
        r.clients.add(res);
        req.on('close', () => r.clients.delete(res));
        return;
      }
      if (act === 'files' && req.method === 'GET') {
        const dir = safe(s.id, q.get('path'));
        const items = fs.readdirSync(dir, { withFileTypes: true }).map(e => {
          let st = {}; try { st = fs.statSync(path.join(dir, e.name)); } catch {}
          return { name: e.name, dir: e.isDirectory(), size: st.size || 0, mtime: st.mtimeMs || 0 };
        }).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
        return json(res, 200, items);
      }
      if (act === 'file') {
        const f = safe(s.id, q.get('path'));
        if (req.method === 'GET') {
          const st = fs.statSync(f);
          if (st.size > 2e6) throw new HttpError(413, 'Fail terlalu besar untuk edit (>2MB). Guna download.');
          return json(res, 200, { content: fs.readFileSync(f, 'utf8') });
        }
        if (req.method === 'PUT') {
          const b = await readJSONBody(req);
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.writeFileSync(f, String(b.content ?? ''));
          return json(res, 200, { ok: true });
        }
        if (req.method === 'DELETE') {
          if (f === dirOf(s.id)) throw new HttpError(400, 'Tidak boleh padam root');
          fs.rmSync(f, { recursive: true, force: true });
          return json(res, 200, { ok: true });
        }
      }
      if (act === 'mkdir' && req.method === 'POST') {
        const b = await readJSONBody(req);
        fs.mkdirSync(safe(s.id, b.path), { recursive: true });
        return json(res, 200, { ok: true });
      }
      if (act === 'upload' && req.method === 'PUT') {
        const f = safe(s.id, q.get('path'));
        fs.mkdirSync(path.dirname(f), { recursive: true });
        const ws = fs.createWriteStream(f);
        req.pipe(ws);
        ws.on('finish', () => json(res, 200, { ok: true }));
        ws.on('error', e => json(res, 500, { error: e.message }));
        return;
      }
      if (act === 'download' && req.method === 'GET') {
        const f = safe(s.id, q.get('path'));
        if (!fs.statSync(f).isFile()) throw new HttpError(400, 'Bukan fail');
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${path.basename(f).replace(/"/g, '')}"` });
        return fs.createReadStream(f).pipe(res);
      }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (res.headersSent) return res.end();
      const code = e.status || (e.code === 'ENOENT' ? 404 : 500);
      json(res, code, { error: e.message });
    }
  });

  setInterval(() => { for (const r of rts.values()) for (const c of r.clients) c.write(': ping\n\n'); }, 20000).unref();

  const shutdown = () => { for (const r of rts.values()) if (r.proc) killTree(r.proc, 'SIGTERM'); setTimeout(() => process.exit(0), 300); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);

  return new Promise((resolve, reject) => {
    let port = opts.port || 3000; const host = opts.host || '0.0.0.0'; let tries = 0;
    server.on('error', e => {
      if (e.code === 'EADDRINUSE' && tries++ < 20) { port++; server.listen(port, host); } else reject(e);
    });
    server.on('listening', () => resolve({ port, host, password }));
    server.listen(port, host);
  });
}

module.exports = { start };
