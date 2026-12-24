/* Drix Panel - Administration UI (dimuat bersama index.html; berkongsi fungsi global) */
let AR = { page: 'overview' };

function aParse() {
  const h = location.hash.replace(/^#\/?/, '').split('/');
  if (h[0] === 'servers') { if (h[1] === 'new') return { page: 'server-form', id: null }; if (h[1]) return { page: 'server-form', id: h[1] }; return { page: 'servers' }; }
  if (h[0] === 'users') return { page: 'users' };
  if (h[0] === 'smtp') return { page: 'smtp' };
  if (h[0] === 'eggs') return { page: 'eggs' };
  if (h[0] === 'nodes') return { page: 'nodes' };
  if (h[0] === 'language') return { page: 'language' };
  return { page: 'overview' };
}
function aRoute() {
  R = { page: 'admin' }; AR = aParse(); closeStream();
  const nav = AR.page === 'server-form' ? 'servers' : AR.page;
  document.querySelectorAll('.navlinks a').forEach(a => a.classList.toggle('on', a.dataset.nav === nav));
  ({ overview: aOverview, servers: aServers, 'server-form': aServerForm, users: aUsers, smtp: aSmtp, eggs: aEggs, nodes: aNodes, language: aLanguage })[AR.page]();
}
const aLimit = (v, unit) => (v ? v + (unit || '') : '∞');


/* ---------- SMTP ---------- */
async function aSmtp() {
  let d; try { d = await api('/admin/smtp'); } catch (e) { return fail(e); }
  $('#view').innerHTML = '<div class="page"><div class="phead"><div><h1>SMTP</h1><div class="mut">Email settings for password reset links</div></div></div><div class="card pad" style="max-width:700px"><div class="fgrid">' +
    '<div><label style="margin-top:0">SMTP host</label><input id="smtp-host" value="' + esc(d.host) + '" placeholder="smtp.example.com"></div>' +
    '<div><label style="margin-top:0">Port</label><input id="smtp-port" type="number" min="1" max="65535" value="' + esc(d.port) + '"></div>' +
    '<div><label>Security</label><select id="smtp-mode"><option value="starttls">STARTTLS (ports 587)</option><option value="ssl">SSL/TLS (ports 465)</option><option value="none">No encryption</option></select></div>' +
    '<div><label>Username</label><input id="smtp-user" value="' + esc(d.username) + '" autocomplete="off"></div>' +
    '<div><label>SMTP password</label><input id="smtp-pass" type="password" autocomplete="new-password" placeholder="' + (d.passwordSet ? 'Already saved; leave blank to keep' : 'Password or app password') + '"></div>' +
    '<div><label>Sender name</label><input id="smtp-fromname" value="' + esc(d.fromName) + '" placeholder="Drix Panel"></div>' +
    '<div><label>Sender email</label><input id="smtp-from" type="email" value="' + esc(d.from) + '" placeholder="panel@example.com"></div>' +
    '<div><label>Public panel URL</label><input id="smtp-url" type="url" value="' + esc(d.publicUrl) + '" placeholder="https://panel.example.com"></div>' +
    '<div><label>Test recipient email</label><input id="smtp-testto" type="email" value="' + esc(me.email) + '" placeholder="your real email address"></div></div>' +
    '<label class="chk"><input id="smtp-clear" type="checkbox"> Remove the saved SMTP password</label>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:18px"><button class="btn primary" onclick="saveSmtp()">Save SMTP</button><button class="btn" onclick="testSmtp()">Send test email</button></div>' +
    '<div class="hint" style="margin:14px 0 0">Enter a URL users can access from their email. Reset links are valid for 20 minutes and can only be used once.</div></div></div>';
  $('#smtp-mode').value = d.mode;
}
async function saveSmtp() {
  const body = { host: $('#smtp-host').value.trim(), port: $('#smtp-port').value, mode: $('#smtp-mode').value, username: $('#smtp-user').value.trim(), password: $('#smtp-pass').value, clearPassword: $('#smtp-clear').checked, fromName: $('#smtp-fromname').value.trim(), from: $('#smtp-from').value.trim(), publicUrl: $('#smtp-url').value.trim() };
  try { await post('/admin/smtp', body); toast('SMTP settings saved'); aSmtp(); } catch (e) { fail(e); }
}
async function testSmtp() {
  const to = $('#smtp-testto').value.trim(); if (!to) return toast('Enter a test recipient email', 'bad');
  try { await post('/admin/smtp/test', { to }); toast('Test email sent to ' + to); } catch (e) { fail(e); }
}

/* ---------- egg import ---------- */
async function aEggs() {
  $('#view').innerHTML = `<div class="page"><div class="phead"><div><h1>Eggs</h1><div class="mut">Import a server egg from a JSON file</div></div></div><section class="card pad" style="max-width:760px"><h3>Import egg JSON</h3><div class="hint">Supports Pterodactyl egg exports and Drix Panel egg JSON. Imported eggs become available when creating a server.</div><label for="egg-json" style="margin-top:14px">Egg file (.json)</label><input id="egg-json" type="file" accept=".json,application/json"><label for="egg-import-name">Egg name</label><input id="egg-import-name" maxlength="80" placeholder="Name shown in server creation"><div style="margin-top:14px"><button id="egg-import" class="btn primary" onclick="importEggFile()">Import egg</button></div><div id="egg-import-result" class="hint" style="margin-top:12px"></div></section><section class="card" style="margin-top:14px"><div id="egg-list" class="nofile">Loading eggs…</div></section></div>`;
  $('#egg-json').onchange = async () => { const f = $('#egg-json').files && $('#egg-json').files[0]; if (!f) return; try { let data = JSON.parse(await f.text()); if (data.attributes) data = data.attributes; if (Array.isArray(data.eggs) && data.eggs[0]) data = data.eggs[0].attributes || data.eggs[0]; if (!$('#egg-import-name').value.trim()) $('#egg-import-name').value = String(data.name || ''); } catch {} };
  try { const eggs = await api('/eggs'); $('#egg-list').innerHTML = eggs.map(e => `<div class="ar"><div><b>${esc(e.name)}</b><div class="mut" style="font-size:12px">${esc(e.id)} · ${esc(e.description || '')}</div></div><code>${esc(e.image)}</code><span>${esc(e.proto.toUpperCase())} · port ${esc(e.defaultPort)}</span><span>${e.installs ? 'Installer available' : 'Manual install'}</span></div>`).join(''); }
  catch (e) { $('#egg-list').textContent = e.message; }
}
async function importEggFile() {
  const input = $('#egg-json'), result = $('#egg-import-result'), file = input.files && input.files[0];
  if (!file) { result.textContent = 'Choose a .json egg file first.'; return; }
  if (file.size > 1_500_000) { result.textContent = 'Egg JSON is too large (maximum 1.5 MB).'; return; }
  try {
    const egg = JSON.parse(await file.text());
    const eggName = $('#egg-import-name').value.trim();
    if (eggName) egg.name = eggName;
    const saved = await post('/admin/eggs/import', { egg });
    result.textContent = `Imported ${saved.name} (${saved.id}). It is now available in server creation.`;
    toast('Egg imported'); aEggs();
  } catch (e) { result.textContent = e.message; }
}

/* ---------- overview ---------- */
async function aOverview() {
  $('#view').innerHTML = `<div class="page"><div class="phead"><div><h1>Overview</h1><div class="mut">Panel overview</div></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap"><a class="btn primary" href="#/servers/new">+ Create server</a><button class="btn" onclick="newUser()">+ Create account</button></div></div>
    <div id="pubnote"></div><div class="ustat" id="ov"></div></div>`;
  let d; try { d = await api('/admin/overview'); } catch (e) { return fail(e); }
  const used = (d.system.total - d.system.free) / d.system.total * 100;
  $('#ov').innerHTML = [
    ['Server', d.servers, `${d.running} running`],
    ['Accounts', d.users, `${d.admins} admins`],
    ['System CPU', Math.min(100, d.system.load / d.system.cpus * 100).toFixed(0) + '%', `${d.system.cpus} core · ${d.system.host}`],
    ['System RAM', used.toFixed(0) + '%', `${fmt(d.system.total - d.system.free)} / ${fmt(d.system.total)}`],
    ['IP', d.publicIp || (d.lan[0] || '-'), d.publicIp ? 'Public IP' + (d.lan[0] ? ' · LAN ' + d.lan[0] : '') : 'LAN'],
    ['Docker', d.docker && d.docker.available ? 'v' + d.docker.version : (d.docker && d.docker.available === false ? 'None' : '—'), d.docker && d.docker.available ? 'available' : ((d.docker && d.docker.error) || 'not checked')],
    ['Platform', d.system.platform, d.system.arch]
  ].map(([k, v, sub], i) => `<div class="card pad fade" style="--d:${i * .04}s"><div class="sl">${k}</div><div class="big">${esc(v)}</div><div class="mut" style="font-size:12px">${esc(sub)}</div></div>`).join('');
  if (d.tunnel) {
    const adminUrl = d.tunnel.url + '/administration';
    $('#pubnote').innerHTML = `<div class="note g"><div>🌐 <b>Public link</b></div>
      <div class="pubrow"><span class="mut">User:</span> <code>${esc(d.tunnel.url)}</code><button class="btn sm" onclick="copy('${esc(d.tunnel.url)}')">Copy</button></div>
      <div class="pubrow"><span class="mut">Admin:</span> <code>${esc(adminUrl)}</code><button class="btn sm" onclick="copy('${esc(adminUrl)}')">Copy</button></div>
      ${d.tunnel.provider === 'localtunnel' ? `<div style="font-size:12px;opacity:.85">First-time visitors see "Tunnel Password"${d.tunnel.password ? `: <code>${esc(d.tunnel.password)}</code>` : ''}.</div>` : ''}</div>`;
  }
}

/* ---------- nodes ---------- */
async function aNodes() {
  $('#view').innerHTML = `<div class="page"><div class="phead"><div><h1>Nodes</h1><div class="mut">Compute hosts managed by this panel</div></div></div><div id="node-view" class="nofile">Loading node information…</div></div>`;
  try {
    const [sys, overview, servers] = await Promise.all([api('/system'), api('/admin/overview'), api('/servers')]);
    const running = servers.filter(s => s.status === 'running').length;
    $('#node-view').innerHTML = `<section class="card pad" style="margin-bottom:14px"><div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap"><div><div class="mut" style="font-size:12px">LOCAL NODE</div><h2 style="margin:2px 0">${esc(sys.host)}</h2><div class="hint">${esc(sys.platform)} / ${esc(sys.arch)} · Node.js panel host</div></div><span class="pill running"><i class="dot running"></i>Online</span></div><div class="ustat" style="margin-top:16px"><div class="card pad"><div class="sl">CPU</div><div class="big">${sys.cpus}</div><div class="mut">${esc(sys.load.toFixed(2))} load average</div></div><div class="card pad"><div class="sl">Memory</div><div class="big">${fmt(sys.total - sys.free)}</div><div class="mut">used of ${fmt(sys.total)}</div></div><div class="card pad"><div class="sl">Servers</div><div class="big">${servers.length}</div><div class="mut">${running} running</div></div><div class="card pad"><div class="sl">Docker</div><div class="big">${overview.docker && overview.docker.available ? 'Available' : 'Unavailable'}</div><div class="mut">${esc(overview.docker && overview.docker.version ? 'v' + overview.docker.version : (overview.docker && overview.docker.error) || 'No Docker runtime detected')}</div></div></div></section><section class="card"><div class="phead" style="padding:14px 16px 0"><div><h3>Servers on this node</h3><div class="mut">All current servers run on the local panel host.</div></div></div>${servers.length ? servers.map(s => `<div class="card pad" style="margin:10px;display:flex;align-items:center;gap:12px;flex-wrap:wrap"><div style="flex:1;min-width:180px"><b>${esc(s.name)}</b><div class="mut" style="font-size:12px">${esc(s.eggName)} · ${esc(s.ownerEmail)}</div></div><code>${esc(addrOf(s))}</code><span class="pill ${s.status}"><i class="dot ${s.status}"></i>${esc(s.status)}</span><a class="btn sm" href="#/servers/${s.id}">Manage</a></div>`).join('') : '<div class="nofile">No servers assigned to this node yet.</div>'}</section><div class="hint" style="margin-top:12px">Remote nodes are not connected in this panel build. This view shows the machine that runs Drix Panel.</div>`;
  } catch (e) { $('#node-view').textContent = e.message; }
}

/* ---------- servers ---------- */
async function aServers() {
  $('#view').innerHTML = `<div class="page"><div class="phead"><div><h1>Servers</h1><div class="mut" id="sn"></div></div><a class="btn primary" href="#/servers/new">+ Create server</a></div><div class="admin-tools"><input id="s-search" type="search" placeholder="Search name, owner, or egg…" aria-label="Search servers"><select id="s-status" aria-label="Filter by status"><option value="">All status</option><option value="running">Running</option><option value="offline">Offline</option><option value="installing">Installing</option><option value="stopping">Stopping</option></select></div><div class="card" id="tbl"><div class="nofile">Loading...</div></div></div>`;
  let list; try { list = await api('/servers'); } catch (e) { return fail(e); }
  if (AR.page !== 'servers') return;
  $('#sn').textContent = list.length + ' server';
  $('#tbl').innerHTML = list.length ? `<div class="ar h"><span>Server</span><span>Owner</span><span>Address</span><span>Limits (RAM · CPU · Disk)</span><span>Status</span><span></span></div>` +
    list.map(s => `<div class="ar"><div><b>${esc(s.name)}</b> <span class="badge g">${esc(s.eggName)}</span><div class="mut" style="font-size:12px">${esc(s.description || '')}</div></div>
      <span style="word-break:break-all">${esc(s.ownerEmail)}</span><code>${esc(addrOf(s))}</code>
      <span class="mut" style="font-size:12px">${aLimit(s.limits.ram, ' MB')} · ${aLimit(s.limits.cpu, '%')} · ${aLimit(s.limits.disk, ' MB')}<br>ports ${aLimit(s.portLimit)} · backups ${aLimit(s.backupLimit)}</span>
      <span class="pill ${s.status}"><i class="dot ${s.status}"></i>${s.status}</span>
      <div style="display:flex;gap:6px;flex-wrap:wrap"><a class="btn sm" href="/#/server/${s.id}/console" target="_blank">Open</a><a class="btn sm" href="#/servers/${s.id}">Edit</a><button class="btn sm danger" onclick="aDelServer('${s.id}')">Delete</button></div></div>`).join('')
    : `<div class="nofile">No servers yet. <a href="#/servers/new" style="color:var(--g)">Create your first server</a>.</div>`;
  const filterServers = () => {
    const q = ($('#s-search').value || '').trim().toLowerCase(), status = $('#s-status').value; let shown = 0;
    document.querySelectorAll('#tbl .ar:not(.h)').forEach(row => { const ok = (!q || row.textContent.toLowerCase().includes(q)) && (!status || !!row.querySelector('.pill.' + status)); row.style.display = ok ? "" : "none"; if (ok) shown++; });
    $('#sn').textContent = (q || status ? shown + ' matches · ' : '') + list.length + ' server';
  };
  $('#s-search').oninput = filterServers; $('#s-status').onchange = filterServers;
}
async function aDelServer(id) {
  if (!await sure('Delete server?', 'All server files and backups will be permanently deleted.')) return;
  try { await del('/servers/' + id); toast('Server deleted'); aServers(); } catch (e) { fail(e); }
}

/* ---------- create / edit server ---------- */
async function aServerForm() {
  const id = AR.id;
  let users = [], ex = null;
  try { users = await api('/admin/users'); if (id) ex = await api('/servers/' + id); } catch (e) { return fail(e); }
  if (!eggs.length) { try { eggs = await api('/eggs'); } catch {} }
  const ips = ['0.0.0.0', '127.0.0.1', ...((net && net.lan) || [])];
  const formEggs = ex ? eggs : eggs.filter(e => e.id !== 'custom');
  $('#view').innerHTML = `<div class="page"><div class="phead"><h1>${ex ? 'Edit server' : 'Create server'}</h1><a class="btn" href="#/servers">← Back</a></div>
    <div class="card pad fade"><h3>General</h3><div class="fgrid">
      <div><label style="margin-top:0">Egg</label><select id="f-egg" ${ex ? 'disabled' : ''}>${formEggs.map(e => `<option value="${e.id}">${esc(e.icon + ' ' + e.name)}</option>`).join('')}</select><div class="mut" id="f-eggd" style="font-size:12px;margin-top:4px"></div></div>
      <div><label style="margin-top:0">Owner (user account)</label><select id="f-owner">${users.map(u => `<option value="${u.id}">${esc(u.email)}${u.role === 'admin' ? ' (admin)' : ''}</option>`).join('')}</select></div>
      <div><label>Server name</label><input id="f-name" maxlength="60" placeholder="e.g. survival-bedrock"></div>
      <div><label>Description</label><input id="f-desc" maxlength="200" placeholder="optional"></div></div></div>
    <div class="card pad fade" style="margin-top:14px;--d:.05s"><h3>Network</h3><div class="fgrid">
      <div><label style="margin-top:0">IP</label><select id="f-ip" ${ex ? 'disabled' : ''}><option value="">Auto (use IP 0.0.0.0 = all interfaces)</option>${ips.map(i => `<option value="${i}">${i}</option>`).join('')}</select></div>
      <div><label style="margin-top:0">Port</label><input id="f-port" type="number" min="1" max="65535" placeholder="blank = auto" ${ex ? 'disabled' : ''}></div></div>
      ${ex ? '<div class="hint" style="margin:10px 0 0">IP and ports are managed from the server Network tab (open the server).</div>' : ''}</div>
    <div class="card pad fade" style="margin-top:14px;--d:.1s"><h3>Resource limits</h3><div class="hint">0 or blank = unlimited. Exceeding the RAM limit stops the process; CPU is limited (100 = 1 core); disk blocks writes/uploads when full.</div>
      <div class="fgrid"><div><label style="margin-top:0">RAM (MB)</label><input id="f-ram" type="number" min="0" placeholder="e.g. 1024"></div>
      <div><label style="margin-top:0">CPU (%)</label><input id="f-cpu" type="number" min="0" placeholder="e.g. 100"></div>
      <div><label>Disk (MB)</label><input id="f-disk" type="number" min="0" placeholder="e.g. 5120"></div></div></div>
    <div class="card pad fade" style="margin-top:14px;--d:.15s"><h3>Feature limits</h3><div class="fgrid">
      <div><label style="margin-top:0">Port limit (number of allocations)</label><input id="f-plim" type="number" min="0" placeholder="default 3"></div>
      <div><label style="margin-top:0">Backup limit</label><input id="f-blim" type="number" min="0" placeholder="default 5"></div></div></div>
    <div class="card pad fade" style="margin-top:14px;--d:.18s"><h3>🐳 Mod Docker</h3><label class="chk" style="margin-top:0"><input type="checkbox" id="f-dk"> Run in Docker (isolated; RAM/CPU limits enforced by Docker)</label>
      <label>Docker image (blank = egg default)</label><input id="f-dkimg" spellcheck="false" placeholder="egg default"><div class="note" id="f-dkst" style="margin:12px 0 0">Checking Docker...</div></div>
    ${ex ? `<div class="card pad fade" style="margin-top:14px"><h3>Startup (admins only)</h3><label style="margin-top:0">Startup command</label><textarea id="f-cmd" rows="2" spellcheck="false" style="font-family:ui-monospace,monospace"></textarea><label>Stop command</label><input id="f-stop"></div>` : ''}
    <div class="card pad fade" style="margin-top:14px;--d:.2s"><h3>Egg configuration</h3><div id="f-vars" class="vgrid" style="margin-top:0"></div></div>
    <div style="margin:18px 0 50px;display:flex;gap:8px"><button class="btn primary" id="f-save">${ex ? 'Save changes' : 'Create server'}</button><a class="btn" href="#/servers">Cancel</a></div></div>`;

  const eggSel = $('#f-egg');
  const drawVars = () => {
    const egg = formEggs.find(e => e.id === (ex ? ex.egg : eggSel.value)) || formEggs[0];
    $('#f-eggd').textContent = egg.description + (egg.supports && !egg.support.ok ? ' ⚠ ' + egg.support.reason : '');
    const cur = ex ? Object.fromEntries(ex.variables.map(v => [v.env, v.value])) : {};
    $('#f-vars').innerHTML = egg.variables.length ? egg.variables.map(v => `<div class="var"><h4><span>${esc(v.name)}</span><code>{{${v.env}}}</code></h4><p>${esc(v.desc)}</p>
      ${v.options ? `<select data-env="${v.env}">${v.options.map(o => `<option${(cur[v.env] !== undefined ? cur[v.env] : v.default) === o ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>` : `<input data-env="${v.env}" value="${esc(cur[v.env] !== undefined ? cur[v.env] : v.default)}">`}</div>`).join('')
      : '<div class="mut">This egg has no variables.</div>';
  };
  if (ex) {
    eggSel.value = ex.egg; $('#f-owner').value = ex.owner; $('#f-name').value = ex.name; $('#f-desc').value = ex.description || '';
    $('#f-ip').value = ex.address && ex.address.ip !== '0.0.0.0' ? ex.address.ip : ''; $('#f-port').value = ex.address ? ex.address.port : '';
    $('#f-ram').value = ex.limits.ram || ''; $('#f-cpu').value = ex.limits.cpu || ''; $('#f-disk').value = ex.limits.disk || '';
    $('#f-plim').value = ex.portLimit; $('#f-blim').value = ex.backupLimit; $('#f-cmd').value = ex.cmd; $('#f-stop').value = ex.stopCmd;
    $('#f-dk').checked = !!ex.docker.enabled; $('#f-dkimg').value = ex.docker.image || '';
  } else if (me) { $('#f-owner').value = (users.find(u => u.role !== 'admin') || users.find(u => u.id === me.id) || users[0]).id; }
  drawVars(); eggSel.onchange = () => { drawVars(); const e = formEggs.find(x => x.id === eggSel.value); if (e) $('#f-dkimg').placeholder = e.image; };
  { const e0 = formEggs.find(x => x.id === (ex ? ex.egg : eggSel.value)) || formEggs[0]; if (e0) $('#f-dkimg').placeholder = e0.image; }
  api('/docker').then(d => { const n = $('#f-dkst'); if (!n) return; n.className = 'note' + (d.available ? ' g' : ' w'); n.textContent = d.available ? `Docker ${d.version} available.` : `Docker unavailable: ${d.error}`; }).catch(() => {});

  $('#f-save').onclick = async () => {
    const env = {}; document.querySelectorAll('#f-vars [data-env]').forEach(i => { env[i.dataset.env] = i.value; });
    const body = { name: $('#f-name').value.trim(), description: $('#f-desc').value, owner: $('#f-owner').value, env, portLimit: $('#f-plim').value, backupLimit: $('#f-blim').value, docker: { enabled: $('#f-dk').checked, image: $('#f-dkimg').value.trim() } };
    if (!body.name) return toast('Server name is required', 'bad');
    const lim = { ram: $('#f-ram').value, cpu: $('#f-cpu').value, disk: $('#f-disk').value };
    $('#f-save').disabled = true;
    try {
      if (ex) { await patch('/servers/' + ex.id, { ...body, limits: lim, cmd: $('#f-cmd').value, stopCmd: $('#f-stop').value }); toast('Server updated. Restart the server to use the new configuration.'); }
      else { await post('/servers', { ...body, ...lim, egg: eggSel.value, ip: $('#f-ip').value, port: $('#f-port').value }); toast('Server created'); }
      location.hash = '#/servers';
    } catch (e) { fail(e); $('#f-save').disabled = false; }
  };
}

/* ---------- accounts ---------- */
async function aUsers() {
  $('#view').innerHTML = `<div class="page"><div class="phead"><div><h1>Accounts</h1><div class="mut" id="un"></div></div><button class="btn primary" onclick="newUser()">+ Create account</button></div><div class="admin-tools"><input id="u-search" type="search" placeholder="Search email address…" aria-label="Search accounts"><select id="u-role-filter" aria-label="Filter by role"><option value="">All roles</option><option value="admin">Admin</option><option value="user">User</option></select></div><div class="card" id="utbl"><div class="nofile">Loading...</div></div></div>`;
  let list; try { list = await api('/admin/users'); } catch (e) { return fail(e); }
  if (AR.page !== 'users') return;
  window._users = list;
  $('#un').textContent = list.length + ' accounts';
  $('#utbl').innerHTML = `<div class="ar h ar4"><span>Email</span><span>Role</span><span>Server</span><span>Created</span><span></span></div>` +
    list.map(u => `<div class="ar ar4"><b style="word-break:break-all">${esc(u.email)}${me && u.id === me.id ? ' <span class="badge b">you</span>' : ''}</b>
      <span><span class="badge ${u.role === 'admin' ? 'w' : 'g'}">${u.role === 'admin' ? 'Admin' : 'User'}</span></span><span>${u.servers}</span><span class="mut" style="font-size:12px">${when(u.created)}</span>
      <div style="display:flex;gap:6px"><button class="btn sm" onclick="editUser('${u.id}')">Edit</button><button class="btn sm danger" onclick="delUser('${u.id}')" ${me && u.id === me.id ? 'disabled' : ''}>Delete</button></div></div>`).join('');
  const filterUsers = () => {
    const q = ($('#u-search').value || '').trim().toLowerCase(), role = $('#u-role-filter').value; let shown = 0;
    document.querySelectorAll('#utbl .ar:not(.h)').forEach(row => { const email = row.querySelector('b').textContent.toLowerCase(), admin = !!row.querySelector('.badge.w'); const ok = (!q || email.includes(q)) && (!role || (admin ? 'admin' : 'user') === role); row.hidden = !ok; if (ok) shown++; });
    $('#un').textContent = (q || role ? shown + ' matches · ' : '') + list.length + ' accounts';
  };
  $('#u-search').oninput = filterUsers; $('#u-role-filter').onchange = filterUsers;
}
const genPass = () => { const c = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; const a = new Uint32Array(12); (window.crypto || {}).getRandomValues ? window.crypto.getRandomValues(a) : a.forEach((_, i) => { a[i] = Math.floor(Math.random() * 1e9); }); for (const n of a) s += c[n % c.length]; return s; };
async function newUser() {
  const v = await modal({
    title: 'Create account', ok: 'Create',
    body: `<label>User email</label><input id="u-email" type="email" placeholder="name@example.com" autocomplete="off">
      <label>User password (at least 8 characters)</label><div style="display:flex;gap:8px"><input id="u-pass" type="text" autocomplete="off" spellcheck="false"><button type="button" class="btn" id="u-gen">Generate</button></div>
      <label>Role</label><select id="u-role"><option value="user">Regular user</option><option value="admin">Admin</option></select>`,
    onOpen(ov) { ov.querySelector('#u-gen').onclick = () => { ov.querySelector('#u-pass').value = genPass(); }; },
    collect(ov) {
      const email = ov.querySelector('#u-email').value.trim(), password = ov.querySelector('#u-pass').value;
      if (!email) { toast('Email is required', 'bad'); return; }
      if (password.length < 8) { toast('Password must be at least 8 characters', 'bad'); return; }
      return { email, password, role: ov.querySelector('#u-role').value };
    }
  });
  if (!v) return;
  try { await post('/admin/users', v); toast('Account created: ' + v.email); if (AR.page === 'users') aUsers(); } catch (e) { fail(e); }
}
async function editUser(id) {
  const u = (window._users || []).find(x => x.id === id); if (!u) return;
  const v = await modal({
    title: 'Edit account', ok: 'Save',
    body: `<label>Email</label><input id="u-email" type="email" value="${esc(u.email)}"><label>New password (leave blank to keep current)</label><div style="display:flex;gap:8px"><input id="u-pass" type="text" autocomplete="off" spellcheck="false"><button type="button" class="btn" id="u-gen">Generate</button></div>
      <label>Role</label><select id="u-role"><option value="user"${u.role === 'user' ? ' selected' : ''}>Regular user</option><option value="admin"${u.role === 'admin' ? ' selected' : ''}>Admin</option></select>`,
    onOpen(ov) { ov.querySelector('#u-gen').onclick = () => { ov.querySelector('#u-pass').value = genPass(); }; },
    collect(ov) {
      const b = { email: ov.querySelector('#u-email').value.trim(), role: ov.querySelector('#u-role').value }, p = ov.querySelector('#u-pass').value;
      if (p) { if (p.length < 8) { toast('Password must be at least 8 characters', 'bad'); return; } b.password = p; }
      return b;
    }
  });
  if (!v) return;
  try { await patch('/admin/users/' + id, v); toast('Account updated'); aUsers(); } catch (e) { fail(e); }
}
async function delUser(id) {
  const u = (window._users || []).find(x => x.id === id); if (!u) return;
  if (!await sure('Delete account?', u.email + ' will be deleted and logged out.')) return;
  try { await del('/admin/users/' + id); toast('Account deleted'); aUsers(); } catch (e) { fail(e); }
}

const PANEL_LANGUAGES = 'aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu'.split(' ');
async function aLanguage() {
  let current; try { current = (await api('/admin/language')).language || 'en'; } catch (e) { return fail(e); }
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  const options = ['ms', ...PANEL_LANGUAGES.filter(x => x !== 'ms')].map(code => { let name; try { name = new Intl.DisplayNames([code], { type: 'language' }).of(code); } catch {} if (!name || name === code) name = names.of(code) || code; return '<option value="' + esc(code) + '"' + (code === current ? ' selected' : '') + '>' + esc(name) + ' (' + code + ')</option>'; }).join('');
  $('#view').innerHTML = '<div class="page"><div class="phead"><div><h1>Panel language</h1><div class="mut">Choose the default panel language</div></div></div><div class="card pad" style="max-width:640px"><label style="margin-top:0">Language</label><select id="panel-language">' + options + '</select><div class="hint" style="margin-top:10px">This is saved in panel settings and used as the default locale.</div><button class="btn primary" style="margin-top:14px" onclick="saveLanguage()">Save language</button></div></div>';
  document.documentElement.lang = current;
}
async function saveLanguage() { const language = $('#panel-language').value; try { await post('/admin/language', { language }); document.documentElement.lang = language; toast('Panel language saved'); } catch (e) { fail(e); } }
