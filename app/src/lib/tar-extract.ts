/**
 * Pure-Node .tgz (gzipped tar) extractor for cross-platform plugin installs.
 *
 * Removes POSIX CLI dependencies (`tar`, `find`, `cp`) so plugin archives
 * extract identically on Linux, macOS, and Windows (Tauri desktop + Docker).
 *
 * Security hardening:
 *  - Rejects symlinks, hardlinks, FIFOs, and device nodes before touching disk.
 *  - Caps decompressed archive size to prevent gzip-bomb OOMs.
 *  - Validates every resolved output path stays strictly inside `destDir`.
 */

import { gunzipSync } from 'node:zlib';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

/** Maximum decompressed tar stream size (128 MiB; raw upload limit is 50 MiB). */
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;

function readCString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function readOctal(buf: Buffer, start: number, len: number): number {
  const raw = readCString(buf, start, len).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid tar octal header field: "${raw}"`);
  }
  return parseInt(raw, 8);
}

/** Parse PAX extended header records (`<len> <key>=<value>\n`). */
function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const text = data.toString('utf8');
  let pos = 0;
  while (pos < text.length) {
    const spaceIdx = text.indexOf(' ', pos);
    if (spaceIdx === -1) break;
    const recLen = parseInt(text.slice(pos, spaceIdx), 10);
    if (!Number.isFinite(recLen) || recLen <= 0) break;
    // PAX record length is measured in UTF-8 bytes; slice from byte buffer for multi-byte safety
    const recBuf = Buffer.from(text.slice(pos), 'utf8').subarray(0, recLen);
    const recStr = recBuf.toString('utf8');
    const sp = recStr.indexOf(' ');
    if (sp !== -1) {
      const body = recStr.slice(sp + 1).replace(/\n$/, '');
      const eq = body.indexOf('=');
      if (eq !== -1) {
        out[body.slice(0, eq)] = body.slice(eq + 1);
      }
    }
    pos += recStr.length;
  }
  return out;
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function verifyTarChecksum(header: Buffer): boolean {
  const stored = readOctal(header, 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i];
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  return stored === unsignedSum || stored === signedSum;
}

/**
 * Resolve a tar entry relative path safely inside `realDestDir`, throwing if
 * it is absolute, contains traversal segments, or escapes `realDestDir`.
 */
function resolveSafeEntryPath(realDestDir: string, rawName: string): string | null {
  if (rawName.includes('\0')) {
    throw new Error('Archive entry contains NUL byte');
  }
  // Normalize Windows backslashes so an archive crafted with `..\` cannot escape on win32
  const normalized = rawName.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.') return null;
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Archive contains path escaping extraction directory: ${rawName}`);
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`Archive contains path escaping extraction directory: ${rawName}`);
    }
  }
  const target = resolve(realDestDir, ...segments);
  const prefix = realDestDir.endsWith(sep) ? realDestDir : realDestDir + sep;
  if (target !== realDestDir && !target.startsWith(prefix)) {
    throw new Error(`Archive contains path escaping extraction directory: ${rawName}`);
  }
  return target;
}

/**
 * Decompress and extract a `.tgz` Buffer into `destDir`.
 */
export function extractTgzArchive(tgzBuffer: Buffer, destDir: string): void {
  let tarBuf: Buffer;
  try {
    tarBuf = gunzipSync(tgzBuffer, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  } catch (err) {
    throw new Error(`Failed to extract archive: ${(err as Error).message}`);
  }

  if (tarBuf.length === 0 || tarBuf.length % 512 !== 0) {
    // Valid tar archives are 512-byte block aligned (allow trailing padding if at least 1 block)
    if (tarBuf.length < 512) {
      throw new Error('Failed to extract archive: truncated tar stream');
    }
  }

  mkdirSync(destDir, { recursive: true });
  const realDest = realpathSync(destDir);

  let offset = 0;
  let nextLongName: string | null = null;
  let nextPax: Record<string, string> = {};
  let globalPax: Record<string, string> = {};

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    if (isZeroBlock(header)) {
      break;
    }

    if (!verifyTarChecksum(header)) {
      throw new Error('Failed to extract archive: invalid tar header checksum');
    }

    const typeFlagByte = header[156];
    const typeFlag = typeFlagByte === 0 ? '0' : String.fromCharCode(typeFlagByte);

    const paxSize = nextPax.size ?? globalPax.size;
    const size = paxSize !== undefined ? parseInt(paxSize, 10) : readOctal(header, 124, 12);
    if (!Number.isFinite(size) || size < 0 || offset + size > tarBuf.length) {
      throw new Error('Failed to extract archive: entry size exceeds archive bounds');
    }

    const data = tarBuf.subarray(offset, offset + size);
    const paddedBlocks = Math.ceil(size / 512) * 512;
    offset += paddedBlocks;

    // GNU LongLink: payload holds the full path of the NEXT entry
    if (typeFlag === 'L') {
      nextLongName = readCString(data, 0, data.length);
      continue;
    }
    // PAX extended header for NEXT entry
    if (typeFlag === 'x') {
      nextPax = parsePaxRecords(data);
      continue;
    }
    // PAX global extended header
    if (typeFlag === 'g') {
      globalPax = { ...globalPax, ...parsePaxRecords(data) };
      continue;
    }

    // Consume per-entry overrides
    const ustarName = readCString(header, 0, 100);
    const ustarPrefix = readCString(header, 345, 155);
    const combinedUstar = ustarPrefix ? `${ustarPrefix}/${ustarName}` : ustarName;
    const entryName = nextPax.path ?? nextLongName ?? globalPax.path ?? combinedUstar;
    nextLongName = null;
    nextPax = {};

    // Reject symlinks ('2'), hardlinks ('1'), char/block devices ('3','4'), FIFOs ('6')
    if (typeFlag === '1' || typeFlag === '2' || typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      throw new Error(`Archive contains path escaping extraction directory (unsupported link/device entry: ${entryName})`);
    }

    const targetPath = resolveSafeEntryPath(realDest, entryName);
    if (!targetPath) continue;

    if (typeFlag === '5') {
      mkdirSync(targetPath, { recursive: true });
      // Verify directory didn't traverse a pre-existing symlink
      const realDir = realpathSync(targetPath);
      if (realDir !== realDest && !realDir.startsWith(realDest + sep)) {
        throw new Error(`Archive contains path escaping extraction directory: ${entryName}`);
      }
    } else if (typeFlag === '0') {
      const parent = dirname(targetPath);
      mkdirSync(parent, { recursive: true });
      const realParent = realpathSync(parent);
      if (realParent !== realDest && !realParent.startsWith(realDest + sep)) {
        throw new Error(`Archive contains path escaping extraction directory: ${entryName}`);
      }
      writeFileSync(targetPath, data);
    }
    // Ignore unknown/vendor metadata headers (e.g. Solaris/macOS extended attributes if non-link)
  }
}
