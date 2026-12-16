#!/usr/bin/env node
/**
 * Stages the pinned Bitcoin Core 25.2 `bitcoind` binary into `desktop/binaries/bitcoind-<target_triple>[.exe]`.
 *
 * Pinned to Core 25.x because `bdk-wallet` (`core-rpc` 0.17) expects Core 25's `warnings` string format.
 *
 * Modes:
 *  - `--local`: uses `BITCOIND_BIN`, or extracts from a locally cached `bitcoin/bitcoin:25` Docker image,
 *    or falls back to downloading official Bitcoin Core 25.2 (or `--stub` if offline in dev).
 *  - `--stub`: writes a non-release dev stub marker (rejected by `stage-daemons.mjs --verify-release`).
 *  - default (CI / release): downloads official Bitcoin Core 25.2 from bitcoincore.org and verifies
 *    its SHA-256 against official `SHA256SUMS`.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const binDir = join(repoRoot, 'desktop', 'binaries');
const versionsManifest = JSON.parse(readFileSync(join(repoRoot, 'versions.json'), 'utf8'));

const BITCOIN_CORE_VERSION = process.env.BITCOIN_CORE_VERSION || versionsManifest.bitcoinCore || '25.2';
const STUB_MARKER = 'ML_NEXUS_DEV_STUB_BINARY';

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
const useStub = process.argv.includes('--stub');
const isWin = targetTriple.includes('windows');
const ext = isWin ? '.exe' : '';
const destPath = join(binDir, `bitcoind-${targetTriple}${ext}`);

mkdirSync(binDir, { recursive: true });

function writeStub() {
  const stub = isWin
    ? `@echo off\r\necho ${STUB_MARKER}: bitcoind\r\nexit /b 1\r\n`
    : `#!/bin/sh\necho "${STUB_MARKER}: bitcoind (run node desktop/scripts/fetch-bitcoind.mjs to download Bitcoin Core ${BITCOIN_CORE_VERSION})" >&2\nexit 1\n`;
  writeFileSync(destPath, stub);
  if (!isWin) chmodSync(destPath, 0o755);
  console.log(`[fetch-bitcoind] Created dev stub -> ${destPath}`);
}

if (useStub) {
  writeStub();
  process.exit(0);
}

if (useLocal) {
  // Keep an already-staged real bitcoind binary
  if (existsSync(destPath) && !readFileSync(destPath).includes(Buffer.from(STUB_MARKER))) {
    console.log(`[fetch-bitcoind] Real bitcoind already staged at ${destPath}`);
    process.exit(0);
  }

  if (process.env.BITCOIND_BIN && existsSync(process.env.BITCOIND_BIN)) {
    copyFileSync(process.env.BITCOIND_BIN, destPath);
    if (!isWin) chmodSync(destPath, 0o755);
    console.log(`[fetch-bitcoind] Copied BITCOIND_BIN -> ${destPath}`);
    process.exit(0);
  }

  // On Linux dev machines, try extracting from locally cached `bitcoin/bitcoin:25` Docker image
  if (process.platform === 'linux') {
    const image = process.env.BITCOIND_IMAGE || 'bitcoin/bitcoin:25';
    let cid = '';
    try {
      cid = execFileSync('docker', ['create', image], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      let copied = false;
      for (const candidate of [
        `/opt/bitcoin-${BITCOIN_CORE_VERSION}/bin/bitcoind`,
        '/opt/bitcoin-25.2/bin/bitcoind',
        '/opt/bitcoin-25.1/bin/bitcoind',
        '/opt/bitcoin-25.0/bin/bitcoind',
        '/usr/local/bin/bitcoind',
        '/usr/bin/bitcoind',
      ]) {
        try {
          execFileSync('docker', ['cp', `${cid}:${candidate}`, destPath], { stdio: 'ignore' });
          copied = true;
          break;
        } catch {
          /* try next path */
        }
      }
      if (copied) {
        chmodSync(destPath, 0o755);
        console.log(`[fetch-bitcoind] Extracted real bitcoind from local Docker image ${image}`);
        process.exit(0);
      }
    } catch {
      /* fall through to download or stub */
    } finally {
      if (cid) {
        try {
          execFileSync('docker', ['rm', '-f', cid], { stdio: 'ignore' });
        } catch {}
      }
    }
  }
}

const TARGET_MAP = {
  'x86_64-unknown-linux-gnu':  { suffix: 'x86_64-linux-gnu.tar.gz',  ext: 'tar.gz', innerBin: 'bin/bitcoind' },
  'aarch64-unknown-linux-gnu': { suffix: 'aarch64-linux-gnu.tar.gz', ext: 'tar.gz', innerBin: 'bin/bitcoind' },
  'x86_64-apple-darwin':       { suffix: 'x86_64-apple-darwin.tar.gz', ext: 'tar.gz', innerBin: 'bin/bitcoind' },
  'aarch64-apple-darwin':      { suffix: 'arm64-apple-darwin.tar.gz',  ext: 'tar.gz', innerBin: 'bin/bitcoind' },
  'x86_64-pc-windows-msvc':    { suffix: 'win64.zip',                ext: 'zip',    innerBin: 'bin/bitcoind.exe' },
};

const spec = TARGET_MAP[targetTriple];
if (
  !useLocal &&
  !process.argv.includes('--force') &&
  existsSync(destPath) &&
  !readFileSync(destPath).includes(Buffer.from(STUB_MARKER))
) {
  console.log(`[fetch-bitcoind] Real bitcoind already staged at ${destPath}`);
  process.exit(0);
}
if (!spec) {
  if (useLocal) {
    writeStub();
    process.exit(0);
  }
  throw new Error(`Unsupported target triple for Bitcoin Core distribution: ${targetTriple}`);
}

const archiveName = `bitcoin-${BITCOIN_CORE_VERSION}-${spec.suffix}`;
const baseUrl = `https://bitcoincore.org/bin/bitcoin-core-${BITCOIN_CORE_VERSION}`;

async function downloadBuffer(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  console.log(`[fetch-bitcoind] Downloading ${baseUrl}/${archiveName}…`);
  const [shasumsBuf, archiveBuf] = await Promise.all([
    downloadBuffer(`${baseUrl}/SHA256SUMS`),
    downloadBuffer(`${baseUrl}/${archiveName}`),
  ]);

  const shasumsText = shasumsBuf.toString('utf8');
  const expectedLine = shasumsText
    .split('\n')
    .find((line) => line.trim().endsWith(`  ${archiveName}`));
  if (!expectedLine) {
    throw new Error(`Could not find SHA-256 entry for ${archiveName} in SHA256SUMS`);
  }
  const expectedHash = expectedLine.trim().split(/\s+/)[0];
  const actualHash = createHash('sha256').update(archiveBuf).digest('hex');
  if (actualHash !== expectedHash) {
    throw new Error(`SHA-256 mismatch for ${archiveName}: expected ${expectedHash}, got ${actualHash}`);
  }
  console.log(`[fetch-bitcoind] Verified SHA-256 (${actualHash.slice(0, 16)}…)`);

  const tmp = mkdtempSync(join(tmpdir(), 'ml-bitcoind-dist-'));
  try {
    const archivePath = join(tmp, archiveName);
    writeFileSync(archivePath, archiveBuf);
    if (process.platform === 'win32') {
      const winTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      execFileSync(winTar, [spec.ext === 'tar.gz' ? '-xzf' : '-xf', archivePath, '-C', tmp]);
    } else if (spec.ext === 'tar.gz') {
      execFileSync('tar', ['-xzf', archivePath, '-C', tmp]);
    } else {
      execFileSync('unzip', ['-q', archivePath, '-d', tmp]);
    }

    const extractedBin = join(tmp, `bitcoin-${BITCOIN_CORE_VERSION}`, spec.innerBin);
    copyFileSync(extractedBin, destPath);
    if (!isWin) chmodSync(destPath, 0o755);
    console.log(`[fetch-bitcoind] Staged verified Bitcoin Core ${BITCOIN_CORE_VERSION} -> ${destPath}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  if (useLocal) {
    console.warn(`[fetch-bitcoind] Offline or unavailable (${err.message}); staging dev stub instead.`);
    writeStub();
    process.exit(0);
  }
  console.error('[fetch-bitcoind] Failed:', err);
  process.exit(1);
});
