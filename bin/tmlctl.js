#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { createContext } from '../src/env.js';
import { readTmodMeta } from '../src/tmod-meta.js';
import { listWorlds, setActiveWorld, writeEnabledMods } from '../src/server-config.js';
import {
  backupWorld,
  getLogs,
  getMonitor,
  getStatus,
  listWorldBackups,
  restoreWorldBackup,
  sendConsoleCommand,
  serviceAction,
  streamLogs,
} from '../src/service.js';
import {
  checkModUpdates,
  disableMods,
  enableMods,
  installMod,
  listMods,
  listModVersions,
  pinMod,
  searchWorkshop,
  unpinMod,
  updateMods,
} from '../src/workshop.js';
import { fetchLatestRelease, getLocalTmlVersion, installServer, upgradeEngine } from '../src/engine.js';
import {
  CancelledError,
  clearProgressLine,
  confirm,
  formatBytes,
  formatDate,
  formatTable,
  isInteractive,
  promptText,
  renderProgress,
  selectMulti,
  selectOne,
  style,
} from '../src/ui.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

/**
 * Lightweight zero-dependency CLI argument parser supporting --flag, --key value, and --key=value.
 */
function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-') && !['json', 'all', 'restart', 'cn', 'follow', 'no-pick', 'no-deps', 'no-enable', 'no-steamcmd', 'no-start', 'help', 'version'].includes(key)) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (token.startsWith('-') && token.length === 2) {
      const short = token[1];
      if (short === 'h') flags.help = true;
      else if (short === 'v') flags.version = true;
      else if (short === 'f') flags.follow = true;
      else if (short === 'n' && argv[i + 1]) {
        flags.lines = argv[++i];
      } else {
        flags[short] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function printJson(data) {
  process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

function printHelp() {
  console.log(`${style.bold('tmlctl')} ${style.dim(`v${pkg.version}`)} — Zero-dependency CLI for tModLoader dedicated servers

${style.bold('Usage:')}
  tmlctl <command> [subcommand] [options]

${style.bold('Server lifecycle:')}
  start [--world <name>] [--no-pick]   Pick a world interactively (or use --world) and start server
  stop                                 Auto-backup active world and stop server
  restart                              Auto-backup active world and restart server
  status [--json]                      Show service status, active world, players, CPU/RAM/disk
  logs [-f] [-n 120]                   Show or follow systemd server logs
  cmd <command...>                     Send in-game console command via FIFO (e.g. save, say hi)

${style.bold('Mods & Steam Workshop:')}
  mod list [--json]                    List all installed mods (enabled state, version, deps, pin)
  mod toggle                           Interactive Space-to-toggle mod manager
  mod add <id-or-url...>               Download & install Workshop mod(s) with recursive hard deps
  mod check [--json]                   Check installed Workshop mods for remote updates (no key needed)
  mod update [id|name...] [--all]      Update outdated mods (interactive picker if omitted) [--restart]
  mod enable <name...>                 Enable mod(s) and their installed hard dependencies
  mod disable <name...>                Disable mod(s)
  mod search <query> [--json]          Search Steam Workshop (requires steamApiKey)
  mod pin <mod> [version]              Pin a mod to an archived version (interactive if version omitted)
  mod unpin <mod>                      Restore a pinned mod back to latest archived version
  mod versions [mod] [--json]          List archived .tmod versions
  mod inspect <file.tmod> [--json]     Parse .tmod binary metadata offline (works on any OS)

${style.bold('Worlds & Backups:')}
  world list [--json]                  List worlds in Worlds/
  world select [name]                  Interactively switch active world (or create a new world)
  world backup [name]                  Create tar.gz backup of a world (.wld + .twld)
  world restore [backup-file]          Safely restore a world backup (interactive picker if omitted)

${style.bold('Engine & Config:')}
  install [--cn] [--world <name>]      Install tModLoader + systemd unit + steamcmd (interactive wizard)
  upgrade [version]                    Upgrade tModLoader engine with byte-size check & auto-rollback
  config show [--json]                 Show resolved paths and saved settings
  config set <key> <value>             Set persistent config (region | steamApiKey | ghProxy)

${style.bold('Global options:')}
  --dir <path>       Override TMOD_DIR (default: /opt/tmod)
  --service <name>   Override systemd service name (default: tmodloader)
  --json             Machine-readable JSON output (for scripts / AI agents)
`);
}

/**
 * Interactive world chooser shared by "tmlctl start" and "tmlctl world select".
 */
async function pickOrCreateWorld(ctx, title) {
  const worlds = await listWorlds(ctx);
  const options = worlds.map((w) => ({
    label: w.active ? `${w.name} ${style.green('(active)')}` : w.name,
    hint: `${formatBytes(w.size)} · updated ${formatDate(w.mtimeMs)}${w.hasTwld ? '' : ' · no .twld'}`,
    value: { kind: 'existing', name: w.name },
  }));
  options.push({
    label: style.cyan('+ Create a new world...'),
    hint: 'auto-generated on next server boot',
    value: { kind: 'new' },
  });

  const activeIdx = Math.max(0, worlds.findIndex((w) => w.active));
  const choice = await selectOne(title, options, activeIdx);

  if (choice.kind === 'existing') {
    return setActiveWorld(ctx, choice.name);
  }

  const name = await promptText('New world name', 'NewWorld');
  const size = await selectOne('World size', [
    { label: 'Small (1)', value: '1' },
    { label: 'Medium (2)', value: '2' },
    { label: 'Large (3)', value: '3' },
  ], 1);
  const difficulty = await selectOne('World difficulty', [
    { label: 'Classic (0)', value: '0' },
    { label: 'Expert (1)', value: '1' },
    { label: 'Master (2)', value: '2' },
    { label: 'Journey (3)', value: '3' },
  ], 1);
  return setActiveWorld(ctx, name, { size, difficulty });
}

async function handleStart(ctx, flags) {
  if (flags.world) {
    const res = await setActiveWorld(ctx, String(flags.world));
    console.log(`${style.green('✓')} Active world set to ${style.bold(res.name)}${res.exists ? '' : style.dim(' (will auto-create)')}`);
  } else if (!flags['no-pick'] && isInteractive()) {
    const res = await pickOrCreateWorld(ctx, 'Select a world to launch');
    console.log(`${style.green('✓')} Selected world: ${style.bold(res.name)}${res.exists ? '' : style.dim(' (will auto-create)')}`);
  }

  await serviceAction(ctx, 'start');
  console.log(`${style.green('✓')} Started service ${style.bold(ctx.service)}. Use ${style.cyan('tmlctl logs -f')} to watch boot progress.`);
}

async function handleStatus(ctx, flags) {
  const [mon, localVer] = await Promise.all([getMonitor(ctx), getLocalTmlVersion(ctx)]);
  const payload = { ...mon, version: localVer || null };
  if (flags.json) return printJson(payload);

  const badge =
    mon.server.active === 'active'
      ? style.green(`● ${mon.server.active}`)
      : style.yellow(`○ ${mon.server.active}`);

  console.log(`${style.bold(ctx.service)}  ${badge} ${style.dim(mon.server.sub ? `(${mon.server.sub})` : '')}`);
  console.log(`  tML Version : ${localVer || style.dim('unknown')}`);
  console.log(`  Active World: ${mon.activeWorld || style.dim('none')}`);
  console.log(`  Players     : ${mon.players} ${style.dim(`(port ${mon.port})`)}`);
  console.log(`  Memory      : ${formatBytes(mon.mem.proc)} proc / ${formatBytes(mon.mem.total - mon.mem.free)} of ${formatBytes(mon.mem.total)} host`);
  console.log(`  CPU Load    : ${mon.cpu.load1.toFixed(2)} ${style.dim(`(${mon.cpu.cores} cores)`)}`);
  if (mon.disk) {
    console.log(`  Disk Free   : ${formatBytes(mon.disk.avail)} ${style.dim(`of ${formatBytes(mon.disk.size)}`)}`);
  }
}

async function handleMod(ctx, subArgs, flags) {
  const sub = subArgs[0] || 'list';
  const rest = subArgs.slice(1);

  if (sub === 'list' || sub === 'ls') {
    const mods = await listMods(ctx);
    if (flags.json) return printJson({ mods });
    if (!mods.length) {
      console.log(style.dim(`No mods found in ${ctx.modsDir} or ${ctx.workshopDir}.`));
      return;
    }
    const rows = mods.map((m) => [
      m.enabled ? style.green('ON') : style.dim('OFF'),
      m.displayName,
      style.dim(m.name),
      m.pinned ? style.yellow(`${m.version} (pin)`) : m.version || '-',
      m.workshopId ? `ws:${m.workshopId}` : 'local',
      m.deps.length ? style.dim(m.deps.join(', ')) : style.dim('-'),
    ]);
    console.log(formatTable(['STATE', 'DISPLAY NAME', 'INTERNAL', 'VERSION', 'SOURCE', 'DEPS'], rows));
    return;
  }

  if (sub === 'toggle') {
    const mods = await listMods(ctx);
    if (!mods.length) {
      console.log(style.dim('No installed mods to toggle.'));
      return;
    }
    const chosen = await selectMulti(
      'Toggle enabled mods',
      mods.map((m) => ({
        label: m.displayName === m.name ? m.name : `${m.displayName} ${style.dim(`(${m.name})`)}`,
        hint: [m.version && `v${m.version}`, m.deps.length && `deps: ${m.deps.join(', ')}`].filter(Boolean).join(' · '),
        value: m.name,
        selected: m.enabled,
      })),
    );
    const saved = await writeEnabledMods(ctx, chosen);
    console.log(`${style.green('✓')} Saved ${saved.length} enabled mod(s) to enabled.json.`);
    const st = await getStatus(ctx);
    if (st.active === 'active' && (await confirm('Server is running. Restart now to apply mod changes?', false))) {
      await serviceAction(ctx, 'restart');
      console.log(`${style.green('✓')} Service restarted.`);
    }
    return;
  }

  if (sub === 'enable') {
    if (!rest.length && isInteractive()) return handleMod(ctx, ['toggle'], flags);
    if (!rest.length) throw new Error('Specify at least one mod name or Workshop ID');
    const res = await enableMods(ctx, rest);
    if (flags.json) return printJson(res);
    if (res.added.length) console.log(`${style.green('✓')} Enabled: ${res.added.join(', ')}`);
    if (res.notFound.length) console.log(`${style.yellow('!')} Not found: ${res.notFound.join(', ')}`);
    for (const m of res.missingDeps) {
      console.log(`${style.yellow('!')} Missing hard dependency for ${m.mod}: ${m.dep}`);
    }
    return;
  }

  if (sub === 'disable') {
    if (!rest.length && isInteractive()) return handleMod(ctx, ['toggle'], flags);
    if (!rest.length) throw new Error('Specify at least one mod name or Workshop ID');
    const res = await disableMods(ctx, rest);
    if (flags.json) return printJson(res);
    if (res.removed.length) console.log(`${style.green('✓')} Disabled: ${res.removed.join(', ')}`);
    if (res.notFound.length) console.log(`${style.yellow('!')} Not found: ${res.notFound.join(', ')}`);
    return;
  }

  if (sub === 'add' || sub === 'install') {
    if (!rest.length) throw new Error('Usage: tmlctl mod add <workshop-id-or-url...>');
    const results = [];
    for (const target of rest) {
      const res = await installMod(ctx, target, {
        autodeps: !flags['no-deps'],
        enable: !flags['no-enable'],
        onEvent(ev) {
          if (flags.json) return;
          if (ev.type === 'download:start') {
            console.log(`${style.cyan('↓')} Downloading Workshop item ${style.bold(ev.id)}${ev.depth ? style.dim(' (dependency)') : ''}...`);
          } else if (ev.type === 'download:progress') {
            renderProgress(`ws:${ev.id}`, ev.progress);
          } else if (ev.type === 'download:done') {
            clearProgressLine();
            console.log(`${style.green('✓')} Installed ${style.bold(ev.info.displayName)} ${style.dim(`(${ev.info.name} v${ev.info.version || '?'})`)}`);
          } else if (ev.type === 'dep:queued') {
            console.log(`  ${style.dim(`↳ Auto-queued dependency ${ev.dep} (ws:${ev.id})`)}`);
          }
        },
      });
      results.push(res);
      if (!flags.json) {
        for (const u of res.unresolved) {
          console.log(`${style.yellow('!')} Unresolved dependency ${u.dep}: ${u.reason}`);
        }
      }
    }
    if (flags.json) return printJson({ results });
    return;
  }

  if (sub === 'check') {
    const updates = await checkModUpdates(ctx);
    if (flags.json) return printJson({ updates });
    if (!updates.length) {
      console.log(style.dim('No Workshop mods registered in installed.json.'));
      return;
    }
    const rows = updates.map((u) => [
      u.hasUpdate ? style.yellow('UPDATE') : style.green('OK'),
      u.displayName,
      u.version || '-',
      u.id,
      formatDate(u.localTime),
      formatDate(u.remoteTime),
    ]);
    console.log(formatTable(['STATUS', 'MOD', 'VERSION', 'ID', 'LOCAL', 'REMOTE'], rows));
    const count = updates.filter((u) => u.hasUpdate).length;
    if (count) console.log(`\n${style.yellow(String(count))} mod(s) have updates. Run ${style.cyan('tmlctl mod update')} to upgrade.`);
    return;
  }

  if (sub === 'update') {
    let targets = rest;
    if (!targets.length) {
      const updates = await checkModUpdates(ctx);
      const outdated = updates.filter((u) => u.hasUpdate);
      if (!outdated.length) {
        if (flags.json) return printJson({ items: [], message: 'All Workshop mods are up to date' });
        console.log(`${style.green('✓')} All Workshop mods are up to date.`);
        return;
      }
      if (flags.all || !isInteractive()) {
        targets = outdated.map((u) => u.id);
      } else {
        targets = await selectMulti(
          `Found ${outdated.length} outdated mod(s). Select mods to update:`,
          outdated.map((u) => ({
            label: `${u.displayName} ${style.dim(`(${u.mod})`)}`,
            hint: `${u.pinned ? `pinned ${u.pinned} · ` : ''}remote ${formatDate(u.remoteTime)}`,
            value: u.id,
            selected: !u.pinned,
          })),
        );
        if (!targets.length) {
          console.log(style.dim('No mods selected.'));
          return;
        }
      }
    }

    const doRestart = Boolean(flags.restart);
    const res = await updateMods(ctx, targets, {
      restart: doRestart,
      onEvent(ev) {
        if (flags.json) return;
        if (ev.type === 'mod:downloading') console.log(`${style.cyan('↓')} Updating ${style.bold(ev.mod)} (ws:${ev.id})...`);
        else if (ev.type === 'mod:progress') renderProgress(ev.mod, ev.progress);
        else if (ev.type === 'mod:done') {
          clearProgressLine();
          console.log(`${style.green('✓')} ${ev.mod}: ${ev.prevVersion || '?'} → ${style.bold(ev.newVersion || '?')}`);
        } else if (ev.type === 'mod:failed') {
          clearProgressLine();
          console.log(`${style.red('✗')} ${ev.mod}: ${ev.error}`);
        } else if (ev.type === 'service:restarting') {
          console.log(`${style.cyan('↻')} Restarting ${ctx.service}...`);
        } else if (ev.type === 'service:healthcheck') {
          console.log(`${style.dim('…')} Waiting for game port health check (up to 5m)...`);
        } else if (ev.type === 'service:rollback') {
          console.log(`${style.red('!')} Health check failed — automatically rolling back mods...`);
        }
      },
    });
    if (flags.json) return printJson(res);
    if (res.rolledBack) {
      console.log(`${style.yellow('!')} Mods rolled back to pre-update versions and server restarted.`);
    }
    return;
  }

  if (sub === 'search') {
    const query = rest.join(' ');
    const res = await searchWorkshop(ctx, query);
    if (flags.json) return printJson(res);
    if (!res.items.length) {
      console.log(style.dim('No matching Workshop items found.'));
      return;
    }
    const rows = res.items.map((it) => [it.id, it.title.slice(0, 48), String(it.subs), formatDate(it.updated)]);
    console.log(formatTable(['WORKSHOP ID', 'TITLE', 'SUBS', 'UPDATED'], rows));
    if (isInteractive() && (await confirm('Install one of these mods now?', false))) {
      const id = await selectOne(
        'Select mod to install',
        res.items.map((it) => ({ label: it.title, hint: `ws:${it.id}`, value: it.id })),
      );
      await handleMod(ctx, ['add', id], flags);
    }
    return;
  }

  if (sub === 'versions') {
    const all = await listModVersions(ctx);
    const target = rest[0];
    const filtered = target ? { [target]: all[target] || { versions: [], pinned: null } } : all;
    if (flags.json) return printJson({ mods: filtered });
    const entries = Object.entries(filtered);
    if (!entries.length) {
      console.log(style.dim('No archived mod versions found.'));
      return;
    }
    const rows = entries.map(([name, info]) => [
      name,
      info.pinned ? style.yellow(info.pinned) : style.dim('-'),
      info.versions.join(', ') || '-',
    ]);
    console.log(formatTable(['MOD', 'PINNED', 'ARCHIVED VERSIONS'], rows));
    return;
  }

  if (sub === 'pin') {
    const mod = rest[0];
    let version = rest[1];
    if (!mod) throw new Error('Usage: tmlctl mod pin <modName> [version]');
    if (!version) {
      const all = await listModVersions(ctx);
      const vers = all[mod]?.versions || [];
      if (!vers.length) throw new Error(`No archived versions found for "${mod}"`);
      version = await selectOne(
        `Select archived version to pin for ${mod}`,
        vers.map((v) => ({ label: v, value: v })),
      );
    }
    const res = await pinMod(ctx, mod, version);
    if (flags.json) return printJson(res);
    console.log(`${style.green('✓')} Pinned ${style.bold(mod)} to ${style.yellow(version)} (restart server to take effect).`);
    return;
  }

  if (sub === 'unpin') {
    const mod = rest[0];
    if (!mod) throw new Error('Usage: tmlctl mod unpin <modName>');
    const res = await unpinMod(ctx, mod);
    if (flags.json) return printJson(res);
    console.log(`${style.green('✓')} Unpinned ${style.bold(mod)}${res.restored ? ` (restored ${res.restored})` : ''}.`);
    return;
  }

  if (sub === 'inspect') {
    const filePath = rest[0];
    if (!filePath) throw new Error('Usage: tmlctl mod inspect <path/to/Mod.tmod>');
    if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
    const meta = await readTmodMeta(filePath);
    if (flags.json) return printJson(meta);
    console.log(`${style.bold(meta.displayName)} ${style.dim(`(${meta.internalName})`)}`);
    console.log(`  Version     : ${meta.version || '-'}`);
    console.log(`  tML Built   : ${meta.tmlVersion || '-'}`);
    console.log(`  Author      : ${meta.author || '-'}`);
    console.log(`  Hard Deps   : ${meta.deps.length ? meta.deps.join(', ') : '-'}`);
    console.log(`  Weak Deps   : ${meta.weakDeps.length ? meta.weakDeps.join(', ') : '-'}`);
    return;
  }

  throw new Error(`Unknown mod subcommand: ${sub}`);
}

async function handleWorld(ctx, subArgs, flags) {
  const sub = subArgs[0] || 'list';
  const rest = subArgs.slice(1);

  if (sub === 'list' || sub === 'ls') {
    const worlds = await listWorlds(ctx);
    if (flags.json) return printJson({ dir: ctx.worldsDir, worlds });
    if (!worlds.length) {
      console.log(style.dim(`No .wld files found in ${ctx.worldsDir}.`));
      return;
    }
    const rows = worlds.map((w) => [
      w.active ? style.green('●') : ' ',
      w.name,
      formatBytes(w.size),
      w.hasTwld ? 'yes' : style.dim('no'),
      formatDate(w.mtimeMs),
    ]);
    console.log(formatTable(['', 'WORLD', 'SIZE', '.TWLD', 'MODIFIED'], rows));
    return;
  }

  if (sub === 'select' || sub === 'use') {
    const res = rest[0]
      ? await setActiveWorld(ctx, rest[0])
      : await pickOrCreateWorld(ctx, 'Switch active world');
    if (flags.json) return printJson(res);
    console.log(`${style.green('✓')} Active world set to ${style.bold(res.name)}${res.exists ? '' : style.dim(' (auto-create on boot)')}`);
    const st = await getStatus(ctx);
    if (st.active === 'active' && isInteractive() && (await confirm('Restart server now to load this world?', false))) {
      await serviceAction(ctx, 'restart');
      console.log(`${style.green('✓')} Service restarted.`);
    }
    return;
  }

  if (sub === 'backup') {
    const file = await backupWorld(ctx, rest[0]);
    if (flags.json) return printJson({ backup: file });
    console.log(`${style.green('✓')} World backup created: ${style.bold(file)}`);
    return;
  }

  if (sub === 'backups') {
    const data = await listWorldBackups(ctx);
    if (flags.json) return printJson(data);
    if (!data.backups.length) {
      console.log(style.dim('No world backups found.'));
      return;
    }
    const rows = data.backups.map((b) => [b.world, b.file, formatBytes(b.size), formatDate(b.time)]);
    console.log(formatTable(['WORLD', 'BACKUP FILE', 'SIZE', 'CREATED'], rows));
    return;
  }

  if (sub === 'restore') {
    let target = rest[0];
    if (!target) {
      const { backups } = await listWorldBackups(ctx);
      if (!backups.length) throw new Error('No world backups available to restore');
      target = await selectOne(
        'Select backup to restore (server must be stopped)',
        backups.map((b) => ({
          label: b.file,
          hint: `${formatBytes(b.size)} · ${formatDate(b.time)}`,
          value: b.file,
        })),
      );
    }
    const res = await restoreWorldBackup(ctx, target);
    if (flags.json) return printJson(res);
    console.log(`${style.green('✓')} Restored ${style.bold(res.restored)}${res.safetyBackup ? style.dim(` (previous state saved as ${res.safetyBackup})`) : ''}`);
    return;
  }

  throw new Error(`Unknown world subcommand: ${sub}`);
}

async function handleInstall(ctx, flags) {
  let worldname = flags.world ? String(flags.world) : '';
  let size = flags.size ? String(flags.size) : '';
  let difficulty = flags.difficulty !== undefined ? String(flags.difficulty) : '';
  let port = flags.port ? parseInt(String(flags.port), 10) : 7777;
  let maxplayers = flags.maxplayers ? parseInt(String(flags.maxplayers), 10) : 8;
  let password = flags.password ? String(flags.password) : '';

  if (isInteractive() && !worldname && !flags.json) {
    worldname = await promptText('Initial world name', 'World');
    size = await selectOne('World size', [
      { label: 'Small (1)', value: '1' },
      { label: 'Medium (2)', value: '2' },
      { label: 'Large (3)', value: '3' },
    ], 1);
    difficulty = await selectOne('Difficulty', [
      { label: 'Classic (0)', value: '0' },
      { label: 'Expert (1)', value: '1' },
      { label: 'Master (2)', value: '2' },
      { label: 'Journey (3)', value: '3' },
    ], 1);
    port = parseInt(await promptText('Server port', String(port)), 10) || 7777;
    password = await promptText('Server password (optional)', '');
  }

  if (flags.cn) {
    const s = ctx.loadSettings();
    s.region = 'cn';
    ctx.saveSettings(s);
  }

  const res = await installServer(
    ctx,
    {
      worldname: worldname || 'World',
      size: size || '2',
      difficulty: difficulty || '0',
      port,
      maxplayers,
      password,
      version: flags.version && typeof flags.version === 'string' ? flags.version : '',
      steamcmd: !flags['no-steamcmd'],
      start: !flags['no-start'],
    },
    (ev) => {
      if (flags.json) return;
      if (ev.state === 'progress') {
        renderProgress('tModLoader.zip', ev.progress);
      } else {
        clearProgressLine();
        const tag =
          ev.state === 'ok'
            ? style.green('✓')
            : ev.state === 'skip'
              ? style.dim('–')
              : ev.state === 'warn'
                ? style.yellow('!')
                : style.cyan('·');
        console.log(`${tag} ${ev.step}${ev.info ? style.dim(` (${ev.info})`) : ''}`);
      }
    },
  );
  if (flags.json) return printJson(res);
  console.log(`\n${style.green('✓')} Installation finished (${res.version || 'existing'}) in ${res.tmodDir}`);
}

async function handleUpgrade(ctx, subArgs, flags) {
  const requested = subArgs[0] || '';
  if (!requested && isInteractive() && !flags.json) {
    const [local, latest] = await Promise.all([getLocalTmlVersion(ctx), fetchLatestRelease(ctx)]);
    console.log(`Current: ${style.bold(local || 'unknown')}   Latest: ${style.cyan(latest.tag)}`);
    if (!(await confirm(`Upgrade tModLoader engine to ${latest.tag}?`, true))) return;
  }

  const res = await upgradeEngine(ctx, {
    version: requested,
    onEvent(ev) {
      if (flags.json) return;
      if (ev.step === 'download:progress') {
        renderProgress('tModLoader.zip', ev.progress);
      } else {
        clearProgressLine();
        console.log(`${style.cyan('·')} ${ev.step}${ev.to ? ` → ${ev.to}` : ''}`);
      }
    },
  });
  clearProgressLine();
  if (flags.json) return printJson(res);
  if (res.status === 'up-to-date') console.log(`${style.green('✓')} Already on ${res.to}.`);
  else if (res.status === 'rolled-back') console.log(`${style.yellow('!')} Health check failed; rolled back to ${res.from || 'previous version'}.`);
  else console.log(`${style.green('✓')} Upgraded ${res.from || '?'} → ${style.bold(res.to)}.`);
}

function handleConfig(ctx, subArgs, flags) {
  const sub = subArgs[0] || 'show';
  if (sub === 'show') {
    const payload = {
      tmodDir: ctx.tmodDir,
      service: ctx.service,
      region: ctx.region,
      steamApiBase: ctx.steamApiBase,
      ghProxy: ctx.ghProxy || null,
      hasSteamApiKey: Boolean(ctx.steamApiKey),
      configPath: ctx.configPath,
    };
    if (flags.json) return printJson(payload);
    for (const [k, v] of Object.entries(payload)) {
      console.log(`  ${k.padEnd(15)}: ${v ?? style.dim('(unset)')}`);
    }
    return;
  }

  if (sub === 'set') {
    const key = subArgs[1];
    const value = subArgs[2];
    if (!key || value === undefined) throw new Error('Usage: tmlctl config set <region|steamApiKey|ghProxy> <value>');
    const settings = ctx.loadSettings();
    if (key === 'region') {
      if (value !== 'cn' && value !== 'intl') throw new Error('region must be "cn" or "intl"');
      settings.region = value;
    } else if (key === 'steamApiKey') {
      if (value && !/^[A-Fa-f0-9]{32}$/.test(value)) throw new Error('steamApiKey must be 32 hex characters');
      settings.steamApiKey = value;
    } else if (key === 'ghProxy') {
      settings.ghProxy = value.replace(/\/+$/, '');
    } else {
      throw new Error(`Unsupported config key: ${key}. Allowed: region, steamApiKey, ghProxy`);
    }
    ctx.saveSettings(settings);
    console.log(`${style.green('✓')} Updated ${style.bold(key)} in ${ctx.configPath}`);
    return;
  }

  throw new Error(`Unknown config subcommand: ${sub}`);
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];

  if (flags.version && !cmd) {
    console.log(pkg.version);
    return;
  }
  if (!cmd || cmd === 'help' || flags.help) {
    printHelp();
    return;
  }

  const ctx = createContext({
    tmodDir: typeof flags.dir === 'string' ? flags.dir : undefined,
    service: typeof flags.service === 'string' ? flags.service : undefined,
    region: flags.cn ? 'cn' : undefined,
  });

  switch (cmd) {
    case 'start':
      await handleStart(ctx, flags);
      break;
    case 'stop':
    case 'restart': {
      const res = await serviceAction(ctx, cmd);
      if (flags.json) return printJson(res);
      if (res.backedUp) console.log(`${style.dim(`↳ Auto-backed up world: ${res.backedUp}`)}`);
      console.log(`${style.green('✓')} Service ${ctx.service}: ${cmd}`);
      break;
    }
    case 'status':
      await handleStatus(ctx, flags);
      break;
    case 'logs':
      if (flags.follow) {
        const child = streamLogs(ctx, flags.lines || 60);
        await new Promise((resolve) => child.on('close', resolve));
      } else {
        process.stdout.write(await getLogs(ctx, flags.lines || 120));
      }
      break;
    case 'cmd':
    case 'console': {
      const text = positionals.slice(1).join(' ');
      if (!text) throw new Error('Usage: tmlctl cmd <server-command>');
      await sendConsoleCommand(ctx, text);
      if (flags.json) return printJson({ ok: true, command: text });
      console.log(`${style.green('✓')} Sent: ${text}`);
      break;
    }
    case 'mod':
    case 'mods':
      await handleMod(ctx, positionals.slice(1), flags);
      break;
    case 'world':
    case 'worlds':
      await handleWorld(ctx, positionals.slice(1), flags);
      break;
    case 'install':
      await handleInstall(ctx, flags);
      break;
    case 'upgrade':
      await handleUpgrade(ctx, positionals.slice(1), flags);
      break;
    case 'config':
      handleConfig(ctx, positionals.slice(1), flags);
      break;
    default:
      throw new Error(`Unknown command: ${cmd}. Run "tmlctl help" for usage.`);
  }
}

main().catch((err) => {
  if (err instanceof CancelledError) {
    process.stdout.write('\n');
    process.exit(130);
  }
  console.error(`${style.red('Error:')} ${err?.message || err}`);
  process.exit(1);
});
