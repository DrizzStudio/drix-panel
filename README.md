# Drix Panel

Panel server ringan gaya Pterodactyl. Satu arahan, terus siap, terus dapat link. Tiada dependency.

```bash
npx drix/panel
npx drix/panel --tunnel     # dapat link https awam terus
```

## Ciri
- Cipta / padam banyak server (Node, Python, Minecraft, atau custom command)
- Start / Stop / Restart / Kill
- Console live + hantar command
- Monitor CPU dan RAM live bagi setiap server (Linux/macOS)
- File manager: browse, edit, upload, download, padam
- Login password (auto-generate, disimpan di `~/.drix-panel/config.json`)

## Pilihan
| Flag | Fungsi |
|---|---|
| `--port 8080` | tukar port (default 3000, auto naik kalau sibuk) |
| `--host 127.0.0.1` | bind alamat |
| `--password abc` | guna password sendiri |
| `--tunnel` | link awam via `cloudflared`, atau `ssh` ke localhost.run |

Data disimpan di `~/.drix-panel` (tukar dengan env `DRIX_DATA`).

## Publish supaya `npx DrizzStudio/drix-panel` jalan
1. Push folder ini ke GitHub repo `drix/panel`
2. Sesiapa boleh run: `npx drix/panel` (npx tarik terus dari GitHub)
3. Atau `npm publish` lalu `npx drix-panel`

## Keselamatan
Panel ni jalankan command sebagai user yang start dia. **Jangan run sebagai root**, dan guna password kuat kalau expose ke internet (lebih baik guna `--tunnel` HTTPS atau reverse proxy).
