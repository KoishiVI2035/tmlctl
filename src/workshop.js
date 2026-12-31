import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { TML_APPID, noTraverse, verCmp } from './env.js';
import { clearTmodCache, getTmodMeta, readTmodMeta } from './tmod-meta.js';
import { readEnabledMods, writeEnabledMods } from './server-config.js';
import { healthCheck, sysctl } from './service.js';

/**
 * Extract a numeric Steam Workshop ID from either a raw ID or a Steam Workshop URL.
 */
export function extractWorkshopId(input) {
  const s = String(input || '').trim();
  if (/^[0-9]{1,20}$/.test(s)) return s;
  const match = s.match(/[?&]id=([0-9]{1,20})\b/);
  return match ? match[1] : null;
}

/**
 * Find the active tModLoader version subdirectory inside a downloaded Workshop item folder.
 */
export async function workshopActiveDir(ctx, modName) {
  const id = ctx.loadInstalled()[modName];
  if (!id) throw new Error(`No Workshop ID recorded in installed.json for mod "${modName}"`);
  const base = path.join(ctx.workshopDir, String(id));
  const subs = (await fsp.readdir(base, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  const vers = subs.filter((s) => /^[0-9]{4}\./.test(s)).sort(verCmp);
  const chosen = vers[vers.length - 1] || subs[0];
  if (!chosen) throw new Error(`No version subdirectory found in ${base}`);
  return path.join(base, chosen);
}

/**
 * Discover all available .tmod files across local Mods/ and Workshop downloads.
 * Local Mods/ files take precedence over Workshop copies with the same internal name.
 */
export async function collectModFiles(ctx) {
  const map = new Map();
  try {
    const locals = (await fsp.readdir(ctx.modsDir)).filter((n) => n.endsWith('.tmod'));
    for (const f of locals) {
      map.set(f.slice(0, -5), { path: path.join(ctx.modsDir, f), source: 'local', workshopId: null });
    }
  } catch {
    // Mods directory may not exist yet
  }

  const installed = ctx.loadInstalled();
  for (const [name, id] of Object.entries(installed)) {
    if (map.has(name)) {
      map.get(name).workshopId = String(id);
      continue;
    }
    try {
      const dir = await workshopActiveDir(ctx, name);
      const tmods = (await fsp.readdir(dir)).filter((f) => f.endsWith('.tmod'));
      const chosen = tmods.find((f) => f.slice(0, -5) === name) || tmods[0];
      if (chosen) {
        map.set(name, { path: path.join(dir, chosen), source: 'workshop', workshopId: String(id) });
      }
    } catch {
      // skip missing workshop payload
    }
  }
  return map;
}

/**
 * List all discovered mods with parsed .tmod metadata, enabled state, Workshop ID, and pinned version.
 */
export async function listMods(ctx) {
  const files = await collectModFiles(ctx);
  const enabledSet = new Set(await readEnabledMods(ctx));
  const pins = ctx.loadPins();
  const mods = [];

  for (const [name, entry] of files) {
    const meta = await getTmodMeta(entry.path, name);
    mods.push({
      name,
      displayName: meta.displayName,
      version: meta.version,
      author: meta.author,
      enabled: enabledSet.has(name),
      source: entry.source,
      workshopId: entry.workshopId,
      pinned: pins[name] || null,
      deps: meta.deps || [],
      path: entry.path,
    });
  }

  mods.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.displayName.localeCompare(b.displayName));
  return mods;
}

/**
 * Resolve user-provided mod identifiers (internal name, case-insensitive name, or Workshop ID) against installed mods.
 */
function resolveModName(query, mods) {
  const q = String(query || '').trim();
  const lower = q.toLowerCase();
  const exact = mods.find((m) => m.name === q);
  if (exact) return exact.name;
  const ci = mods.find((m) => m.name.toLowerCase() === lower || m.displayName.toLowerCase() === lower);
  if (ci) return ci.name;
  const byId = mods.find((m) => m.workshopId && m.workshopId === q);
  if (byId) return byId.name;
  return null;
}

export async function enableMods(ctx, queries) {
  const mods = await listMods(ctx);
  const enabled = new Set(await readEnabledMods(ctx));
  const added = [];
  const notFound = [];
  const missingDeps = [];

  for (const q of queries) {
    const resolved = resolveModName(q, mods);
    if (!resolved) {
      notFound.push(q);
      continue;
    }
    if (!enabled.has(resolved)) added.push(resolved);
    enabled.add(resolved);
  }

  const availableNames = new Set(mods.map((m) => m.name));
  for (const name of added) {
    const mod = mods.find((m) => m.name === name);
    for (const dep of mod?.deps || []) {
      if (availableNames.has(dep)) {
        enabled.add(dep);
      } else {
        missingDeps.push({ mod: name, dep });
      }
    }
  }

  const next = await writeEnabledMods(ctx, [...enabled]);
  return { enabled: next, added, notFound, missingDeps };
}

export async function disableMods(ctx, queries) {
  const mods = await listMods(ctx);
  const enabled = new Set(await readEnabledMods(ctx));
  const removed = [];
  const notFound = [];

  for (const q of queries) {
    const resolved = resolveModName(q, mods) || (enabled.has(q) ? q : null);
    if (!resolved) {
      notFound.push(q);
      continue;
    }
    if (enabled.delete(resolved)) removed.push(resolved);
  }

  const next = await writeEnabledMods(ctx, [...enabled]);
  return { enabled: next, removed, notFound };
}

/**
 * Search Steam Workshop for tModLoader mods (requires Steam Web API Key).
 */
export async function searchWorkshop(ctx, query = '', { cursor = '*', limit = 15 } = {}) {
  if (!ctx.steamApiKey) {
    throw new Error('Steam Web API Key is not configured. Run: tmlctl config set steamApiKey <32-hex-key>');
  }
  const params = new URLSearchParams({
    key: ctx.steamApiKey,
    appid: TML_APPID,
    query_type: query ? '12' : '9',
    search_text: String(query || '').slice(0, 100),
    numperpage: String(Math.min(Math.max(limit, 1), 30)),
    cursor: String(cursor || '*').slice(0, 300),
    return_metadata: 'true',
    return_short_description: 'true',
  });

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 12000);
  try {
    const r = await fetch(`${ctx.steamApiBase}/IPublishedFileService/QueryFiles/v1/?${params}`, {
      signal: ac.signal,
    });
    if (!r.ok) {
      throw new Error(`Steam API returned HTTP ${r.status}${r.status === 403 ? ' (invalid key?)' : ''}`);
    }
    const data = await r.json();
    const resp = data?.response || {};
    const items = (resp.publishedfiledetails || [])
      .filter((x) => x && x.publishedfileid)
      .map((x) => ({
        id: String(x.publishedfileid),
        title: x.title || '(untitled)',
        desc: x.short_description || '',
        subs: x.lifetime_subscriptions || 0,
        updated: x.time_updated || 0,
      }));
    return { items, nextCursor: resp.next_cursor || null, total: resp.total || items.length };
  } finally {
    clearTimeout(timer);
  }
}

async function searchWorkshopId(ctx, name) {
  if (!ctx.steamApiKey) return null;
  try {
    const { items } = await searchWorkshop(ctx, name, { limit: 3 });
    return items[0]?.id || null;
  } catch {
    return null;
  }
}

/**
 * Download a Steam Workshop item anonymously via steamcmd and stream progress updates.
 */
export function steamcmdDownload(ctx, id, onProgress) {
  return new Promise((resolve) => {
    const child = spawn(
      ctx.steamcmd,
      [
        '+force_install_dir',
        ctx.serverDir,
        '+login',
        'anonymous',
        '+workshop_download_item',
        TML_APPID,
        String(id),
        '+quit',
      ],
      { timeout: 300000 },
    );
    let out = '';
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      out += text;
      if (onProgress) {
        const matches = [...text.matchAll(/progress:\s*([\d.]+)\s*\(\s*(\d+)\s*\/\s*(\d+)\s*\)/g)];
        if (matches.length) {
          const m = matches[matches.length - 1];
          onProgress({ pct: parseFloat(m[1]), done: Number(m[2]), total: Number(m[3]) });
        }
      }
    });
    child.on('close', () => resolve(/Success\. Downloaded item/.test(out)));
    child.on('error', () => resolve(false));
  });
}

/**
 * Inspect a downloaded Workshop item, record its mapping in installed.json, and archive its .tmod version.
 */
export async function registerDownloaded(ctx, id) {
  const base = path.join(ctx.workshopDir, String(id));
  const subs = (await fsp.readdir(base, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  const vers = subs.filter((s) => /^[0-9]{4}\./.test(s)).sort(verCmp);
  const chosen = vers[vers.length - 1] || subs[0];
  if (!chosen) throw new Error(`No downloaded version directory found in ${base}`);

  const dir = path.join(base, chosen);
  const tmods = (await fsp.readdir(dir)).filter((f) => f.endsWith('.tmod'));
  if (!tmods.length) throw new Error(`No .tmod file found in ${dir}`);

  const tmodFile = tmods[0];
  const name = tmodFile.slice(0, -5);
  const meta = await readTmodMeta(path.join(dir, tmodFile), name);

  const installed = ctx.loadInstalled();
  installed[name] = String(id);
  ctx.saveInstalled(installed);

  const archiveDir = path.join(ctx.modVersionsDir, name);
  await fsp.mkdir(archiveDir, { recursive: true });
  const archiveDest = path.join(archiveDir, `${meta.version || 'unknown'}.tmod`);
  if (!fs.existsSync(archiveDest)) {
    await fsp.copyFile(path.join(dir, tmodFile), archiveDest);
  }

  clearTmodCache();
  return { name, displayName: meta.displayName, version: meta.version, deps: meta.deps || [] };
}

async function installedModNameSet(ctx) {
  const set = new Set(Object.keys(ctx.loadInstalled()));
  try {
    for (const f of (await fsp.readdir(ctx.modsDir)).filter((n) => n.endsWith('.tmod'))) {
      set.add(f.slice(0, -5));
    }
  } catch {
    // ignore missing Mods dir
  }
  return set;
}

/**
 * Download and register one or more Workshop mods (IDs or URLs) with recursive dependency resolution.
 */
export async function installMod(ctx, idOrUrl, { autodeps = true, enable = true, onEvent } = {}) {
  const rootId = extractWorkshopId(idOrUrl);
  if (!rootId) throw new Error(`Invalid Workshop ID or URL: ${idOrUrl}`);
  if (!fs.existsSync(ctx.steamcmd)) {
    throw new Error(`steamcmd not found at ${ctx.steamcmd}. Run "tmlctl install" first.`);
  }

  const queue = [{ id: rootId, depth: 0 }];
  const seen = new Set();
  const have = await installedModNameSet(ctx);
  const installed = [];
  const unresolved = [];

  while (queue.length) {
    const { id: cur, depth } = queue.shift();
    if (seen.has(cur)) continue;
    seen.add(cur);

    onEvent?.({ type: 'download:start', id: cur, depth });
    const ok = await steamcmdDownload(ctx, cur, (progress) => {
      onEvent?.({ type: 'download:progress', id: cur, progress });
    });
    if (!ok) {
      if (cur === rootId) throw new Error(`steamcmd failed to download Workshop item ${cur}`);
      unresolved.push({ dep: cur, reason: 'steamcmd download failed' });
      continue;
    }

    const info = await registerDownloaded(ctx, cur);
    installed.push({ id: cur, ...info });
    have.add(info.name);
    onEvent?.({ type: 'download:done', id: cur, info });

    if (autodeps && depth < 4) {
      for (const dep of info.deps) {
        if (have.has(dep)) continue;
        const depId = await searchWorkshopId(ctx, dep);
        if (depId) {
          onEvent?.({ type: 'dep:queued', parent: info.name, dep, id: depId });
          queue.push({ id: depId, depth: depth + 1 });
        } else {
          unresolved.push({
            dep,
            reason: ctx.steamApiKey ? 'not found on Workshop' : 'Steam API Key required to auto-resolve',
          });
        }
      }
    }
  }

  if (enable && installed.length) {
    const current = new Set(await readEnabledMods(ctx));
    for (const m of installed) current.add(m.name);
    await writeEnabledMods(ctx, [...current]);
  }

  return { installed, unresolved };
}

function localTimeUpdated(ctx) {
  const map = {};
  try {
    const txt = fs.readFileSync(ctx.acfPath, 'utf8');
    const re = /"(\d+)"\s*\{[^{}]*?"timeupdated"\s*"(\d+)"/g;
    let m;
    while ((m = re.exec(txt))) {
      map[m[1]] = parseInt(m[2], 10);
    }
  } catch {
    // ACF missing before first Workshop download
  }
  return map;
}

async function remoteTimeUpdated(ctx, ids) {
  const body = new URLSearchParams();
  body.set('itemcount', String(ids.length));
  ids.forEach((id, i) => body.set(`publishedfileids[${i}]`, id));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15000);
  try {
    const r = await fetch(`${ctx.steamApiBase}/ISteamRemoteStorage/GetPublishedFileDetails/v1/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: ac.signal,
    });
    if (!r.ok) throw new Error(`Steam API returned HTTP ${r.status}`);
    const data = await r.json();
    const map = {};
    for (const d of data?.response?.publishedfiledetails || []) {
      if (d.publishedfileid && d.time_updated) {
        map[String(d.publishedfileid)] = Number(d.time_updated);
      }
    }
    return map;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Compare local appworkshop_1281930.acf timestamps against Steam Workshop remote timestamps (no API key needed).
 */
export async function checkModUpdates(ctx) {
  const entries = Object.entries(ctx.loadInstalled());
  if (!entries.length) return [];

  const local = localTimeUpdated(ctx);
  const remote = await remoteTimeUpdated(ctx, entries.map(([, id]) => String(id)));
  const pins = ctx.loadPins();
  const files = await collectModFiles(ctx);

  const results = [];
  for (const [mod, rawId] of entries) {
    const id = String(rawId);
    const lt = local[id] || 0;
    const rt = remote[id] || 0;
    const file = files.get(mod);
    const meta = file ? await getTmodMeta(file.path, mod) : { displayName: mod, version: '' };
    results.push({
      mod,
      displayName: meta.displayName,
      version: meta.version,
      id,
      pinned: pins[mod] || null,
      localTime: lt,
      remoteTime: rt,
      hasUpdate: rt > 0 && lt > 0 && rt > lt,
    });
  }
  return results;
}

async function archiveCurrent(ctx, modName) {
  const dir = await workshopActiveDir(ctx, modName);
  const tmods = (await fsp.readdir(dir)).filter((f) => f.endsWith('.tmod'));
  const t = tmods.find((f) => f.slice(0, -5) === modName) || tmods[0];
  if (!t) return null;
  const meta = await readTmodMeta(path.join(dir, t), modName);
  const archiveDir = path.join(ctx.modVersionsDir, modName);
  await fsp.mkdir(archiveDir, { recursive: true });
  const dest = path.join(archiveDir, `${meta.version || 'unknown'}.tmod`);
  if (!fs.existsSync(dest)) {
    await fsp.copyFile(path.join(dir, t), dest);
  }
  return meta.version;
}

async function pruneArchive(ctx, modName, keep = 3) {
  try {
    const archiveDir = path.join(ctx.modVersionsDir, modName);
    const files = (await fsp.readdir(archiveDir)).filter((f) => f.endsWith('.tmod'));
    files.sort((a, b) => verCmp(a.slice(0, -5), b.slice(0, -5)));
    while (files.length > keep) {
      const oldest = files.shift();
      await fsp.rm(path.join(archiveDir, oldest), { force: true });
    }
  } catch {
    // ignore cleanup failures
  }
}

async function restoreArchived(ctx, modName, version) {
  const src = path.join(ctx.modVersionsDir, modName, `${version}.tmod`);
  if (!fs.existsSync(src)) return;
  const dir = await workshopActiveDir(ctx, modName);
  await fsp.copyFile(src, path.join(dir, `${modName}.tmod`));
}

/**
 * Update selected Workshop mods with version archiving, optional restart, and health-check auto-rollback.
 */
export async function updateMods(ctx, targets, { restart = false, onEvent } = {}) {
  const installed = ctx.loadInstalled();
  const idToName = {};
  for (const [name, id] of Object.entries(installed)) idToName[String(id)] = name;

  const ids = [];
  for (const t of targets) {
    const id = extractWorkshopId(t) || (installed[t] ? String(installed[t]) : null);
    if (id && idToName[id]) ids.push(id);
  }
  if (!ids.length) throw new Error('No matching installed Workshop mods to update');

  const items = [];
  for (const id of [...new Set(ids)]) {
    const mod = idToName[id];
    const entry = { id, mod, prevVersion: null, newVersion: null, ok: false, error: null };
    items.push(entry);
    try {
      onEvent?.({ type: 'mod:archiving', mod, id });
      entry.prevVersion = await archiveCurrent(ctx, mod);

      onEvent?.({ type: 'mod:downloading', mod, id });
      const ok = await steamcmdDownload(ctx, id, (progress) => {
        onEvent?.({ type: 'mod:progress', mod, id, progress });
      });
      if (!ok) {
        entry.error = 'steamcmd download failed';
        onEvent?.({ type: 'mod:failed', mod, id, error: entry.error });
        continue;
      }

      clearTmodCache();
      entry.newVersion = await archiveCurrent(ctx, mod);
      await pruneArchive(ctx, mod, 3);
      entry.ok = true;
      onEvent?.({ type: 'mod:done', mod, id, prevVersion: entry.prevVersion, newVersion: entry.newVersion });
    } catch (e) {
      entry.error = e.message;
      onEvent?.({ type: 'mod:failed', mod, id, error: e.message });
    }
  }

  let rolledBack = false;
  if (restart && items.some((x) => x.ok)) {
    onEvent?.({ type: 'service:restarting' });
    await sysctl(ctx, 'restart');
    onEvent?.({ type: 'service:healthcheck' });
    if (!(await healthCheck(ctx, 75))) {
      onEvent?.({ type: 'service:rollback' });
      for (const it of items) {
        if (it.ok && it.prevVersion) {
          await restoreArchived(ctx, it.mod, it.prevVersion).catch(() => {});
        }
      }
      await sysctl(ctx, 'restart').catch(() => {});
      rolledBack = true;
    }
  }

  return { items, rolledBack };
}

export async function listModVersions(ctx) {
  const pins = ctx.loadPins();
  const out = {};
  let names = [];
  try {
    names = (await fsp.readdir(ctx.modVersionsDir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return out;
  }
  for (const name of names) {
    let versions = [];
    try {
      versions = (await fsp.readdir(path.join(ctx.modVersionsDir, name)))
        .filter((f) => f.endsWith('.tmod'))
        .map((f) => f.slice(0, -5))
        .sort(verCmp);
    } catch {
      versions = [];
    }
    out[name] = { versions, pinned: pins[name] || null };
  }
  return out;
}

export async function pinMod(ctx, modName, version) {
  if (!/^[A-Za-z0-9_.\- ]+$/.test(modName) || !/^[A-Za-z0-9_.\-]+$/.test(version) || !noTraverse(modName) || !noTraverse(version)) {
    throw new Error('Invalid mod name or version');
  }
  const src = path.join(ctx.modVersionsDir, modName, `${version}.tmod`);
  if (!fs.existsSync(src)) {
    throw new Error(`Archived version "${version}" not found for mod "${modName}"`);
  }
  const dir = await workshopActiveDir(ctx, modName);
  await fsp.copyFile(src, path.join(dir, `${modName}.tmod`));
  const pins = ctx.loadPins();
  pins[modName] = version;
  ctx.savePins(pins);
  clearTmodCache();
  return { mod: modName, pinned: version, needRestart: true };
}

export async function unpinMod(ctx, modName) {
  if (!/^[A-Za-z0-9_.\- ]+$/.test(modName) || !noTraverse(modName)) {
    throw new Error('Invalid mod name');
  }
  let latest = null;
  try {
    const versions = (await fsp.readdir(path.join(ctx.modVersionsDir, modName)))
      .filter((f) => f.endsWith('.tmod'))
      .map((f) => f.slice(0, -5))
      .sort(verCmp);
    latest = versions[versions.length - 1] || null;
  } catch {
    latest = null;
  }
  if (latest) {
    const dir = await workshopActiveDir(ctx, modName);
    await fsp.copyFile(path.join(ctx.modVersionsDir, modName, `${latest}.tmod`), path.join(dir, `${modName}.tmod`));
  }
  const pins = ctx.loadPins();
  delete pins[modName];
  ctx.savePins(pins);
  clearTmodCache();
  return { mod: modName, restored: latest, needRestart: true };
}
