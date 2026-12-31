import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { execP, noTraverse } from './env.js';
import { activeWorldFile, readServerConfig } from './server-config.js';

const SERVICE_ACTIONS = new Set(['start', 'stop', 'restart']);

/**
 * Run a whitelisted systemctl action on the managed tModLoader service.
 */
export async function sysctl(ctx, action) {
  const allowed = new Set(['start', 'stop', 'restart', 'enable', 'daemon-reload']);
  if (!allowed.has(action)) {
    throw new Error(`Unsupported systemctl action: ${action}`);
  }
  const args = action === 'daemon-reload' ? ['daemon-reload'] : [action, ctx.service];
  const r = await execP('systemctl', args, { timeout: 120000 });
  if (r.error) {
    throw new Error(`systemctl ${action} failed: ${(r.err || r.error.message || '').trim().slice(0, 500)}`);
  }
}

export async function getStatus(ctx) {
  const r = await execP(
    'systemctl',
    ['show', ctx.service, '-p', 'ActiveState,SubState,ExecMainStartTimestamp,MemoryCurrent'],
    { timeout: 10000 },
  );
  const d = {};
  for (const line of r.out.trim().split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) d[line.slice(0, i)] = line.slice(i + 1);
  }
  return {
    service: ctx.service,
    active: d.ActiveState || 'unknown',
    sub: d.SubState || '',
    since: d.ExecMainStartTimestamp || '',
    memoryBytes: Number(d.MemoryCurrent) || 0,
  };
}

export async function getGamePort(ctx) {
  try {
    const cfg = await readServerConfig(ctx);
    const p = parseInt(String(cfg.port || '').replace(/[^0-9]/g, ''), 10);
    if (p >= 1 && p <= 65535) return p;
  } catch {
    // fallback to default Terraria port
  }
  return 7777;
}

/**
 * Poll systemctl active state and listening game port to verify server health.
 */
export async function healthCheck(ctx, rounds = 15, intervalMs = 4000) {
  const port = await getGamePort(ctx);
  const portRe = new RegExp(`:${port}\\b`);
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const st = await execP('systemctl', ['is-active', ctx.service], { timeout: 10000 });
    const active = st.out.trim();
    if (active === 'failed') return false;
    const ss = await execP('ss', ['-tln'], { timeout: 10000 });
    if (active === 'active' && portRe.test(ss.out)) return true;
  }
  return false;
}

/**
 * Execute start/stop/restart with automatic pre-stop world backup.
 */
export async function serviceAction(ctx, action) {
  if (!SERVICE_ACTIONS.has(action)) {
    throw new Error(`Invalid service action: ${action}`);
  }
  let backedUp = null;
  if (action === 'stop' || action === 'restart') {
    backedUp = await maybeBackupWorld(ctx).catch(() => null);
  }
  await sysctl(ctx, action);
  return { action, backedUp };
}

export async function getLogs(ctx, lines = 120) {
  const n = Math.min(Math.max(parseInt(String(lines), 10) || 120, 10), 2000);
  const r = await execP(
    'journalctl',
    ['-u', ctx.service, '-n', String(n), '--no-pager', '-o', 'short-iso'],
    { timeout: 15000, maxBuffer: 16 * 1024 * 1024 },
  );
  return r.out || (r.error ? r.error.message : '');
}

export function streamLogs(ctx, lines = 60) {
  const n = Math.min(Math.max(parseInt(String(lines), 10) || 60, 10), 500);
  return spawn('journalctl', ['-u', ctx.service, '-f', '-n', String(n), '-o', 'short-iso'], {
    stdio: 'inherit',
  });
}

/**
 * Write an in-game console command to the server's non-blocking FIFO stdin.
 */
export async function sendConsoleCommand(ctx, command) {
  if (typeof command !== 'string' || !command.trim() || command.length > 500 || /[\r\n]/.test(command)) {
    throw new Error('Invalid console command');
  }
  const st = await fsp.stat(ctx.consoleFifoPath).catch(() => null);
  if (!st || !st.isFIFO()) {
    throw new Error(
      `Console FIFO not found at ${ctx.consoleFifoPath}. Run the server via the generated startup script.`,
    );
  }
  try {
    const fh = await fsp.open(ctx.consoleFifoPath, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    try {
      await fh.write(command.trim() + '\n');
    } finally {
      await fh.close();
    }
  } catch (e) {
    if (e && e.code === 'ENXIO') {
      throw new Error('Server is not running (or still starting): FIFO has no active reader.');
    }
    throw e;
  }
}

/**
 * Collect host metrics, disk usage, service state, and established TCP player connections.
 */
export async function getMonitor(ctx) {
  const port = await getGamePort(ctx);
  const ss = await execP('ss', ['-Htn', 'state', 'established'], { timeout: 10000 });
  const players = ss.error
    ? 0
    : ss.out
        .trim()
        .split('\n')
        .filter((line) => {
          const cols = line.trim().split(/\s+/);
          return cols[2] && cols[2].endsWith(`:${port}`);
        }).length;

  let disk = null;
  const df = await execP('df', ['-B1', '--output=size,used,avail', ctx.tmodDir], { timeout: 10000 });
  const row = df.out.trim().split('\n')[1];
  if (row) {
    const [size, used, avail] = row.trim().split(/\s+/).map(Number);
    if (Number.isFinite(size)) disk = { size, used, avail };
  }

  const server = await getStatus(ctx);
  const activeWorld = await activeWorldFile(ctx);

  return {
    players,
    port,
    activeWorld,
    cpu: { load1: os.loadavg()[0], cores: os.cpus().length },
    mem: { total: os.totalmem(), free: os.freemem(), proc: server.memoryBytes },
    disk,
    server,
  };
}

/**
 * Archive a world (.wld + companion .twld) into a timestamped tar.gz and prune old copies.
 */
export async function backupWorld(ctx, wldName) {
  const target = wldName || (await activeWorldFile(ctx));
  if (!target) throw new Error('No world available to back up');
  const file = target.endsWith('.wld') ? target : `${target}.wld`;
  if (!noTraverse(file)) throw new Error(`Invalid world filename: ${file}`);
  if (!fs.existsSync(path.join(ctx.worldsDir, file))) {
    throw new Error(`World file not found: ${path.join(ctx.worldsDir, file)}`);
  }

  const base = file.slice(0, -4);
  const files = [file];
  if (fs.existsSync(path.join(ctx.worldsDir, `${base}.twld`))) {
    files.push(`${base}.twld`);
  }

  const dir = path.join(ctx.worldBackupsDir, base);
  await fsp.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dest = path.join(dir, `${stamp}.tar.gz`);

  const r = await execP('tar', ['-czf', dest, '-C', ctx.worldsDir, ...files], { timeout: 120000 });
  if (r.error) throw new Error(`World backup failed: ${(r.err || r.error.message).slice(0, 300)}`);

  await pruneWorldBackups(ctx, base, ctx.worldBackupKeep);
  return `${base}/${path.basename(dest)}`;
}

async function pruneWorldBackups(ctx, base, keep) {
  try {
    const dir = path.join(ctx.worldBackupsDir, base);
    const files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.tar.gz')).sort();
    while (files.length > keep) {
      const oldest = files.shift();
      await fsp.rm(path.join(dir, oldest), { force: true });
    }
  } catch {
    // ignore cleanup failures
  }
}

async function newestBackupTime(ctx, base) {
  try {
    const dir = path.join(ctx.worldBackupsDir, base);
    let latest = 0;
    for (const f of (await fsp.readdir(dir)).filter((x) => x.endsWith('.tar.gz'))) {
      const st = await fsp.stat(path.join(dir, f));
      if (st.mtimeMs > latest) latest = st.mtimeMs;
    }
    return latest;
  } catch {
    return 0;
  }
}

/**
 * Back up the active world only if its .wld file changed since the newest backup.
 */
export async function maybeBackupWorld(ctx) {
  const w = await activeWorldFile(ctx);
  if (!w) return null;
  const st = await fsp.stat(path.join(ctx.worldsDir, w)).catch(() => null);
  if (!st) return null;
  if (st.mtimeMs <= (await newestBackupTime(ctx, w.slice(0, -4)))) return null;
  return backupWorld(ctx, w);
}

export function resolveBackupPath(ctx, rel) {
  if (typeof rel !== 'string' || rel.includes('..') || !/^[^/\\]+\/[^/\\]+\.tar\.gz$/.test(rel)) {
    return null;
  }
  return path.join(ctx.worldBackupsDir, rel);
}

export async function listWorldBackups(ctx) {
  const backups = [];
  let bases = [];
  try {
    bases = (await fsp.readdir(ctx.worldBackupsDir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return { backups: [], active: await activeWorldFile(ctx), totalSize: 0 };
  }

  for (const base of bases) {
    const dir = path.join(ctx.worldBackupsDir, base);
    for (const f of (await fsp.readdir(dir)).filter((x) => x.endsWith('.tar.gz'))) {
      const st = await fsp.stat(path.join(dir, f));
      backups.push({ world: base, file: `${base}/${f}`, time: st.mtimeMs, size: st.size });
    }
  }
  backups.sort((a, b) => b.time - a.time);
  return {
    backups,
    active: await activeWorldFile(ctx),
    totalSize: backups.reduce((sum, b) => sum + b.size, 0),
  };
}

/**
 * Safely restore a world backup after verifying the server is stopped and the tar has no links or traversal paths.
 */
export async function restoreWorldBackup(ctx, relFile) {
  const abs = resolveBackupPath(ctx, relFile);
  if (!abs || !fs.existsSync(abs)) {
    throw new Error(`Backup not found: ${relFile}`);
  }
  const active = (await execP('systemctl', ['is-active', ctx.service], { timeout: 10000 })).out.trim();
  if (active === 'active') {
    throw new Error('Stop the server before restoring a world backup.');
  }

  const listing = await execP('tar', ['-tvzf', abs], { timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
  if (listing.error) {
    throw new Error('Unable to inspect tar archive before restore.');
  }
  for (const line of listing.out.split('\n')) {
    if (!line.trim()) continue;
    const type = line[0];
    if (type === 'l' || type === 'h') {
      throw new Error('Refused restore: backup contains symlink or hardlink members.');
    }
    const name = (line.split(/\s+/).slice(5).join(' ') || '').split(' -> ')[0];
    if (name.startsWith('/') || name.split('/').includes('..')) {
      throw new Error('Refused restore: backup contains illegal path traversal members.');
    }
  }

  const base = relFile.split('/')[0];
  let safetyBackup = null;
  if (fs.existsSync(path.join(ctx.worldsDir, `${base}.wld`))) {
    safetyBackup = await backupWorld(ctx, `${base}.wld`);
  }

  await fsp.mkdir(ctx.worldsDir, { recursive: true });
  const ext = await execP(
    'tar',
    ['-xzf', abs, '-C', ctx.worldsDir, '--no-same-owner', '--no-overwrite-dir'],
    { timeout: 120000 },
  );
  if (ext.error) {
    throw new Error(`Restore extraction failed: ${(ext.err || ext.error.message).slice(0, 300)}`);
  }
  return { restored: relFile, safetyBackup };
}

export async function deleteWorldBackup(ctx, relFile) {
  const abs = resolveBackupPath(ctx, relFile);
  if (!abs) throw new Error(`Invalid backup path: ${relFile}`);
  await fsp.rm(abs, { force: true });
}

/**
 * Generate the FIFO-backed startup wrapper script executed by systemd.
 */
export function startScriptContent(ctx) {
  return `#!/bin/bash
# generated by tmlctl: tModLoader server wrapper with FIFO console
set -e
TMOD_DIR="${ctx.tmodDir}"
FIFO="$TMOD_DIR/.console.in"
rm -f "$FIFO"; mkfifo -m 600 "$FIFO"
# Keep fd3 open read/write so console writers never block and closing a writer never sends EOF
exec 3<>"$FIFO"
cd "$TMOD_DIR/server"
chmod +x LaunchUtils/ScriptCaller.sh start-tModLoaderServer.sh 2>/dev/null || true
exec ./LaunchUtils/ScriptCaller.sh -server \\
  -config "$TMOD_DIR/serverconfig.txt" \\
  -steamworkshopfolder "$TMOD_DIR/server/steamapps/workshop" \\
  -tmlsavedirectory "$TMOD_DIR" <&3
`;
}

/**
 * Generate the systemd service unit managing the tModLoader dedicated server.
 */
export function unitContent(ctx) {
  return `[Unit]
Description=tModLoader Dedicated Server (managed by tmlctl)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=120
StartLimitBurst=3

[Service]
Type=simple
WorkingDirectory=${ctx.serverDir}
ExecStart=/bin/bash ${ctx.startScriptPath}
Restart=on-failure
RestartSec=10
TimeoutStopSec=120

[Install]
WantedBy=multi-user.target
`;
}
