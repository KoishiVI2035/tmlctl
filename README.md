# tmlctl

Zero-dependency CLI and Node.js ESM library for managing Linux `tModLoader` dedicated servers.

Stripped down from the former `tml-panel` Web UI into a pure terminal tool & importable package: **zero npm dependencies**, native Node.js 20+ ESM, interactive world/mod prompts, offline `.tmod` binary inspection, and rollback-safe upgrades.

## Features

- **Zero dependencies**: pure Node.js 20+ built-ins (`node:fs`, `node:zlib`, `node:readline`, `node:child_process`).
- **Interactive CLI**: pick or create a world on `tmlctl start`, Space-toggle mods on `tmlctl mod toggle`, pick outdated mods on `tmlctl mod update`, and pick backups on `tmlctl world restore`.
- **Steam Workshop mod manager**: install by ID or Workshop URL, recursively resolve hard dependencies from `.tmod` metadata, check updates without an API key, archive/pin versions, and auto-rollback if health check fails.
- **Offline `.tmod` binary parser**: reads `TMOD` headers and `Info` entries (`displayName`, `version`, `author`, `modReferences`) on any OS without launching tModLoader.
- **Rollback-safe engine upgrades**: downloads while online, verifies zip integrity + official GitHub release byte size, backs up the server & world, and auto-rolls back if the game port fails to come up.
- **Script & AI-agent friendly**: `--json` output on query/action commands plus clean ESM library exports (`import { createTmlClient } from 'tmlctl'`).

## Installation

Requires **Node.js >= 20** (and Linux + `systemd` for server lifecycle commands; `mod inspect` works on any OS).

```bash
git clone https://github.com/KoishiVI2035/tml-panel.git
cd tml-panel
npm link
```

## CLI Quick Reference

```bash
# Install tModLoader + systemd unit + steamcmd (add --cn for China mainland mirrors)
sudo tmlctl install --cn

# Start server (opens interactive world picker in TTY, or pass --world)
sudo tmlctl start
sudo tmlctl start --world CalamityRun

# Status, logs & live FIFO console commands
tmlctl status
tmlctl logs -f
sudo tmlctl cmd save

# Mods: list, interactive toggle, install by ID/URL, check & update
tmlctl mod list
tmlctl mod toggle
sudo tmlctl mod add 2824688072
sudo tmlctl mod add "https://steamcommunity.com/sharedfiles/filedetails/?id=2824688072"
tmlctl mod check
sudo tmlctl mod update --restart

# Pin/unpin archived versions & offline .tmod binary inspection
tmlctl mod versions
sudo tmlctl mod pin CalamityMod
tmlctl mod inspect ./Mods/CalamityMod.tmod --json

# Worlds & safe backups
tmlctl world list
tmlctl world select
sudo tmlctl world backup
sudo tmlctl world restore

# Engine upgrade & persistent settings
sudo tmlctl upgrade
tmlctl config set region cn
tmlctl config set steamApiKey <32-hex-key>
```

## Programmatic ESM Usage

```js
import { createTmlClient, readTmodMeta } from 'tmlctl';

const meta = await readTmodMeta('/opt/tmod/Mods/CalamityMod.tmod');
console.log(meta.displayName, meta.version, meta.deps);

const tml = createTmlClient({ tmodDir: '/opt/tmod', region: 'cn' });
const mods = await tml.listMods();
const updates = await tml.checkModUpdates();
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `TMOD_DIR` | `/opt/tmod` | Server root directory (`Worlds/`, `Mods/`, `server/`, `serverconfig.txt`) |
| `TML_SERVICE` | `tmodloader` | Managed `systemd` unit name (also reads legacy `PANEL_SERVICE`) |
| `TML_REGION` | `intl` | `cn` enables China mainland GitHub mirrors & HTTP Steam API fallback |
| `TML_GH_PROXY` | *(empty)* | Custom GitHub reverse proxy prepended to download candidates |
| `STEAM_API_KEY` | *(empty)* | Optional 32-hex Steam Web API key (only needed for `mod search` & auto-resolving dependencies) |
| `STEAMCMD` | `/opt/steamcmd/steamcmd.sh` | Path to `steamcmd.sh` |
| `WORLD_BACKUP_KEEP` | `5` | Rolling `.tar.gz` backups kept per world |

## License

MIT
