#!/usr/bin/env node
'use strict';
const os = require('os');
const https = require('https');
const { spawn } = require('child_process');
const { start } = require('../src/server');

const args = process.argv.slice(2);
const flag = n => args.includes('--' + n);
const val = n => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : undefined; };

if (flag('help') || flag('h')) {
  console.log(`
  drix-panel - panel server ringan

  Guna:  npx drix/panel [pilihan]

  --port <n>        port panel (default 3000)
  --host <ip>       bind address (default 0.0.0.0)
  --password <pw>   set password sendiri (default: auto-generate, disimpan)
  --tunnel          buat link https awam terus (cloudflared atau ssh localhost.run)
`);
  process.exit(0);
}

const publicIP = () => new Promise(ok => {
  const req = https.get('https://api.ipify.org', { timeout: 3000 }, r => {
    let d = ''; r.on('data', c => d += c); r.on('end', () => ok(/^[\d.]+$/.test(d.trim()) ? d.trim() : null));
  });
  req.on('error', () => ok(null)); req.on('timeout', () => { req.destroy(); ok(null); });
});

function tunnelVia(cmd, cmdArgs, re) {
  return new Promise(resolve => {
    let done = false, p;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    try { p = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return finish(null); }
    p.on('error', () => finish(null));
    p.on('close', () => finish(null));
    const on = d => { const m = d.toString().match(re); if (m) finish({ url: m[0], proc: p }); };
    p.stdout.on('data', on); p.stderr.on('data', on);
    setTimeout(() => { if (!done) { try { p.kill(); } catch {} finish(null); } }, 25000);
    process.on('exit', () => { try { p.kill(); } catch {} });
  });
}

async function openTunnel(port) {
  const cf = await tunnelVia('cloudflared', ['tunnel', '--url', `http://localhost:${port}`, '--no-autoupdate'], /https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
  if (cf) return cf.url;
  const ssh = await tunnelVia('ssh', ['-o', 'StrictHostKeyChecking=no', '-o', 'ServerAliveInterval=30', '-R', `80:localhost:${port}`, 'nokey@localhost.run'], /https:\/\/[a-z0-9]+\.lhr\.life/);
  return ssh ? ssh.url : null;
}

(async () => {
  const { port, password } = await start({ port: Number(val('port')) || Number(process.env.PORT) || 3000, host: val('host'), password: val('password') });
  const lan = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  const ip = await publicIP();

  console.log('\n  \x1b[1m\x1b[36mDrix Panel\x1b[0m siap \u2714\n');
  console.log(`  Local   : http://localhost:${port}`);
  lan.forEach(a => console.log(`  LAN     : http://${a}:${port}`));
  if (ip) console.log(`  Awam    : http://${ip}:${port}  (kalau port ${port} dibuka di firewall)`);
  console.log(`  Password: \x1b[1m${password}\x1b[0m\n`);

  if (flag('tunnel')) {
    console.log('  Membuka tunnel awam...');
    const url = await openTunnel(port);
    if (url) console.log(`  \x1b[1m\x1b[32mLink  : ${url}\x1b[0m\n`);
    else console.log('  Tunnel gagal. Pasang cloudflared atau pastikan ssh tersedia.\n');
  } else {
    console.log('  Tip: jalankan dengan --tunnel untuk dapat link https terus.\n');
  }
})().catch(e => { console.error('Gagal start:', e.message); process.exit(1); });
