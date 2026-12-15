#!/usr/bin/env node
/**
 * Stages the Mintlayer & Bitcoin Rust daemon binaries into `desktop/binaries/<daemon>-<target_triple>[.exe]`:
 *  - `node-daemon`
 *  - `wallet-rpc-daemon`
 *  - `api-blockchain-scanner-daemon`
 *  - `api-web-server`
 *  - `bdk-wallet` (built natively from `./bdk-wallet` in this repository or extracted from Docker cache)
 *
 * Also verifies `bitcoind-<target_triple>[.exe]` when `--verify-release` is passed.
 *
 * Usage:
 *  - `node desktop/scripts/stage-daemons.mjs --from-dir /path/to/mintlayer-core/target/release`
 *  - `node desktop/scripts/stage-daemons.mjs --build-core /path/to/mintlayer-core`
 *  - `node desktop/scripts/stage-daemons.mjs --from-docker`
 *  - `node desktop/scripts/stage-daemons.mjs --stub` (dev/CI shell-check only; forbidden with `--verify-release`)
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const binDir = join(repoRoot, 'desktop', 'binaries');
const bdkDir = join(repoRoot, 'bdk-wallet');

const ML_DAEMONS = [
  'node-daemon',
  'wallet-rpc-daemon',
  'api-blockchain-scanner-daemon',
  'api-web-server',
];

const ALL_RELEASE_SIDECARS = [
  ...ML_DAEMONS,
  'bdk-wallet',
  'bitcoind',
];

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
const fromDir = getArg('--from-dir');
const buildCoreDir = getArg('--build-core');
const fromDocker = process.argv.includes('--from-docker');
const useStub = process.argv.includes('--stub');
const verifyRelease = process.argv.includes('--verify-release');
const isWin = targetTriple.includes('windows');
const ext = isWin ? '.exe' : '';

mkdirSync(binDir, { recursive: true });

function writeStubBinary(name) {
  const p = join(binDir, `${name}-${targetTriple}${ext}`);
  const stub = isWin
    ? `@echo off\r\necho ${STUB_MARKER}: ${name}\r\nexit /b 1\r\n`
    : `#!/bin/sh\necho "${STUB_MARKER}: ${name} (stage real binaries with --from-dir or --build-core)" >&2\nexit 1\n`;
  writeFileSync(p, stub);
  if (!isWin) chmodSync(p, 0o755);
}

function stageBdkWallet({ allowStubFallback = false } = {}) {
  const dst = join(binDir, `bdk-wallet-${targetTriple}${ext}`);
  if (existsSync(dst) && !readFileSync(dst).includes(Buffer.from(STUB_MARKER))) {
    return;
  }

  // Try prebuilt binary in bdk-wallet/target first
  for (const candidate of [
    join(bdkDir, 'target', targetTriple, 'release', `bdk-wallet${ext}`),
    join(bdkDir, 'target', 'release', `bdk-wallet${ext}`),
  ]) {
    if (existsSync(candidate)) {
      copyFileSync(candidate, dst);
      if (!isWin) chmodSync(dst, 0o755);
      console.log(`[stage-daemons] Staged bdk-wallet -> ${dst}`);
      return;
    }
  }

  // Try building bdk-wallet from ./bdk-wallet
  try {
    console.log(`[stage-daemons] Building bdk-wallet for ${targetTriple}…`);
    execFileSync(
      'cargo',
      ['build', '--release', '--target', targetTriple],
      { cwd: bdkDir, stdio: 'inherit' },
    );
    const built = join(bdkDir, 'target', targetTriple, 'release', `bdk-wallet${ext}`);
    copyFileSync(built, dst);
    if (!isWin) chmodSync(dst, 0o755);
    console.log(`[stage-daemons] Staged bdk-wallet -> ${dst}`);
    return;
  } catch (err) {
    if (!allowStubFallback) throw err;
    console.warn(`[stage-daemons] Could not build bdk-wallet (${err.message}); writing dev stub.`);
    writeStubBinary('bdk-wallet');
  }
}

if (verifyRelease) {
  for (const name of ALL_RELEASE_SIDECARS) {
    const p = join(binDir, `${name}-${targetTriple}${ext}`);
    if (!existsSync(p)) {
      throw new Error(`Release check failed: missing daemon sidecar ${p}`);
    }
    const content = readFileSync(p);
    if (content.includes(Buffer.from(STUB_MARKER))) {
      throw new Error(`Release check failed: ${p} is a dev stub, not a real binary!`);
    }
  }
  console.log(`[stage-daemons] Verified all ${ALL_RELEASE_SIDECARS.length} real daemon sidecars for ${targetTriple}`);
  process.exit(0);
}

if (fromDocker && process.platform === 'linux') {
  const imageNs = process.env.ML_DOCKER_IMAGE_NS || 'ghcr.io/mintlayer/web-gui';
  let extractedAll = true;
  for (const name of ML_DAEMONS) {
    const dst = join(binDir, `${name}-${targetTriple}`);
    if (existsSync(dst) && !readFileSync(dst).includes(Buffer.from(STUB_MARKER))) {
      continue;
    }
    const image = `${imageNs}/${name}:latest`;
    let cid = '';
    try {
      cid = execFileSync('docker', ['create', image], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      execFileSync('docker', ['cp', `${cid}:/usr/bin/${name}`, dst], { stdio: 'ignore' });
      chmodSync(dst, 0o755);
      console.log(`[stage-daemons] Extracted real ${name} from local Docker image ${image}`);
    } catch {
      extractedAll = false;
      break;
    } finally {
      if (cid) {
        try { execFileSync('docker', ['rm', '-f', cid], { stdio: 'ignore' }); } catch {}
      }
    }
  }

  // Also try extracting bdk-wallet from Docker image, falling back to local cargo build
  if (extractedAll) {
    const bdkDst = join(binDir, `bdk-wallet-${targetTriple}`);
    if (!existsSync(bdkDst) || readFileSync(bdkDst).includes(Buffer.from(STUB_MARKER))) {
      const bdkImage = `${imageNs}/bdk-wallet:latest`;
      let cid = '';
      try {
        cid = execFileSync('docker', ['create', bdkImage], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        for (const binPath of ['/usr/local/bin/bdk-wallet', '/usr/bin/bdk-wallet', '/app/bdk-wallet']) {
          try {
            execFileSync('docker', ['cp', `${cid}:${binPath}`, bdkDst], { stdio: 'ignore' });
            chmodSync(bdkDst, 0o755);
            console.log(`[stage-daemons] Extracted real bdk-wallet from local Docker image ${bdkImage}`);
            break;
          } catch {}
        }
      } catch {
        /* fall back to cargo build below */
      } finally {
        if (cid) {
          try { execFileSync('docker', ['rm', '-f', cid], { stdio: 'ignore' }); } catch {}
        }
      }
      if (!existsSync(bdkDst) || readFileSync(bdkDst).includes(Buffer.from(STUB_MARKER))) {
        stageBdkWallet({ allowStubFallback: true });
      }
    }
    console.log(`[stage-daemons] All Mintlayer & Bitcoin wallet daemon binaries ready for ${targetTriple}`);
    process.exit(0);
  }
}
if (fromDocker) {
  process.exit(1);
}

if (useStub) {
  for (const name of [...ML_DAEMONS, 'bdk-wallet']) {
    writeStubBinary(name);
  }
  // Ensure bitcoind stub exists too if fetch-bitcoind hasn't run yet
  const btcDst = join(binDir, `bitcoind-${targetTriple}${ext}`);
  if (!existsSync(btcDst)) {
    writeStubBinary('bitcoind');
  }
  console.log(`[stage-daemons] Created dev stub sidecars in desktop/binaries/ for ${targetTriple}`);
  process.exit(0);
}

let sourceDir = fromDir ? resolve(fromDir) : null;

if (buildCoreDir) {
  const corePath = resolve(buildCoreDir);
  console.log(`[stage-daemons] Building mintlayer-core daemons in ${corePath} for ${targetTriple}…`);
  execFileSync(
    'cargo',
    [
      'build',
      '--release',
      '--target',
      targetTriple,
      '-p',
      'node-daemon',
      '-p',
      'wallet-rpc-daemon',
      '-p',
      'api-blockchain-scanner-daemon',
      '-p',
      'api-web-server',
    ],
    { cwd: corePath, stdio: 'inherit' },
  );
  sourceDir = join(corePath, 'target', targetTriple, 'release');
}

if (!sourceDir) {
  console.error(
    'Usage: stage-daemons.mjs [--from-dir <dir> | --build-core <mintlayer-core-dir> | --from-docker | --stub | --verify-release] [--target <triple>]',
  );
  process.exit(1);
}

for (const name of ML_DAEMONS) {
  const src = join(sourceDir, `${name}${ext}`);
  if (!existsSync(src)) {
    throw new Error(`Expected daemon binary not found at ${src}`);
  }
  const dst = join(binDir, `${name}-${targetTriple}${ext}`);
  copyFileSync(src, dst);
  if (!isWin) chmodSync(dst, 0o755);
  console.log(`[stage-daemons] Staged ${name} -> ${dst}`);
}

stageBdkWallet({ allowStubFallback: false });
