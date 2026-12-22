#!/usr/bin/env node
'use strict';
const os = require('os');
const https = require('https');
const { start, setTunnel } = require('../src/server');
const { TunnelManager } = require('../src/tunnel');

const args = process.argv.slice(2);
const flag = n => args.includes('--' + n);
const val = n => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : undefined; };

if (flag('help') || flag('h')) {
  console.log(`
  drix-panel - panel server ringan (link awam automatik)

  Guna:  node bin/cli.js [pilihan]      atau      npx drix-panel [pilihan]

  --port <n>        port panel (default 3000)
  --host <ip>       bind address (default 0.0.0.0)
  --password <pw>   set/reset password admin (default: auto-generate kali pertama)
  --admin-email <e> email admin (default: admin@drix.local, hanya kali pertama)
  --no-tunnel       jangan buat link awam (hanya Local/LAN)
`);
  process.exit(0);
}

const publicIP = () => new Promise(ok => {
  const req = https.get('https://api.ipify.org', { timeout: 3000 }, r => {
    let d = ''; r.on('data', c => d += c); r.on('end', () => ok(/^[\d.]+$/.test(d.trim()) ? d.trim() : null));
  });
  req.on('error', () => ok(null)); req.on('timeout', () => { req.destroy(); ok(null); });
});
const B = s => `\x1b[1m${s}\x1b[0m`, G = s => `\x1b[1m\x1b[32m${s}\x1b[0m`, D = s => `\x1b[2m${s}\x1b[0m`;

(async () => {
  const { port, admin } = await start({ port: Number(val('port')) || Number(process.env.PORT) || 3000, host: val('host'), password: val('password'), adminEmail: val('admin-email') });
  let lan = [];
  try { lan = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address); } catch {}

  console.log('\n  ' + B('\x1b[36mDrix Panel') + ' siap \u2714\n');
  console.log(`  Local   : http://localhost:${port}`);
  lan.forEach(a => console.log(`  LAN     : http://${a}:${port}`));
  console.log(`\n  Admin   : http://localhost:${port}/administration`);
  console.log(`  Email   : ${B(admin.email)}`);
  console.log(`  Password: ${admin.password ? B(admin.password) : D('(sudah disimpan, guna --password <baru> untuk set semula)')}`);
  console.log('  ' + D('Pengguna biasa: buka link utama dan log masuk dengan email + password akaun mereka.') + '\n');

  const off = flag('no-tunnel') || process.env.DRIX_TUNNEL === '0';
  if (off) {
    const ip = await publicIP();
    if (ip) console.log(`  Awam    : http://${ip}:${port}  (kalau port ${port} dibuka di firewall)\n`);
    return;
  }

  const tm = new TunnelManager(port);
  let failedOnce = false;
  tm.on('log', m => console.log('  ' + D(m)));
  tm.on('up', t => {
    setTunnel(t); failedOnce = false;
    console.log('\n  ' + G('\u2714 LINK AWAM (boleh dibuka dari mana-mana internet):'));
    console.log('    ' + G(t.url));
    console.log('    Admin: ' + t.url + '/administration\n');
    if (t.provider === 'localtunnel') console.log('  ' + D('Pelawat kali pertama akan nampak halaman "Tunnel Password". Password itu diambil automatik, sila tunggu...'));
  });
  tm.on('update', t => {
    setTunnel(t);
    if (t.password) console.log('  Tunnel Password (untuk halaman pertama): ' + B(t.password) + '\n  ' + D('Selepas itu masukkan password panel di atas.') + '\n');
  });
  tm.on('down', () => { setTunnel(null); console.log('\n  Tunnel terputus. Menyambung semula...'); });
  tm.on('fail', async err => {
    if (failedOnce) return;
    failedOnce = true;
    console.log('\n  Link awam belum berjaya' + (err ? ' (' + err + ')' : '') + '. Terus mencuba di latar belakang.');
    console.log('  Panel masih boleh dibuka di Local/LAN di atas.');
    console.log('  ' + D('Pilihan lebih stabil: pasang cloudflared (Termux: pkg install cloudflared).') + '\n');
  });
  tm.start();
  const stop = () => tm.stop();
  process.on('exit', stop); process.on('SIGINT', stop); process.on('SIGTERM', stop);
})().catch(e => { console.error('Gagal start:', e.message); process.exit(1); });
