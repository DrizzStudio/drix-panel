# Drix Panel

Panel server ringan gaya Pterodactyl. Tiada dependency, satu arahan terus siap.
```bash
npx github:DrizzStudio/Drix-panel
```

```bash
node bin/cli.js              # terus bagi LINK AWAM (https) yang boleh dibuka dari mana-mana internet
node bin/cli.js --no-tunnel  # Local/LAN sahaja
npm link && drix-panel       # arahan pendek
```

## Link awam automatik
Setiap kali dijalankan, panel terus mencari cara membuat link awam, tanpa flag dan tanpa pasang apa-apa:
1. `cloudflared` (kalau dipasang): link `*.trycloudflare.com`, paling stabil, tiada halaman tambahan
2. **Tunnel terbina dalam** (tiada pemasangan, hanya Node): link `*.loca.lt` melalui localtunnel. Pelawat kali pertama nampak halaman "Tunnel Password"; password dipaparkan oleh panel (IP awam mesin ini)
3. `ssh` ke localhost.run (kalau ada ssh)

Link dipaparkan di terminal dan di halaman utama panel. Kalau tunnel terputus, panel menyambung semula sendiri. Boleh guna server localtunnel sendiri dengan env `DRIX_LT_SERVER=https://...`.

## Akaun dan Administration
- **Pengguna** buka link utama (`/`) dan log masuk dengan **email + password**. Mereka hanya nampak server milik mereka.
- **Admin** buka `/administration`. Di situ admin:
  - **Cipta server**: egg (+ konfigurasi egg), nama, deskripsi, IP (kosong = IP nombor `0.0.0.0`), port (kosong = auto), RAM (MB), CPU (%), disk (MB), had port, had backup, dan pilih akaun pemilik
  - **Cipta akaun**: email + password (minimum 8 aksara), peranan pengguna atau admin
  - Edit server (had, pemilik, startup), padam server, urus akaun
- Kali pertama dijalankan, panel mencipta akaun admin `admin@drix.local` dan memaparkan password. Guna `--password <baru>` untuk set semula, `--admin-email` untuk email lain (kali pertama sahaja).
- Server sedia ada (versi lama) dipindahkan automatik dan dimiliki admin. Password lama dijadikan password admin.

### Had sumber
| Had | Cara dikuatkuasakan |
|---|---|
| RAM | proses dihentikan jika melebihi had (dua sampel berturut-turut); egg Java diberi `MEMORY` = 80% RAM |
| CPU | dihadkan secara duty-cycle (SIGSTOP/SIGCONT), 100 = 1 core. Linux/Android sahaja, tidak di Windows |
| Disk | tulis fail dan upload ditolak bila penuh |
| Port | pengguna tidak boleh tambah allocation melebihi had (admin tidak terhad) |
| Backup | had dengan rotasi automatik; hanya admin boleh ubah |

Pengguna biasa tidak boleh menukar startup command, had, pemilik, atau memadam server.

## Mod Docker (pengasingan sebenar)
Setiap server boleh dijalankan dalam container Docker. Admin hidupkan di **Settings server > Mod Docker** atau semasa cipta server.

- Folder server dimount ke `/home/container`, container dijalankan sebagai uid:gid pemilik panel (Linux) supaya fail tidak bermasalah kebenaran
- `--cap-drop ALL`, `no-new-privileges`, `--init`, `--pids-limit 1024`
- **RAM** (`--memory`, tanpa swap) dan **CPU** (`--cpus`) dikuatkuasakan oleh Docker sendiri
- Port dipetakan mengikut allocation (utama ikut protokol egg, allocation tambahan TCP+UDP, Bedrock juga port IPv6)
- Statistik CPU/RAM diambil dari `docker stats`
- Image lalai ikut egg (`node:20-bookworm-slim`, `python:3.12-slim`, `eclipse-temurin:21-jre`, `ghcr.io/parkervcp/yolks:debian`), boleh diganti setiap server
- Perlu: Docker dipasang dan daemon berjalan, serta user panel boleh guna Docker. Tidak sesuai untuk Termux/Android.
- Bila panel dimulakan semula, container lama dibuang (sama seperti mod biasa)
- Disk: had disk masih dikuatkuasakan oleh panel (tulis/upload)

> Mod Docker diuji dengan skrip `docker` palsu (pembinaan argumen, kitar hayat start/stop/kill, statistik). Belum diuji terhadap daemon Docker sebenar.

## Tukar Egg
Pemilik server dan admin boleh menukar egg di **Settings server > Tukar Egg** (server mesti dihentikan). Startup command dan variable ditetapkan semula ke nilai lalai egg baharu, fail dikekalkan, fail contoh egg baharu boleh ditambah, dan pemasangan egg (cth Bedrock) boleh dijalankan automatik.

## Pengurus fail
Pilih banyak fail (checkbox), ubah nama, salin, pindah (dengan pemilih folder), zip, ekstrak zip, padam, muat turun (folder dimuat turun sebagai zip), upload dengan bar kemajuan dan seret-lepas, carian dan susun, editor dengan amaran perubahan belum disimpan. Symlink yang keluar dari folder server disekat, fail binari tidak dibuka dalam editor, dan ekstrak zip dilindungi daripada zip-slip dan melebihi had disk.

## Ciri
- **Servers**: banyak server, Start / Stop / Restart / Kill, console live
- **Eggs**: Node.js, Python, Minecraft Java, **Minecraft Bedrock** (auto muat turun dari Mojang), Custom
- **Network**: allocation IP + port (banyak port, port utama, semakan konflik), alamat sambungan (awam/LAN/local)
- **Startup**: startup command dengan `{{VARIABLE}}`, variable bagi setiap egg, pratonton arahan
- **Backups**: zip, kunci, pulihkan, download, had + rotasi automatik, senarai abaikan fail
- **Schedules**: cron (minit jam hari bulan hari-minggu), tugas command / power / backup, tunda, jalankan sekarang
- **Activity**: log setiap tindakan (siapa, apa, IP, bila), per server dan global
- **Files**: browse, edit, upload (seret & lepas), download, padam
- CPU / RAM / Disk / Uptime live bagi setiap server

## Egg Minecraft Bedrock
- Muat turun Bedrock Dedicated Server rasmi (`bedrock_server`) secara automatik, versi `latest` atau tetapkan di variable `VERSION`
- Variable: nama server, gamemode, difficulty, max players, nama dunia, seed, cheats, online mode, allowlist, view distance, permission
- `server.properties` dikemas kini automatik setiap kali Start (termasuk `server-port` dan `server-portv6` dari allocation)
- Backup semasa server hidup guna `save hold` / `save resume`
- Reinstall mengekalkan dunia, `server.properties`, `allowlist.json`, `permissions.json`
- **Hanya untuk Windows x64 dan Linux x64.** Tidak boleh di Termux/Android (ARM)
- Port Bedrock guna **UDP** (lalai 19132), buka port UDP di router/firewall

## Pilihan CLI
| Flag | Fungsi |
|---|---|
| `--port 8080` | port panel (lalai 3000, naik sendiri kalau sibuk) |
| `--host 127.0.0.1` | bind alamat |
| `--password abc` | password sendiri (lalai: auto-generate, disimpan) |
| `--no-tunnel` | jangan buat link awam (Local/LAN sahaja) |

Data: `~/.drix-panel` (tukar dengan env `DRIX_DATA`).

## Keselamatan
Panel **tidak mengasingkan** (tiada container). Server berjalan sebagai user yang menjalankan panel, jadi pengguna yang boleh edit fail dan jalankan egg Node/Python/Custom pada dasarnya boleh menjalankan kod sebagai user tersebut. **Beri akaun hanya kepada orang yang dipercayai.** Jangan run sebagai root. Link awam bermaksud sesiapa yang tahu link boleh sampai ke halaman login. Password dijana rawak (12 aksara), had cubaan login dikenakan, tetapi jangan kongsi link kepada orang yang tak dipercayai.
