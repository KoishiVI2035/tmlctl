import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  createContext,
  disableMods,
  enableMods,
  extractWorkshopId,
  ghDownloadUrls,
  listMods,
  listWorlds,
  normVer,
  noTraverse,
  parseServerConfig,
  readTmodMeta,
  serializeServerConfig,
  setActiveWorld,
  verCmp,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, '../bin/tmlctl.js');

/**
 * Encode a UTF-8 string using .NET BinaryWriter 7-bit length prefixing.
 */
function encodeNetString(str) {
  const payload = Buffer.from(str, 'utf8');
  const lenBytes = [];
  let n = payload.length;
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n > 0) b |= 0x80;
    lenBytes.push(b);
  } while (n > 0);
  return Buffer.concat([Buffer.from(lenBytes), payload]);
}

/**
 * Build a valid synthetic .tmod binary buffer matching tModLoader's archive layout.
 */
function buildSyntheticTmod({
  tmlVersion = '2026.2.1.0',
  internalName = 'CalamityMod',
  version = '2.0.4.5',
  displayName = 'Calamity Mod',
  author = 'Fabsol',
  deps = ['Luminance@1.0.0', 'SubworldLibrary'],
  weakDeps = ['BossChecklist'],
}) {
  const infoParts = [
    encodeNetString('modReferences'),
    ...deps.map(encodeNetString),
    encodeNetString(''),
    encodeNetString('weakReferences'),
    ...weakDeps.map(encodeNetString),
    encodeNetString(''),
    encodeNetString('author'),
    encodeNetString(author),
    encodeNetString('displayName'),
    encodeNetString(displayName),
    // Trailing boolean flag without value string (verifies parser stops cleanly)
    encodeNetString('!hideCode'),
  ];
  const rawInfo = Buffer.concat(infoParts);
  const compressedInfo = zlib.deflateRawSync(rawInfo);

  const fileCountBuf = Buffer.alloc(4);
  fileCountBuf.writeInt32LE(1, 0);
  const ulBuf = Buffer.alloc(4);
  ulBuf.writeInt32LE(rawInfo.length, 0);
  const clBuf = Buffer.alloc(4);
  clBuf.writeInt32LE(compressedInfo.length, 0);

  return Buffer.concat([
    Buffer.from('TMOD', 'ascii'),
    encodeNetString(tmlVersion),
    Buffer.alloc(20 + 256 + 4),
    encodeNetString(internalName),
    encodeNetString(version),
    fileCountBuf,
    encodeNetString('Info'),
    ulBuf,
    clBuf,
    compressedInfo,
  ]);
}

test('readTmodMeta parses binary .tmod headers, displayName, author, and dependencies', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tmlctl-tmod-'));
  try {
    const file = path.join(dir, 'CalamityMod.tmod');
    await fsp.writeFile(file, buildSyntheticTmod({}));
    const meta = await readTmodMeta(file);
    assert.equal(meta.internalName, 'CalamityMod');
    assert.equal(meta.displayName, 'Calamity Mod');
    assert.equal(meta.version, '2.0.4.5');
    assert.equal(meta.tmlVersion, '2026.2.1.0');
    assert.equal(meta.author, 'Fabsol');
    assert.deepEqual(meta.deps, ['Luminance', 'SubworldLibrary']);
    assert.deepEqual(meta.weakDeps, ['BossChecklist']);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('extractWorkshopId accepts raw numeric IDs and full Steam Workshop URLs', () => {
  assert.equal(extractWorkshopId('2824688072'), '2824688072');
  assert.equal(
    extractWorkshopId('https://steamcommunity.com/sharedfiles/filedetails/?id=2824688072&searchtext=calamity'),
    '2824688072',
  );
  assert.equal(extractWorkshopId('not-a-valid-id'), null);
});

test('verCmp, normVer, noTraverse, and ghDownloadUrls behave accurately', () => {
  assert.ok(verCmp('2026.10.0', '2026.2.9') > 0);
  assert.equal(verCmp('1.2.0', '1.2'), 0);
  assert.equal(normVer('v2026.2.1'), '2026.2.1');
  assert.equal(noTraverse('CalamityMod'), true);
  assert.equal(noTraverse('../etc'), false);
  assert.equal(noTraverse('a/b'), false);

  const intlUrls = ghDownloadUrls(createContext({ tmodDir: os.tmpdir(), region: 'intl', ghProxy: '' }), '/x/y.zip');
  assert.ok(intlUrls[0].startsWith('https://github.com/'));

  const cnUrls = ghDownloadUrls(createContext({ tmodDir: os.tmpdir(), region: 'cn', ghProxy: '' }), '/x/y.zip');
  assert.ok(cnUrls[0].startsWith('https://gh-proxy.com/'));
  assert.ok(cnUrls[cnUrls.length - 1].startsWith('https://github.com/'));
});

test('serverconfig, worlds, mod listing, and dependency auto-enabling work end-to-end', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tmlctl-e2e-'));
  try {
    const ctx = createContext({ tmodDir: dir });
    await fsp.mkdir(ctx.worldsDir, { recursive: true });
    await fsp.mkdir(ctx.modsDir, { recursive: true });

    await fsp.writeFile(path.join(ctx.worldsDir, 'Alpha.wld'), 'world-alpha');
    await fsp.writeFile(path.join(ctx.worldsDir, 'Alpha.twld'), 'twld-alpha');
    await fsp.writeFile(path.join(ctx.worldsDir, 'Beta.wld'), 'world-beta');

    await setActiveWorld(ctx, 'Beta');
    const worlds = await listWorlds(ctx);
    assert.equal(worlds.length, 2);
    assert.equal(worlds[0].name, 'Beta');
    assert.equal(worlds[0].active, true);

    const parsed = parseServerConfig(serializeServerConfig({ worldname: 'Beta', motd: ' Hello World ' }));
    assert.equal(parsed.motd, ' Hello World ');

    await fsp.writeFile(
      path.join(ctx.modsDir, 'CoreLib.tmod'),
      buildSyntheticTmod({ internalName: 'CoreLib', displayName: 'Core Library', version: '1.0.0', deps: [] }),
    );
    await fsp.writeFile(
      path.join(ctx.modsDir, 'MainMod.tmod'),
      buildSyntheticTmod({ internalName: 'MainMod', displayName: 'Main Mod', version: '2.1.0', deps: ['CoreLib'] }),
    );

    const en = await enableMods(ctx, ['mainmod']);
    assert.ok(en.enabled.includes('MainMod'));
    assert.ok(en.enabled.includes('CoreLib'));

    const listed = await listMods(ctx);
    assert.equal(listed.length, 2);
    assert.ok(listed.every((m) => m.enabled));

    const dis = await disableMods(ctx, ['MainMod']);
    assert.deepEqual(dis.removed, ['MainMod']);
    assert.deepEqual(dis.enabled, ['CoreLib']);

    // CLI smoke tests (--json)
    const modJson = JSON.parse(
      execFileSync(process.execPath, [CLI_BIN, 'mod', 'list', '--dir', dir, '--json'], { encoding: 'utf8' }),
    );
    assert.equal(modJson.mods.length, 2);

    const worldJson = JSON.parse(
      execFileSync(process.execPath, [CLI_BIN, 'world', 'list', '--dir', dir, '--json'], { encoding: 'utf8' }),
    );
    assert.equal(worldJson.worlds[0].name, 'Beta');

    const inspectJson = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_BIN, 'mod', 'inspect', path.join(ctx.modsDir, 'MainMod.tmod'), '--json'],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(inspectJson.displayName, 'Main Mod');
    assert.deepEqual(inspectJson.deps, ['CoreLib']);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('CLI help exits cleanly', () => {
  const out = execFileSync(process.execPath, [CLI_BIN, '--help'], { encoding: 'utf8' });
  assert.match(out, /tmlctl/);
  assert.match(out, /mod update/);
  assert.equal(fs.existsSync(CLI_BIN), true);
});
