'use strict';
const net = require('net');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const U = require('./util');

const DEFAULT_LT = 'https://localtunnel.me';

/* ---------- strategy 1 & 3: external binaries (cloudflared / ssh) ---------- */
function spawnTunnel(cmd, args, re, timeout) {
  return new Promise(resolve => {
    let done = false, p, timer;
    const finish = v => {
      if (done) return;
      done = true; clearTimeout(timer);
      if (!v && p) { try { p.kill(); } catch {} }
      resolve(v);
    };
    try { p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return resolve(null); }
    timer = setTimeout(() => finish(null), timeout);
    p.on('error', () => finish(null));
    p.on('close', () => finish(null));
    const on = d => { const m = String(d).match(re); if (m) finish({ url: m[0], proc: p }); };
    p.stdout.on('data', on); p.stderr.on('data', on);
  });
}
const procTunnel = (provider, r) => ({
  provider, url: r.url, password: null,
  waitDead: () => new Promise(res => r.proc.once('close', res)),
  stop: () => { try { r.proc.kill(); } catch {} }
});

async function viaCloudflared(port) {
  const r = await spawnTunnel('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], /https:\/\/[a-z0-9-]+\.trycloudflare\.com/, 25000);
  return r && procTunnel('cloudflare', r);
}
async function viaSsh(port) {
  const r = await spawnTunnel('ssh', ['-o', 'StrictHostKeyChecking=no', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=30', '-o', 'ExitOnForwardFailure=yes', '-R', `80:127.0.0.1:${port}`, 'nokey@localhost.run'],
    /https:\/\/(?!admin\.)[a-z0-9-]+\.(?:lhr\.life|localhost\.run)/, 30000);
  return r && procTunnel('localhost.run', r);
}

/* ---------- strategy 2: built-in localtunnel client (no install needed) ---------- */
class LtClient extends EventEmitter {
  constructor(port, server) { super(); this.port = port; this.server = server; this.alive = false; this.socks = new Set(); this.fails = 0; }
  async open() {
    const info = await U.getJSON(this.server.replace(/\/+$/, '') + '/?new', { timeout: 10000 });
    if (!info || !info.url || !info.port) throw new Error('Respons server tunnel tidak sah');
    this.host = new URL(this.server).hostname;
    this.rport = info.port; this.url = info.url;
    this.max = Math.max(1, Math.min(Number(info.max_conn_count) || 1, 10));
    this.alive = true;
    for (let i = 0; i < this.max; i++) this._conn();
    return info.url;
  }
  _conn() {
    if (!this.alive) return;
    const remote = net.connect({ host: this.host, port: this.rport });
    this.socks.add(remote);
    remote.setKeepAlive(true, 20000);
    let local = null, connected = false;
    remote.on('error', () => {});
    remote.once('connect', () => { connected = true; this.fails = 0; });
    // lazy: connect to the panel only when a visitor's request actually arrives
    remote.once('data', first => {
      remote.pause();
      local = net.connect({ host: '127.0.0.1', port: this.port });
      local.on('error', () => remote.destroy());
      local.on('close', () => remote.destroy());
      local.once('connect', () => { local.write(first); remote.pipe(local); local.pipe(remote); remote.resume(); });
    });
    remote.once('close', () => {
      this.socks.delete(remote);
      if (local) local.destroy();
      if (!this.alive) return;
      if (!connected) {
        this.fails++;
        if (this.fails >= 8) { this.stop(); this.emit('dead'); return; }
      }
      setTimeout(() => this._conn(), Math.min(5000, 300 * 2 ** Math.min(this.fails, 5)));
    });
  }
  stop() { this.alive = false; for (const s of this.socks) s.destroy(); this.socks.clear(); }
}

async function viaLocaltunnel(port, server) {
  const c = new LtClient(port, server);
  const url = await c.open();
  return {
    provider: 'localtunnel', url, password: null,
    waitDead: () => new Promise(res => c.once('dead', res)),
    stop: () => c.stop()
  };
}

/* ---------- loca.lt "tunnel password" (= public IP of this machine) ---------- */
async function readText(url, timeout) {
  const res = await U.request(url, { timeout });
  let d = ''; for await (const ch of res) d += ch;
  return d.trim();
}
async function tunnelPassword() {
  for (const u of ['https://loca.lt/mytunnelpassword', 'https://api.ipify.org']) {
    try { const t = await readText(u, 4000); if (/^[\d.]+$/.test(t) || /^[0-9a-f:]+$/i.test(t)) return t; } catch {}
  }
  return null;
}

/* ---------- manager: tries every strategy, keeps the link alive ---------- */
class TunnelManager extends EventEmitter {
  constructor(port, opts = {}) {
    super();
    this.port = port; this.ltServer = opts.ltServer || process.env.DRIX_LT_SERVER || DEFAULT_LT;
    this.strategies = opts.strategies || ['cloudflared', 'localtunnel', 'ssh'];
    this.current = null; this.stopped = true; this.lastError = '';
  }
  async _try() {
    for (const s of this.strategies) {
      try {
        let t = null;
        if (s === 'cloudflared') t = await viaCloudflared(this.port);
        else if (s === 'localtunnel') { this.emit('log', 'Mencuba tunnel terbina dalam (localtunnel)...'); t = await viaLocaltunnel(this.port, this.ltServer); }
        else if (s === 'ssh') t = await viaSsh(this.port);
        if (t) return t;
      } catch (e) { this.lastError = e.message; }
    }
    return null;
  }
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    (async () => {
      let wait = 5000;
      while (!this.stopped) {
        const t = await this._try();
        if (this.stopped) { if (t) t.stop(); return; }
        if (t) {
          wait = 5000; this.current = t; this.emit('up', t);
          if (t.provider === 'localtunnel') tunnelPassword().then(p => { if (this.current === t) { t.password = p; this.emit('update', t); } });
          await t.waitDead();
          this.current = null;
          if (this.stopped) return;
          this.emit('down', t);
        } else {
          this.emit('fail', this.lastError);
          wait = Math.min(wait * 2, 60000);
        }
        await U.sleep(wait);
      }
    })();
  }
  stop() { this.stopped = true; if (this.current) { this.current.stop(); this.current = null; } }
}

module.exports = { TunnelManager, LtClient, tunnelPassword };
