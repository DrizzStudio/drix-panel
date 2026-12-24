'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const U = require('./util');

const WIN = process.platform === 'win32';
const LINUXISH = process.platform === 'linux' || process.platform === 'android';

/* ---------- installers ---------- */
async function installBedrock({ dir, env, log }) {
  const plat = WIN ? 'win' : LINUXISH ? 'linux' : null;
  if (!plat || process.arch !== 'x64') {
    throw new Error(
      `Bedrock Dedicated Server rasmi hanya ada untuk x64 (Windows atau Linux). Platform ini: ${process.platform}/${process.arch}.` +
      (process.platform === 'android' ? ' Termux/Android (ARM) tidak disokong, jalankan panel ini di Windows atau Linux x64 untuk egg ini.' : '')
    );
  }
  const ver = String(env.VERSION || 'latest').trim().toLowerCase();
  let url;
  if (ver === 'latest' || ver === '') {
    log('Mencari versi terbaru dari Mojang...');
    const j = await U.getJSON('https://net-secondary.web.minecraft-services.net/api/v1.0/download/links');
    const want = plat === 'win' ? 'windows' : 'linux';
    const link = ((j.result && j.result.links) || []).find(l => {
      const t = String(l.downloadType || '').toLowerCase();
      return t.includes('serverbedrock') && t.includes(want) && !t.includes('preview');
    });
    if (!link) throw new Error('Pautan muat turun tidak ditemui dalam respons Mojang');
    url = link.downloadUrl;
  } else {
    if (!/^\d+(\.\d+){1,4}$/.test(ver)) throw new Error('Format VERSION tidak sah (cth: 1.21.120.4 atau latest)');
    url = `https://www.minecraft.net/bedrockdedicatedserver/bin-${plat}/bedrock-server-${ver}.zip`;
  }
  log('Memuat turun ' + url.split('/').pop() + ' ...');
  const tmp = path.join(os.tmpdir(), 'drix-bedrock-' + Date.now() + '.zip');
  let lastPct = -1;
  try {
    await U.download(url, tmp, (got, total) => {
      if (!total) return;
      const pct = Math.floor(got / total * 10) * 10;
      if (pct !== lastPct) { lastPct = pct; log(`Muat turun ${pct}% (${(got / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB)`); }
    });
    log('Mengekstrak...');
    const n = await U.unzipFile(tmp, dir, { keep: ['server.properties', 'allowlist.json', 'permissions.json'] });
    log(`${n} fail diekstrak (server.properties, allowlist.json dan permissions.json sedia ada dikekalkan).`);
  } finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
  const bin = path.join(dir, WIN ? 'bedrock_server.exe' : 'bedrock_server');
  if (!fs.existsSync(bin)) throw new Error('Fail bedrock_server tiada selepas ekstrak');
  if (!WIN) { try { fs.chmodSync(bin, 0o755); } catch {} }
}

function mcVersion(value) { const ver = String(value || 'latest').trim(); if (ver !== 'latest' && !/^\d+(?:\.\d+){1,3}$/.test(ver)) throw new Error('VERSION mesti latest atau nombor versi Minecraft yang sah'); return ver; }
async function stableMinecraftVersion() { const versions = await U.getJSON('https://meta.fabricmc.net/v2/versions/game'); const latest = Array.isArray(versions) && versions.find(x => x.stable); if (!latest) throw new Error('Versi Minecraft stabil tidak ditemui'); return latest.version; }
async function installVanilla({ dir, env, log }) { let version = mcVersion(env.VERSION); if (version === 'latest') version = await stableMinecraftVersion(); const manifest = await U.getJSON('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'); const entry = (manifest.versions || []).find(x => x.id === version && x.type === 'release'); if (!entry) throw new Error('Versi Minecraft ' + version + ' tidak ditemui'); const meta = await U.getJSON(entry.url); if (!meta.downloads?.server?.url) throw new Error('Server JAR untuk ' + version + ' tidak tersedia'); log('Memuat turun Minecraft Java ' + version + '...'); await U.download(meta.downloads.server.url, path.join(dir, 'server.jar')); }
async function installPaperMC({ dir, env, log, project }) { let version = mcVersion(env.VERSION); const headers = { 'User-Agent': 'DrixPanel/1.0 (https://github.com/drix-panel)' }; if (version === 'latest') { const p = await U.getJSON('https://fill.papermc.io/v3/projects/' + project, { headers }); version = Object.values(p.versions || {}).flat()[0]; } if (!version) throw new Error('Versi ' + project + ' tidak ditemui'); const builds = await U.getJSON('https://fill.papermc.io/v3/projects/' + project + '/versions/' + encodeURIComponent(version) + '/builds', { headers }); const build = Array.isArray(builds) && builds.find(x => x.channel === 'STABLE' && x.downloads?.['server:default']); const url = build?.downloads?.['server:default']?.url; if (!url || !url.startsWith('https://fill-data.papermc.io/')) throw new Error('Build stabil ' + project + ' untuk ' + version + ' tidak tersedia'); log('Memuat turun ' + project + ' Minecraft ' + version + ' (build ' + build.id + ')...'); await U.download(url, path.join(dir, 'server.jar')); }
async function installFabric({ dir, env, log }) { let version = mcVersion(env.VERSION); if (version === 'latest') version = await stableMinecraftVersion(); log('Memuat turun Fabric untuk Minecraft ' + version + '...'); await U.download('https://meta.fabricmc.net/v2/versions/loader/' + encodeURIComponent(version) + '/stable/stable/server/jar', path.join(dir, 'server.jar')); }
async function installNukkit({ dir, log }) { log('Memuat turun build Nukkit terkini dari OpenCollab...'); const url = 'https://repo.opencollab.dev/api/maven/latest/file/maven-snapshots/cn/nukkit/nukkit/1.0-SNAPSHOT?extension=jar'; await U.download(url, path.join(dir, 'Nukkit.jar')); }
async function installPocketMine({ dir, env, log }) { const channel = String(env.VERSION || 'latest').toLowerCase(); if (!['latest', 'stable', 'beta'].includes(channel)) throw new Error('PocketMine version mesti latest, stable atau beta'); const ch = channel === 'beta' ? 'Beta' : 'Stable'; log('Mencari build PocketMine-MP ' + ch + '...'); const data = await U.getJSON('https://update.pmmp.io/api?channel=' + ch); const base = String(data.base_version || ''), phpVersion = String(data.php_version || ''), phar = String(data.download_url || ''); if (!/^\d+(?:\.\d+){1,3}$/.test(base) || !/^\d+(?:\.\d+){1,2}$/.test(phpVersion) || !/^https:\/\/(?:github\.com|pmmp\.io)\//.test(phar)) throw new Error('Metadata PocketMine-MP tidak sah'); if (!['linux', 'win32'].includes(process.platform) || !['x64', 'x86_64'].includes(process.arch)) throw new Error('PocketMine-MP automatik hanya menyokong Windows/Linux x64'); const major = base.split('.')[0], platform = process.platform === 'win32' ? 'Windows' : 'Linux', arch = platform === 'Windows' ? 'x64' : (process.arch === 'x86_64' ? 'x86_64' : process.arch); const ext = platform === 'Windows' ? 'zip' : 'tar.gz'; const phpUrl = 'https://github.com/pmmp/PHP-Binaries/releases/download/pm' + major + '-php-' + phpVersion + '-latest/PHP-' + phpVersion + '-' + platform + '-' + arch + '-PM' + major + '.' + ext; log('Memuat turun PocketMine-MP ' + base + ' dan PHP ' + phpVersion + '...'); await U.download(phar, path.join(dir, 'PocketMine-MP.phar')); const tmp = path.join(os.tmpdir(), 'drix-pmmp-' + Date.now() + '.' + ext); try { await U.download(phpUrl, tmp); if (platform === 'Windows') await U.unzipFile(tmp, dir); else execFileSync('tar', ['-xzf', tmp, '-C', dir], { stdio: 'ignore' }); } finally { try { fs.rmSync(tmp, { force: true }); } catch {} } const php = path.join(dir, platform === 'Windows' ? 'bin/php/php.exe' : 'bin/php7/bin/php'); if (!fs.existsSync(php)) throw new Error('PHP runtime PocketMine tidak ditemui selepas ekstrak'); if (platform !== 'Windows') { try { fs.chmodSync(php, 0o755); } catch {} } }
/* ---------- eggs ---------- */
const v = (name, envName, def, desc, extra = {}) => ({ name, env: envName, default: def, desc, ...extra });

const EGGS = {
  nodejs: {
    id: 'nodejs', name: 'Node.js', icon: '\u{1F7E2}', image: 'node:20-bookworm-slim',
    description: 'Jalankan aplikasi atau bot Node.js. Guna process.env.PORT untuk port.',
    defaultPort: 3001, proto: 'tcp', stop: '',
    startup: { linux: 'node {{ENTRY}}', win32: 'node {{ENTRY}}' },
    variables: [v('Fail utama', 'ENTRY', 'index.js', 'Fail JavaScript yang dijalankan.')],
    files: { 'index.js': "require('http').createServer((q, r) => r.end('Hello dari Drix Panel!')).listen(process.env.PORT, process.env.SERVER_IP, () => console.log('Jalan di ' + process.env.SERVER_IP + ':' + process.env.PORT));\n" }
  },
  python: {
    id: 'python', name: 'Python', icon: '\u{1F40D}', image: 'python:3.12-slim',
    description: 'Jalankan skrip atau bot Python. Env PORT dan SERVER_IP tersedia.',
    defaultPort: 8000, proto: 'tcp', stop: '',
    startup: { linux: 'python3 -u {{ENTRY}}', win32: 'python -u {{ENTRY}}' },
    variables: [v('Fail utama', 'ENTRY', 'main.py', 'Fail Python yang dijalankan.')],
    files: { 'main.py': "import os, time\nprint('Hello dari Drix Panel! Port:', os.environ.get('PORT'))\nwhile True:\n    time.sleep(5)\n" }
  },
  'minecraft-java': {
    id: 'minecraft-java', name: 'Minecraft Java', icon: '', image: 'eclipse-temurin:25-jre',
    description: 'Minecraft Java Edition vanilla server.', minecraft: true, installer: installVanilla,
    defaultPort: 25565, proto: 'tcp', stop: 'stop',
    startup: { linux: 'java -Xms128M -Xmx{{MEMORY}}M -jar {{JARFILE}} nogui', win32: 'java -Xms128M -Xmx{{MEMORY}}M -jar {{JARFILE}} nogui' },
    variables: [
      v('Fail JAR', 'JARFILE', 'server.jar', 'Nama fail JAR server.'),
      v('Minecraft version', 'VERSION', 'latest', 'latest atau versi khusus seperti 1.21.8. Reinstall untuk memasang versi pilihan.'),
      v('Memori maksimum (MB)', 'MEMORY', '1024', 'Had RAM untuk Java.')
    ],
    files: { 'eula.txt': 'eula=true\n' },
    config: [{ file: 'server.properties', find: { 'server-port': '{{SERVER_PORT}}', 'server-ip': '{{SERVER_IP_PROP}}' } }]
  },
  paper: { id: 'paper', name: 'Paper', icon: '', image: 'eclipse-temurin:25-jre', description: 'Minecraft Java server berprestasi tinggi dengan sokongan plugin.', minecraft: true, defaultPort: 25565, proto: 'tcp', stop: 'stop', installer: opts => installPaperMC({ ...opts, project: 'paper' }), startup: { linux: 'java -Xms128M -Xmx{{MEMORY}}M -jar server.jar nogui', win32: 'java -Xms128M -Xmx{{MEMORY}}M -jar server.jar nogui' }, variables: [v('Minecraft version', 'VERSION', 'latest', 'latest atau versi khusus seperti 1.21.8.'), v('Memori maksimum (MB)', 'MEMORY', '1024', 'Had RAM untuk Java.')], files: { 'eula.txt': 'eula=true\n' }, config: [{ file: 'server.properties', find: { 'server-port': '{{SERVER_PORT}}', 'server-ip': '{{SERVER_IP_PROP}}' } }] },
  fabric: { id: 'fabric', name: 'Fabric', icon: '', image: 'eclipse-temurin:25-jre', description: 'Minecraft Java server dengan Fabric Loader untuk mod.', minecraft: true, defaultPort: 25565, proto: 'tcp', stop: 'stop', installer: installFabric, startup: { linux: 'java -Xms128M -Xmx{{MEMORY}}M -jar server.jar nogui', win32: 'java -Xms128M -Xmx{{MEMORY}}M -jar server.jar nogui' }, variables: [v('Minecraft version', 'VERSION', 'latest', 'latest atau versi khusus seperti 1.21.8.'), v('Memori maksimum (MB)', 'MEMORY', '1024', 'Had RAM untuk Java.')], files: { 'eula.txt': 'eula=true\n' }, config: [{ file: 'server.properties', find: { 'server-port': '{{SERVER_PORT}}', 'server-ip': '{{SERVER_IP_PROP}}' } }] },
  velocity: { id: 'velocity', name: 'Velocity', icon: '', image: 'eclipse-temurin:25-jre', description: 'Minecraft proxy server untuk menyambungkan beberapa server.', minecraft: true, defaultPort: 25577, proto: 'tcp', stop: 'end', installer: opts => installPaperMC({ ...opts, project: 'velocity' }), startup: { linux: 'java -Xms128M -Xmx{{MEMORY}}M -jar server.jar', win32: 'java -Xms128M -Xmx{{MEMORY}}M -jar server.jar' }, variables: [v('Minecraft version', 'VERSION', 'latest', 'latest atau versi khusus seperti 1.21.8.'), v('Memori maksimum (MB)', 'MEMORY', '1024', 'Had RAM untuk Java.')], files: {} },
  bedrock: {
    id: 'bedrock', name: 'Minecraft Bedrock', icon: '', image: 'ghcr.io/parkervcp/yolks:debian',
    description: 'Bedrock Dedicated Server rasmi (Windows/Linux x64). Dimuat turun automatik dari Mojang. Guna UDP.', minecraft: true,
    defaultPort: 19132, proto: 'udp', stop: 'stop', installer: installBedrock,
    platformCheck() {
      if ((WIN || LINUXISH) && process.arch === 'x64') return { ok: true };
      return { ok: false, reason: `Bedrock Dedicated Server hanya untuk x64 Windows/Linux (platform ini: ${process.platform}/${process.arch}).` };
    },
    startup: { linux: 'LD_LIBRARY_PATH=. ./bedrock_server', win32: 'bedrock_server.exe' },
    variables: [
      v('Nama server', 'SERVER_NAME', 'Dedicated Server', 'Nama yang dipaparkan dalam senarai server.'),
      v('Mod permainan', 'GAMEMODE', 'survival', 'Mod permainan lalai.', { options: ['survival', 'creative', 'adventure'] }),
      v('Kesukaran', 'DIFFICULTY', 'easy', 'Tahap kesukaran dunia.', { options: ['peaceful', 'easy', 'normal', 'hard'] }),
      v('Maks pemain', 'MAX_PLAYERS', '10', 'Bilangan pemain maksimum.'),
      v('Nama dunia', 'LEVEL_NAME', 'Bedrock level', 'Nama folder dunia dalam worlds/.'),
      v('Seed dunia', 'LEVEL_SEED', '', 'Kosongkan untuk rawak (hanya berkesan bila dunia baru dicipta).'),
      v('Benarkan cheats', 'ALLOW_CHEATS', 'false', 'Benarkan arahan cheat.', { options: ['false', 'true'] }),
      v('Mod dalam talian (Xbox)', 'ONLINE_MODE', 'true', 'Wajibkan pengesahan akaun Xbox.', { options: ['true', 'false'] }),
      v('Senarai putih (allowlist)', 'ALLOW_LIST', 'false', 'Hanya pemain dalam allowlist.json boleh masuk.', { options: ['false', 'true'] }),
      v('Jarak pandang', 'VIEW_DISTANCE', '32', 'Jarak pandang maksimum (chunk).'),
      v('Kebenaran lalai', 'DEFAULT_PERMISSION', 'member', 'Kebenaran pemain baru.', { options: ['visitor', 'member', 'operator'] }),
      v('Versi', 'VERSION', 'latest', 'latest atau versi tertentu, cth 1.21.120.4. Berkesan bila Reinstall.')
    ],
    files: {},
    config: [{
      file: 'server.properties',
      find: {
        'server-name': '{{SERVER_NAME}}', 'gamemode': '{{GAMEMODE}}', 'difficulty': '{{DIFFICULTY}}', 'max-players': '{{MAX_PLAYERS}}',
        'level-name': '{{LEVEL_NAME}}', 'level-seed': '{{LEVEL_SEED}}', 'allow-cheats': '{{ALLOW_CHEATS}}', 'online-mode': '{{ONLINE_MODE}}',
        'allow-list': '{{ALLOW_LIST}}', 'view-distance': '{{VIEW_DISTANCE}}', 'default-player-permission-level': '{{DEFAULT_PERMISSION}}',
        'server-port': '{{SERVER_PORT}}', 'server-portv6': '{{SERVER_PORTV6}}'
      }
    }]
  },
  nukkit: { id: 'nukkit', name: 'Nukkit', icon: '', image: 'eclipse-temurin:25-jre', description: 'Server Minecraft Bedrock berasaskan Java, dimuat turun dari OpenCollab.', minecraft: true, versionOptions: ['latest'], versionLabel: 'Nukkit build', defaultPort: 19132, proto: 'udp', stop: 'stop', installer: installNukkit, startup: { linux: 'java -Xms128M -Xmx{{MEMORY}}M -jar Nukkit.jar', win32: 'java -Xms128M -Xmx{{MEMORY}}M -jar Nukkit.jar' }, variables: [v('Version', 'VERSION', 'latest', 'Build Nukkit terkini.'), v('Memori maksimum (MB)', 'MEMORY', '1024', 'Had RAM untuk Java.')], files: {}, config: [{ file: 'server.properties', find: { 'server-port': '{{SERVER_PORT}}' } }] },
  pocketmine: { id: 'pocketmine', name: 'PocketMine-MP', icon: '', image: 'ghcr.io/pmmp/pocketmine-mp:latest', description: 'Server Minecraft Bedrock berasaskan PHP dengan runtime rasmi yang dipasang bersama.', minecraft: true, versionOptions: ['latest', 'beta'], versionLabel: 'PocketMine channel', defaultPort: 19132, proto: 'udp', stop: 'stop', installer: installPocketMine, platformCheck() { return (['linux', 'win32'].includes(process.platform) && ['x64', 'x86_64'].includes(process.arch)) ? { ok: true } : { ok: false, reason: 'PocketMine-MP auto-installer hanya menyokong Windows/Linux x64.' }; }, startup: { linux: './bin/php7/bin/php PocketMine-MP.phar --no-wizard', win32: 'bin\\php\\php.exe PocketMine-MP.phar --no-wizard' }, variables: [v('Version channel', 'VERSION', 'latest', 'latest atau beta.'), v('Maks pemain', 'MAX_PLAYERS', '20', 'Bilangan pemain maksimum.')], files: {}, config: [{ file: 'server.properties', find: { 'server-port': '{{SERVER_PORT}}', 'server-portv6': '{{SERVER_PORTV6}}', 'max-players': '{{MAX_PLAYERS}}' } }] },
  custom: {
    id: 'custom', name: 'Custom', icon: '\u2699\uFE0F', image: 'ghcr.io/parkervcp/yolks:debian',
    description: 'Kosong. Tetapkan sendiri start command di tab Startup.',
    defaultPort: 3000, proto: 'tcp', stop: '',
    startup: { linux: 'echo "Tukar start command di tab Startup"', win32: 'echo Tukar start command di tab Startup' },
    variables: [], files: {}
  }
};

const startupFor = egg => egg.startup[WIN ? 'win32' : 'linux'];
const get = id => EGGS[id] || EGGS.custom;
const publicEgg = e => ({
  id: e.id, name: e.name, icon: e.icon, image: e.image, description: e.description, defaultPort: e.defaultPort, proto: e.proto, minecraft: !!e.minecraft, versionOptions: e.versionOptions || null, versionLabel: e.versionLabel || 'Minecraft version',
  stop: e.stop, startup: startupFor(e), variables: e.variables, installs: !!e.installer,
  support: e.platformCheck ? e.platformCheck() : { ok: true }
});
let importedFile = '';
const list = () => Object.values(EGGS).map(publicEgg);
const loadImported = file => {
  importedFile = file;
  let entries = []; try { const data = JSON.parse(fs.readFileSync(file, 'utf8')); entries = Array.isArray(data) ? data : (data.eggs || []); } catch {}
  for (const egg of entries) if (egg && /^[a-z0-9][a-z0-9_-]{1,49}$/.test(egg.id) && !EGGS[egg.id]) EGGS[egg.id] = { ...egg, imported: true };
};
function importEgg(input) {
  let raw = input;
  if (raw && raw.attributes) raw = raw.attributes;
  if (raw && Array.isArray(raw.eggs)) {
    if (raw.eggs.length !== 1) throw new Error('Import one egg JSON at a time');
    raw = raw.eggs[0]; if (raw && raw.attributes) raw = raw.attributes;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Egg JSON must be an object');
  const name = String(raw.name || raw.Name || '').trim().slice(0, 80);
  if (!name) throw new Error('Egg name is required');
  const slug = String(raw.id || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')).toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 50);
  const id = slug || 'imported-egg';
  if (EGGS[id]) throw new Error(`Egg ID "${id}" already exists`);
  const vars = Array.isArray(raw.variables) ? raw.variables : [];
  const variables = vars.map(v => ({
    name: String(v.name || v.label || v.env || v.env_variable || 'Variable').slice(0, 100),
    env: String(v.env || v.env_variable || v.envVariable || '').toUpperCase(),
    default: String(v.default !== undefined ? v.default : (v.default_value !== undefined ? v.default_value : '')),
    desc: String(v.desc || v.description || '').slice(0, 500),
    ...(Array.isArray(v.options) && v.options.length ? { options: v.options.map(x => String(x)) } : {})
  })).filter(v => /^[A-Z_][A-Z0-9_]{0,63}$/.test(v.env));
  const startupRaw = raw.startup || raw.startup_command || '';
  const startup = typeof startupRaw === 'string' ? startupRaw : String(startupRaw.linux || startupRaw.docker || startupRaw.win32 || '');
  if (!startup.trim()) throw new Error('Egg startup command is required');
  const docker = raw.docker_images || raw.dockerImages || {};
  const image = String(raw.image || raw.dockerImage || (typeof docker === 'string' ? docker : Object.values(docker)[0]) || 'node:20-bookworm-slim').slice(0, 200);
  const description = String(raw.description || raw.desc || '').slice(0, 500);
  const minecraft = !!raw.minecraft || /minecraft/i.test(name);
  const configRaw = raw.config && (raw.config.files || raw.config) || {};
  const config = [];
  for (const [file, spec] of Object.entries(configRaw)) {
    if (!spec || typeof spec !== 'object' || !spec.find || typeof spec.find !== 'object') continue;
    const find = Object.fromEntries(Object.entries(spec.find).filter(([k, v]) => /^[A-Za-z0-9_.-]{1,100}$/.test(k) && typeof v === 'string'));
    if (Object.keys(find).length) config.push({ file, find });
  }
  const egg = {
    id, name, icon: String(raw.icon || ''), image, description, minecraft,
    defaultPort: Number(raw.defaultPort) || (minecraft ? (/bedrock/i.test(name) ? 19132 : 25565) : 3000),
    proto: raw.proto === 'udp' || /bedrock/i.test(name) ? 'udp' : 'tcp',
    stop: String(raw.stop || (raw.config && raw.config.stop) || ''),
    startup: { linux: startup, win32: startup }, variables, files: {}, config
  };
  if (importedFile) {
    const current = Object.values(EGGS).filter(e => e.imported);
    current.push({ ...egg, imported: true });
    fs.mkdirSync(path.dirname(importedFile), { recursive: true });
    fs.writeFileSync(importedFile, JSON.stringify(current, null, 2) + '\n');
  }
  egg.imported = true; EGGS[id] = egg;
  return publicEgg(egg);
}

module.exports = { get, list, startupFor, publicEgg, EGGS, loadImported, importEgg };
