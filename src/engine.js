import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { execP, normVer, verCmp } from './env.js';
import { defaultServerConfig } from './server-config.js';
import { healthCheck, maybeBackupWorld, startScriptContent, sysctl, unitContent } from './service.js';

const TML_RELEASE_LATEST = 'https://api.github.com/repos/tModLoader/tModLoader/releases/latest';
const INSTALL_MIN_DISK_KB = 3 * 1024 * 1024;
const STEAMCMD_URLS = [
  'https://media.steampowered.com/installer/steamcmd_linux.tar.gz',
  'https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz',
];

function tsStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/**
 * Build candidate GitHub release download URLs ordered by region (direct-first for intl, mirror-first for cn).
 */
export function ghDownloadUrls(ctx, relPath) {
  const direct = `https://github.com${relPath}`;
  const custom = ctx.ghProxy || '';
  const mirrors = ['https://gh-proxy.com', 'https://ghfast.top']
    .filter((m) => m !== custom)
    .map((m) => `${m}/${direct}`);
  const viaCustom = custom ? [`${custom}/${direct}`] : [];
  return ctx.region === 'cn' ? [...viaCustom, ...mirrors, direct] : [...viaCustom, direct, ...mirrors];
}

export async function getLocalTmlVersion(ctx) {
  try {
    const v = (await fsp.readFile(ctx.verFile, 'utf8')).trim();
    if (v) return v;
  } catch {
    // fallback to journalctl startup banner
  }
  const r = await execP('journalctl', ['-u', ctx.service, '-n', '3000', '--no-pager'], {
    timeout: 8000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const matches = [...r.out.matchAll(/Starting tModLoader server [0-9.]+\+([0-9.]+)/g)];
  return matches.length ? `v${matches[matches.length - 1][1]}` : '';
}

export async function fetchLatestRelease(ctx) {
  const custom = ctx.ghProxy || '';
  const mirrors = ['https://gh-proxy.com', 'https://ghfast.top'].filter((m) => m !== custom);
  const urls = [
    ...(custom ? [`${custom}/${TML_RELEASE_LATEST}`] : []),
    TML_RELEASE_LATEST,
    ...mirrors.map((m) => `${m}/${TML_RELEASE_LATEST}`),
  ];

  let lastErr;
  for (const url of urls) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15000);
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': 'tmlctl', Accept: 'application/vnd.github+json' },
        signal: ac.signal,
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      const asset = (d.assets || []).find((a) => a.name === 'tModLoader.zip');
      return { tag: d.tag_name, name: d.name, publishedAt: d.published_at, size: asset ? asset.size : 0 };
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`Failed to fetch latest tModLoader release: ${lastErr?.message || 'unknown error'}`);
}

/**
 * Stream a remote file to disk with stall detection (90s without new bytes) and progress reporting.
 */
export async function fetchToFile(url, dest, onProgress) {
  const STALL_MS = 90 * 1000;
  const ac = new AbortController();
  let stall = setTimeout(() => ac.abort(), STALL_MS);
  const resetStall = () => {
    clearTimeout(stall);
    stall = setTimeout(() => ac.abort(), STALL_MS);
  };
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'tmlctl' }, redirect: 'follow', signal: ac.signal });
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
    const total = parseInt(r.headers.get('content-length') || '0', 10);
    const reader = r.body.getReader();
    let done = 0;

    async function* chunks() {
      for (;;) {
        const { done: fin, value } = await reader.read();
        if (fin) return;
        resetStall();
        done += value.length;
        if (onProgress) {
          onProgress({ pct: total ? Math.round((done / total) * 100) : 0, done, total });
        }
        yield value;
      }
    }

    await streamPipeline(chunks(), fs.createWriteStream(dest), { signal: ac.signal });
    if (total && done < total) throw new Error('Incomplete download');
  } finally {
    clearTimeout(stall);
  }
}

async function getAssetSize(tag) {
  const url = `https://api.github.com/repos/tModLoader/tModLoader/releases/tags/${encodeURIComponent(tag)}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15000);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'tmlctl', Accept: 'application/vnd.github+json' },
      signal: ac.signal,
    });
    if (!r.ok) return 0;
    const d = await r.json();
    const asset = (d.assets || []).find((x) => x.name === 'tModLoader.zip');
    return asset?.size || 0;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

async function verifyZip(file) {
  const r = await execP('unzip', ['-tqq', file], { timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw new Error('zip integrity check failed');
}

/**
 * Download tModLoader.zip across candidate sources, verifying zip integrity and official GitHub byte size.
 */
export async function downloadTmlZip(ctx, tag, dest, onProgress) {
  const rel = `/tModLoader/tModLoader/releases/download/${tag}/tModLoader.zip`;
  const expectedSize = await getAssetSize(tag);
  let lastErr;

  for (const url of ghDownloadUrls(ctx, rel)) {
    try {
      await fetchToFile(url, dest, onProgress);
      await verifyZip(dest);
      if (expectedSize > 0) {
        const st = await fsp.stat(dest);
        if (st.size !== expectedSize) {
          throw new Error(
            `Byte size mismatch (${st.size} != ${expectedSize}); mirror payload rejected for safety`,
          );
        }
      }
      return url;
    } catch (e) {
      lastErr = e;
      await fsp.rm(dest, { force: true }).catch(() => {});
    }
  }
  throw new Error(`Failed to download tModLoader.zip from all sources: ${lastErr?.message || ''}`);
}

async function backupBody(ctx, dest) {
  const r = await execP(
    'tar',
    ['czf', dest, '--exclude=./steamapps', '--exclude=./tModLoader-Logs', '-C', ctx.serverDir, '.'],
    { timeout: 300000 },
  );
  if (r.error) throw new Error(`Engine backup failed: ${(r.err || r.error.message).slice(0, 300)}`);
}

async function restoreBody(ctx, bak) {
  const r = await execP('tar', ['xzf', bak, '-C', ctx.serverDir], { timeout: 300000 });
  if (r.error) throw new Error(`Engine rollback failed: ${(r.err || r.error.message).slice(0, 300)}`);
}

async function extractZip(zip, dir) {
  const r = await execP('unzip', ['-oq', zip, '-d', dir], { timeout: 300000, maxBuffer: 32 * 1024 * 1024 });
  if (r.error) throw new Error(`Zip extraction failed: ${(r.err || r.error.message).slice(0, 300)}`);
}

async function pruneBodyBackups(ctx, keep = 3) {
  try {
    const files = (await fsp.readdir(ctx.tmodDir)).filter((f) => /^server-bak-.*\.tgz$/.test(f)).sort();
    while (files.length > keep) {
      const oldest = files.shift();
      await fsp.rm(path.join(ctx.tmodDir, oldest), { force: true });
    }
  } catch {
    // ignore cleanup failures
  }
}

/**
 * Check prerequisites for installing a Linux systemd-managed tModLoader server.
 */
export async function installPreflight(ctx) {
  const problems = [];
  if (process.platform !== 'linux') {
    problems.push(`systemd installation requires Linux (current platform: ${process.platform})`);
    return problems;
  }
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    problems.push('Installation must be run as root (sudo) to write systemd unit files');
  }
  for (const bin of ['systemctl', 'journalctl', 'tar', 'unzip', 'ss', 'curl']) {
    const r = await execP('which', [bin], { timeout: 5000 });
    if (r.error) problems.push(`Missing required command: ${bin}`);
  }
  for (const p of [ctx.tmodDir, path.dirname(ctx.tmodDir), '/']) {
    const r = await execP('df', ['-k', p], { timeout: 5000 });
    if (r.error) continue;
    const cols = (r.out.trim().split('\n').pop() || '').trim().split(/\s+/);
    const availKb = parseInt(cols[3], 10);
    if (Number.isFinite(availKb) && availKb < INSTALL_MIN_DISK_KB) {
      problems.push(`Less than 3GB free disk space (currently ${(availKb / 1048576).toFixed(1)}GB)`);
    }
    break;
  }
  return problems;
}

export async function installSteamcmd(ctx) {
  if (fs.existsSync(ctx.steamcmd)) return 'already-installed';
  const dir = path.dirname(ctx.steamcmd);
  await fsp.mkdir(dir, { recursive: true });

  if (fs.existsSync('/usr/bin/apt-get')) {
    await execP('apt-get', ['update'], { timeout: 300000, env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } });
    await execP('apt-get', ['install', '-y', 'lib32gcc-s1'], {
      timeout: 300000,
      env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' },
    });
  } else if (fs.existsSync('/usr/bin/dnf')) {
    await execP('dnf', ['install', '-y', 'glibc.i686', 'libstdc++.i686'], { timeout: 300000 });
  } else if (fs.existsSync('/usr/bin/yum')) {
    await execP('yum', ['install', '-y', 'glibc.i686', 'libstdc++.i686'], { timeout: 300000 });
  }

  const tmp = path.join(os.tmpdir(), 'steamcmd_linux.tar.gz');
  let lastErr;
  let downloaded = false;
  for (const url of STEAMCMD_URLS) {
    try {
      await fetchToFile(url, tmp);
      downloaded = true;
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!downloaded) throw new Error(`steamcmd download failed: ${lastErr?.message || ''}`);

  const ext = await execP('tar', ['xzf', tmp, '-C', dir], { timeout: 60000 });
  await fsp.rm(tmp, { force: true }).catch(() => {});
  if (ext.error) throw new Error(`steamcmd extraction failed: ${(ext.err || ext.error.message).slice(0, 200)}`);

  await fsp.chmod(ctx.steamcmd, 0o755).catch(() => {});
  const first = await execP(ctx.steamcmd, ['+quit'], { timeout: 600000 });
  if (first.error) {
    throw new Error(`steamcmd bootstrap failed (missing 32-bit libs?): ${(first.err || first.error.message).slice(0, 300)}`);
  }
  return 'installed';
}

/**
 * Idempotent full server installation: preflight -> dirs -> tML zip -> serverconfig -> systemd -> steamcmd -> start.
 */
export async function installServer(ctx, opts = {}, onEvent) {
  const worldname = String(opts.worldname || 'World').trim();
  if (!/^[A-Za-z0-9_\- ]{1,40}$/.test(worldname)) {
    throw new Error('World name may contain only letters, digits, spaces, _ and - (max 40 chars)');
  }
  const reqTag = opts.version ? String(opts.version) : '';
  if (reqTag && !/^v?[0-9]{4}\.[0-9]{1,2}\.[0-9]+(\.[0-9]+)?$/.test(reqTag)) {
    throw new Error(`Invalid tModLoader version tag: ${reqTag}`);
  }

  onEvent?.({ step: 'preflight', state: 'running' });
  const problems = await installPreflight(ctx);
  if (problems.length) throw new Error(problems.join('; '));
  onEvent?.({ step: 'preflight', state: 'ok' });

  onEvent?.({ step: 'dirs', state: 'running' });
  for (const d of [ctx.serverDir, ctx.modsDir, ctx.worldsDir]) {
    await fsp.mkdir(d, { recursive: true });
  }
  if (!fs.existsSync(ctx.enabledJsonPath)) await fsp.writeFile(ctx.enabledJsonPath, '[]\n');
  if (!fs.existsSync(ctx.installedPath)) await fsp.writeFile(ctx.installedPath, '{}\n');
  onEvent?.({ step: 'dirs', state: 'ok' });

  let version = await getLocalTmlVersion(ctx);
  const hasTml = fs.existsSync(path.join(ctx.serverDir, 'tModLoader.dll'));
  if (hasTml) {
    onEvent?.({ step: 'download', state: 'skip', info: 'already installed' });
  } else {
    const tag = reqTag || (await fetchLatestRelease(ctx)).tag;
    version = tag;
    const tmpZip = path.join(os.tmpdir(), `tModLoader-install-${Date.now()}.zip`);
    try {
      onEvent?.({ step: 'download', state: 'running', version: tag });
      const mirror = await downloadTmlZip(ctx, tag, tmpZip, (progress) => {
        onEvent?.({ step: 'download', state: 'progress', progress });
      });
      onEvent?.({ step: 'download', state: 'ok', info: `${tag} (${new URL(mirror).host})` });

      onEvent?.({ step: 'extract', state: 'running' });
      await extractZip(tmpZip, ctx.serverDir);
      await fsp.writeFile(ctx.verFile, `${tag}\n`);
      onEvent?.({ step: 'extract', state: 'ok' });
    } finally {
      await fsp.rm(tmpZip, { force: true }).catch(() => {});
    }
  }

  onEvent?.({ step: 'config', state: 'running' });
  if (fs.existsSync(ctx.serverConfigPath)) {
    onEvent?.({ step: 'config', state: 'skip', info: 'existing serverconfig.txt preserved' });
  } else {
    await fsp.writeFile(ctx.serverConfigPath, defaultServerConfig(ctx, { ...opts, worldname }), 'utf8');
    onEvent?.({ step: 'config', state: 'ok' });
  }

  onEvent?.({ step: 'systemd', state: 'running' });
  await fsp.writeFile(ctx.startScriptPath, startScriptContent(ctx), { mode: 0o755 });
  await fsp.writeFile(ctx.unitPath, unitContent(ctx), 'utf8');
  await sysctl(ctx, 'daemon-reload');
  await sysctl(ctx, 'enable');
  onEvent?.({ step: 'systemd', state: 'ok' });

  if (opts.steamcmd !== false) {
    onEvent?.({ step: 'steamcmd', state: 'running' });
    const res = await installSteamcmd(ctx);
    onEvent?.({ step: 'steamcmd', state: 'ok', info: res });
  } else {
    onEvent?.({ step: 'steamcmd', state: 'skip' });
  }

  let ready = null;
  if (opts.start !== false) {
    onEvent?.({ step: 'start', state: 'running' });
    await sysctl(ctx, 'start');
    ready = await healthCheck(ctx, 150);
    onEvent?.({ step: 'start', state: ready ? 'ok' : 'warn' });
  }

  return { version, ready, service: ctx.service, tmodDir: ctx.tmodDir };
}

/**
 * Upgrade the tModLoader engine with online download, backup, health check, and automatic rollback on failure.
 */
export async function upgradeEngine(ctx, { version: reqTag = '', onEvent } = {}) {
  if (!fs.existsSync(path.join(ctx.serverDir, 'tModLoader.dll'))) {
    throw new Error(`tModLoader is not installed in ${ctx.serverDir}. Run "tmlctl install" first.`);
  }
  if (reqTag && !/^v?[0-9]{4}\.[0-9]{1,2}\.[0-9]+(\.[0-9]+)?$/.test(reqTag)) {
    throw new Error(`Invalid version tag: ${reqTag}`);
  }

  const from = await getLocalTmlVersion(ctx);
  const to = reqTag || (await fetchLatestRelease(ctx)).tag;
  if (from && normVer(from) === normVer(to)) {
    return { status: 'up-to-date', from, to };
  }

  const tmpZip = path.join(os.tmpdir(), `tModLoader-upgrade-${Date.now()}.zip`);
  let stopped = false;
  let bak = null;

  try {
    onEvent?.({ step: 'download', from, to });
    const mirror = await downloadTmlZip(ctx, to, tmpZip, (progress) => {
      onEvent?.({ step: 'download:progress', progress });
    });

    onEvent?.({ step: 'backup' });
    bak = path.join(ctx.tmodDir, `server-bak-${tsStamp()}.tgz`);
    await backupBody(ctx, bak);
    await pruneBodyBackups(ctx, 3);

    onEvent?.({ step: 'stop' });
    await maybeBackupWorld(ctx).catch(() => {});
    await sysctl(ctx, 'stop');
    stopped = true;

    onEvent?.({ step: 'extract' });
    await extractZip(tmpZip, ctx.serverDir);
    await fsp.writeFile(ctx.verFile, `${to}\n`);
    await fsp.rm(tmpZip, { force: true }).catch(() => {});

    onEvent?.({ step: 'start' });
    await sysctl(ctx, 'start');

    onEvent?.({ step: 'healthcheck' });
    if (!(await healthCheck(ctx, 75))) {
      onEvent?.({ step: 'rollback', from, to });
      await sysctl(ctx, 'stop').catch(() => {});
      await restoreBody(ctx, bak).catch(() => {});
      await fsp.writeFile(ctx.verFile, `${from || ''}\n`).catch(() => {});
      await sysctl(ctx, 'start').catch(() => {});
      return { status: 'rolled-back', from, to, mirror };
    }

    return { status: 'upgraded', from, to, mirror };
  } catch (e) {
    await fsp.rm(tmpZip, { force: true }).catch(() => {});
    if (stopped) {
      if (bak) {
        await restoreBody(ctx, bak).catch(() => {});
        await fsp.writeFile(ctx.verFile, `${from || ''}\n`).catch(() => {});
      }
      await sysctl(ctx, 'start').catch(() => {});
    }
    throw e;
  }
}
