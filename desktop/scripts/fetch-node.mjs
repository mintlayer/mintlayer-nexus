#!/usr/bin/env node
/**
 * Stages the pinned Node 22 LTS runtime binary into `desktop/binaries/node-<target_triple>[.exe]`.
 *
 * Modes:
 *  - `--local` (dev default when offline): copies the current running `process.execPath`.
 *  - default (CI / cross-packaging): downloads the official Node.js distribution archive for
 *    `--target <rust-target-triple>` and verifies its SHA-256 against official `SHASUMS256.txt`.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const binDir = join(repoRoot, 'desktop', 'binaries');
const versionsManifest = JSON.parse(readFileSync(join(repoRoot, 'versions.json'), 'utf8'));

const NODE_VERSION = process.env.NODE_DIST_VERSION || versionsManifest.node;
if (!NODE_VERSION) throw new Error('Node version is missing from versions.json');

function detectHostTriple() {
  const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8' });
  const match = /^host:\s*(\S+)/m.exec(out);
  if (!match) throw new Error('Could not detect host target triple from `rustc -vV`');
  return match[1];
}

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
}

const targetTriple = getArg('--target') || process.env.TAURI_ENV_TARGET_TRIPLE || detectHostTriple();
const useLocal = process.argv.includes('--local');
const isWin = targetTriple.includes('windows');
const destPath = join(binDir, `node-${targetTriple}${isWin ? '.exe' : ''}`);
const versionPath = `${destPath}.version`;

mkdirSync(binDir, { recursive: true });

if (useLocal) {
  rmSync(versionPath, { force: true });
  copyFileSync(process.execPath, destPath);
  if (!isWin) chmodSync(destPath, 0o755);
  console.log(`[fetch-node] Copied local Node (${process.version}) -> ${destPath}`);
  process.exit(0);
}

if (!process.argv.includes('--force') && existsSync(destPath) && statSync(destPath).size > 1_000_000
    && existsSync(versionPath) && readFileSync(versionPath, 'utf8') === NODE_VERSION) {
  console.log(`[fetch-node] Node ${NODE_VERSION} already staged at ${destPath}`);
  process.exit(0);
}

const TARGET_MAP = {
  'x86_64-unknown-linux-gnu':   { plat: 'linux-x64',    ext: 'tar.gz', innerBin: 'bin/node' },
  'aarch64-unknown-linux-gnu':  { plat: 'linux-arm64',  ext: 'tar.gz', innerBin: 'bin/node' },
  'x86_64-apple-darwin':        { plat: 'darwin-x64',   ext: 'tar.gz', innerBin: 'bin/node' },
  'aarch64-apple-darwin':       { plat: 'darwin-arm64', ext: 'tar.gz', innerBin: 'bin/node' },
  'x86_64-pc-windows-msvc':     { plat: 'win-x64',      ext: 'zip',    innerBin: 'node.exe' },
  'aarch64-pc-windows-msvc':    { plat: 'win-arm64',    ext: 'zip',    innerBin: 'node.exe' },
};

const spec = TARGET_MAP[targetTriple];
if (!spec) {
  throw new Error(`Unsupported target triple for Node distribution: ${targetTriple}`);
}

const archiveStem = `node-${NODE_VERSION}-${spec.plat}`;
const archiveName = `${archiveStem}.${spec.ext}`;
const baseUrl = `https://nodejs.org/dist/${NODE_VERSION}`;

async function downloadBuffer(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  console.log(`[fetch-node] Downloading ${baseUrl}/${archiveName}…`);
  const [shasumsBuf, archiveBuf] = await Promise.all([
    downloadBuffer(`${baseUrl}/SHASUMS256.txt`),
    downloadBuffer(`${baseUrl}/${archiveName}`),
  ]);

  const shasumsText = shasumsBuf.toString('utf8');
  const expectedLine = shasumsText
    .split('\n')
    .find((line) => line.trim().endsWith(`  ${archiveName}`));
  if (!expectedLine) {
    throw new Error(`Could not find SHA-256 entry for ${archiveName} in SHASUMS256.txt`);
  }
  const expectedHash = expectedLine.trim().split(/\s+/)[0];
  const actualHash = createHash('sha256').update(archiveBuf).digest('hex');
  if (actualHash !== expectedHash) {
    throw new Error(`SHA-256 mismatch for ${archiveName}: expected ${expectedHash}, got ${actualHash}`);
  }
  console.log(`[fetch-node] Verified SHA-256 (${actualHash.slice(0, 16)}…)`);

  const tmp = mkdtempSync(join(tmpdir(), 'ml-node-dist-'));
  try {
    const archivePath = join(tmp, archiveName);
    writeFileSync(archivePath, archiveBuf);
    if (process.platform === 'win32') {
      // Explicitly invoke System32\tar.exe (bsdtar/libarchive) rather than Git Bash's /usr/bin/tar
      // (GNU tar), which treats `C:\...` drive letters as remote hosts and cannot unpack `.zip`.
      const winTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      execFileSync(winTar, [spec.ext === 'tar.gz' ? '-xzf' : '-xf', archivePath, '-C', tmp]);
    } else if (spec.ext === 'tar.gz') {
      execFileSync('tar', ['-xzf', archivePath, '-C', tmp]);
    } else {
      execFileSync('unzip', ['-q', archivePath, '-d', tmp]);
    }

    const extractedBin = join(tmp, archiveStem, spec.innerBin);
    rmSync(versionPath, { force: true });
    copyFileSync(extractedBin, destPath);
    if (!isWin) chmodSync(destPath, 0o755);
    writeFileSync(versionPath, NODE_VERSION);
    console.log(`[fetch-node] Staged verified Node ${NODE_VERSION} -> ${destPath}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[fetch-node] Failed:', err);
  process.exit(1);
});
