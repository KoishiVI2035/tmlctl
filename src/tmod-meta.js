import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const LIST_TAGS = new Set([
  'dllReferences',
  'modReferences',
  'weakReferences',
  'sortAfter',
  'sortBefore',
]);

const STOP_TAGS = new Set(['displayName', 'description', 'homepage', 'buildVersion']);

const tmodCache = new Map();

/**
 * Read a .NET BinaryWriter 7-bit length-prefixed UTF-8 string from a Buffer.
 */
export function readNetString(buf, pos) {
  let len = 0;
  let shift = 0;
  let byte = 0;
  do {
    if (pos >= buf.length) {
      throw new RangeError('Unexpected EOF while reading 7-bit string length');
    }
    byte = buf[pos++];
    len |= (byte & 0x7f) << shift;
    shift += 7;
    if (shift > 35) {
      throw new RangeError('Invalid 7-bit encoded integer length');
    }
  } while (byte & 0x80);

  if (pos + len > buf.length) {
    throw new RangeError('Unexpected EOF while reading UTF-8 string payload');
  }
  return { str: buf.toString('utf8', pos, pos + len), next: pos + len };
}

/**
 * Parse a .tmod archive directly from disk without launching tModLoader.
 * Extracts displayName, version, tModLoader version, author, and hard/weak mod dependencies.
 */
export async function readTmodMeta(filePath, fallbackName) {
  const internalFallback = fallbackName || path.basename(filePath, '.tmod');
  let fd;
  try {
    fd = await fsp.open(filePath, 'r');
    const buf = Buffer.alloc(4 * 1024 * 1024);
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    const b = buf.subarray(0, bytesRead);

    if (b.length < 4 || b.toString('ascii', 0, 4) !== 'TMOD') {
      return {
        internalName: internalFallback,
        displayName: internalFallback,
        version: '',
        tmlVersion: '',
        author: '',
        deps: [],
        weakDeps: [],
      };
    }

    let pos = 4;
    let r = readNetString(b, pos);
    const tmlVersion = r.str;
    pos = r.next;

    // SHA1 hash (20) + RSA signature (256) + dataLength (4)
    pos += 20 + 256 + 4;

    r = readNetString(b, pos);
    const internalName = r.str || internalFallback;
    pos = r.next;

    r = readNetString(b, pos);
    const version = r.str;
    pos = r.next;

    const fileCount = b.readInt32LE(pos);
    pos += 4;

    let offset = 0;
    let infoEntry = null;
    for (let i = 0; i < fileCount; i++) {
      r = readNetString(b, pos);
      const filename = r.str;
      pos = r.next;
      const uncompressedLen = b.readInt32LE(pos);
      pos += 4;
      const compressedLen = b.readInt32LE(pos);
      pos += 4;
      if (filename === 'Info') {
        infoEntry = { offset, uncompressedLen, compressedLen };
      }
      offset += compressedLen;
    }

    let displayName = internalName;
    let author = '';
    const deps = [];
    const weakDeps = [];

    if (infoEntry && infoEntry.compressedLen > 0) {
      const payload = Buffer.alloc(infoEntry.compressedLen);
      await fd.read(payload, 0, infoEntry.compressedLen, pos + infoEntry.offset);

      let raw = payload;
      if (infoEntry.compressedLen !== infoEntry.uncompressedLen) {
        try {
          raw = zlib.inflateRawSync(payload);
        } catch {
          try {
            raw = zlib.inflateSync(payload);
          } catch {
            raw = payload;
          }
        }
      }

      let p = 0;
      let done = false;
      while (p < raw.length && !done) {
        const kr = readNetString(raw, p);
        p = kr.next;
        const tag = kr.str;
        if (!tag) continue;

        if (LIST_TAGS.has(tag)) {
          const items = [];
          while (p < raw.length) {
            const it = readNetString(raw, p);
            p = it.next;
            if (it.str === '') break;
            items.push(it.str);
          }
          if (tag === 'modReferences') {
            for (const item of items) deps.push(item.split('@')[0]);
          } else if (tag === 'weakReferences') {
            for (const item of items) weakDeps.push(item.split('@')[0]);
          }
        } else {
          const vr = readNetString(raw, p);
          p = vr.next;
          if (tag === 'displayName') displayName = vr.str;
          else if (tag === 'author') author = vr.str;
          if (STOP_TAGS.has(tag)) done = true;
        }
      }
    }

    if (!displayName || displayName.length > 80 || [...displayName].some((c) => c.charCodeAt(0) < 32)) {
      displayName = internalName;
    }

    return { internalName, displayName, version, tmlVersion, author, deps, weakDeps };
  } catch {
    return {
      internalName: internalFallback,
      displayName: internalFallback,
      version: '',
      tmlVersion: '',
      author: '',
      deps: [],
      weakDeps: [],
    };
  } finally {
    if (fd) {
      await fd.close().catch(() => {});
    }
  }
}

/**
 * Cached wrapper around readTmodMeta keyed by file path and mtimeMs.
 */
export async function getTmodMeta(filePath, fallbackName) {
  try {
    const st = await fsp.stat(filePath);
    const cached = tmodCache.get(filePath);
    if (cached && cached.mtime === st.mtimeMs) {
      const { mtime: _, ...meta } = cached;
      return meta;
    }
    const meta = await readTmodMeta(filePath, fallbackName);
    tmodCache.set(filePath, { mtime: st.mtimeMs, ...meta });
    return meta;
  } catch {
    const name = fallbackName || path.basename(filePath, '.tmod');
    return {
      internalName: name,
      displayName: name,
      version: '',
      tmlVersion: '',
      author: '',
      deps: [],
      weakDeps: [],
    };
  }
}

export function clearTmodCache() {
  tmodCache.clear();
}
