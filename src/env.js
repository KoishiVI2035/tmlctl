import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const TML_APPID = '1281930';

/**
 * Resolve runtime paths and persistent settings for a tModLoader server instance.
 * Accepts explicit overrides so library consumers can manage multiple directories cleanly.
 */
export function createContext(overrides = {}) {
  const tmodDir = path.resolve(overrides.tmodDir || process.env.TMOD_DIR || '/opt/tmod');
  const service = overrides.service || process.env.TML_SERVICE || process.env.PANEL_SERVICE || 'tmodloader';
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(service)) {
    throw new Error(`Invalid systemd service name: ${service}`);
  }

  const configPath = path.resolve(
    overrides.configPath || process.env.TMLCTL_CONFIG || path.join(tmodDir, '.tmlctl.json'),
  );
  const installedPath = path.join(tmodDir, 'installed.json');

  const loadSettings = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  };

  const saveSettings = (next) => {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  };

  const initial = loadSettings();
  const regionRaw = overrides.region || process.env.TML_REGION || process.env.PANEL_REGION || initial.region || 'intl';
  const region = regionRaw === 'cn' ? 'cn' : 'intl';

  const steamApiBase =
    overrides.steamApiBase ||
    process.env.STEAM_API_BASE ||
    (region === 'cn' ? 'http://api.steampowered.com' : 'https://api.steampowered.com');

  const worldBackupKeep = Math.max(
    1,
    parseInt(String(overrides.worldBackupKeep ?? process.env.WORLD_BACKUP_KEEP ?? '5'), 10) || 5,
  );

  const serverDir = path.join(tmodDir, 'server');
  const workshopRoot = path.join(serverDir, 'steamapps', 'workshop');

  return {
    tmodDir,
    service,
    region,
    steamApiBase: steamApiBase.replace(/\/+$/, ''),
    steamcmd: overrides.steamcmd || process.env.STEAMCMD || '/opt/steamcmd/steamcmd.sh',
    ghProxy: (overrides.ghProxy ?? process.env.TML_GH_PROXY ?? initial.ghProxy ?? '').replace(/\/+$/, ''),
    steamApiKey: overrides.steamApiKey ?? process.env.STEAM_API_KEY ?? initial.steamApiKey ?? '',
    worldBackupKeep,
    configPath,
    installedPath,
    serverDir,
    serverConfigPath: path.join(tmodDir, 'serverconfig.txt'),
    worldsDir: path.join(tmodDir, 'Worlds'),
    modsDir: path.join(tmodDir, 'Mods'),
    enabledJsonPath: path.join(tmodDir, 'Mods', 'enabled.json'),
    worldBackupsDir: path.join(tmodDir, '.worldbackups'),
    modVersionsDir: path.join(tmodDir, '.modversions'),
    workshopDir: path.join(workshopRoot, 'content', TML_APPID),
    acfPath: path.join(workshopRoot, `appworkshop_${TML_APPID}.acf`),
    verFile: path.join(serverDir, '.ver'),
    startScriptPath: path.join(tmodDir, 'tmlctl-start.sh'),
    consoleFifoPath: path.join(tmodDir, '.console.in'),
    unitPath: `/etc/systemd/system/${service}.service`,
    loadSettings,
    saveSettings,
    loadInstalled() {
      try {
        const raw = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      } catch {
        return {};
      }
    },
    saveInstalled(map) {
      fs.mkdirSync(path.dirname(installedPath), { recursive: true });
      fs.writeFileSync(installedPath, JSON.stringify(map, null, 2) + '\n');
    },
    loadPins() {
      const s = loadSettings();
      return s.pins && typeof s.pins === 'object' ? { ...s.pins } : {};
    },
    savePins(pins) {
      const s = loadSettings();
      s.pins = pins;
      saveSettings(s);
    },
  };
}

/**
 * Reject path traversal segments and path separators in user-supplied identifiers.
 */
export function noTraverse(segment) {
  if (typeof segment !== 'string' || !segment || segment.includes('\0')) return false;
  if (segment.includes('/') || segment.includes('\\')) return false;
  return segment !== '.' && segment !== '..';
}

/**
 * Numeric dotted version comparator (e.g. "2026.4.1" vs "2026.10.0").
 */
export function verCmp(a, b) {
  const pa = String(a || '').split('.').map(Number);
  const pb = String(b || '').split('.').map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/**
 * Strip leading "v" from GitHub release tags for numeric comparison.
 */
export function normVer(v) {
  return String(v || '').replace(/^v/i, '');
}

/**
 * Promise wrapper around child_process.execFile (argument array only, no shell).
 */
export function execP(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, opts, (error, stdout, stderr) => {
      resolve({ error, out: stdout || '', err: stderr || '' });
    });
  });
}
