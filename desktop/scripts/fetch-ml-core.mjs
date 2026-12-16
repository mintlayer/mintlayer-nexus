#!/usr/bin/env node
/**
 * Downloads and SHA-256–verifies official prebuilt `mintlayer/mintlayer-core`
 * daemon binaries for `--target <triple>` directly into `desktop/binaries/<daemon>-<triple>[.exe]`:
 *  - `node-daemon`
 *  - `wallet-rpc-daemon`
 *  - `api-blockchain-scanner-daemon`
 *  - `api-web-server`
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const binDir = join(repoRoot, 'desktop', 'binaries');
const versionsManifest = JSON.parse(readFileSync(join(repoRoot, 'versions.json'), 'utf8'));

const ML_DAEMONS = [
  'node-daemon',
  'wallet-rpc-daemon',
  'api-blockchain-scanner-daemon',
  'api-web-server',
];

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
}

function detectHostTriple() {
  try {
    const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8' });
    const m = /^host:\s*(\S+)/m.exec(out);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

const hostTriple = detectHostTriple();
const targetTriple = getArg('--target') || process.env.TAURI_ENV_TARGET_TRIPLE || 'x86_64-pc-windows-msvc';
const requestedTag = getArg('--tag') || process.env.ML_CORE_RELEASE_TAG || versionsManifest.mintlayerCore || '';
const isWin = targetTriple.includes('windows');
const ext = isWin ? '.exe' : '';

function assetPatternForTarget(triple, versionNoV) {
  switch (triple) {
    case 'x86_64-pc-windows-msvc':
      return { name: `Mintlayer_Node_win_${versionNoV}.zip`, ext: 'zip' };
    case 'x86_64-unknown-linux-gnu':
      return { name: `Mintlayer_Node_linux_${versionNoV}_x86_64.tar.gz`, ext: 'tar.gz' };
    case 'aarch64-unknown-linux-gnu':
      return { name: `Mintlayer_Node_linux_${versionNoV}_aarch64.tar.gz`, ext: 'tar.gz' };
    case 'aarch64-apple-darwin':
      return { name: `Mintlayer_Node_macos_${versionNoV}_aarch64.zip`, ext: 'zip' };
    case 'x86_64-apple-darwin':
      return { name: `Mintlayer_Node_macos_${versionNoV}_x86_64.zip`, ext: 'zip' };
    default:
      throw new Error(`Unsupported prebuilt mintlayer-core target triple: ${triple}`);
  }
}

function findFileRecursive(root, filename) {
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      const found = findFileRecursive(full, filename);
      if (found) return found;
    } else if (entry === filename) {
      return full;
    }
  }
  return null;
}

function findDllsRecursive(root, out = []) {
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      findDllsRecursive(full, out);
    } else if (entry.toLowerCase().endsWith('.dll')) {
      out.push(full);
    }
  }
  return out;
}

async function fetchJson(url) {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'MintlayerNexusBuilder/1.0',
  };
  if (process.env.GITHUB_TOKEN) {
    headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const res = await fetch(url, {
    headers,
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.json();
}

async function fetchBuffer(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': 'MintlayerNexusBuilder/1.0' },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  mkdirSync(binDir, { recursive: true });

  const allAlreadyPresent = ML_DAEMONS.every((name) => {
    const p = join(binDir, `${name}-${targetTriple}${ext}`);
    return existsSync(p) && statSync(p).size > 100_000;
  });
  if (allAlreadyPresent && !process.argv.includes('--force')) {
    console.log(`[fetch-ml-core] All 4 mintlayer-core daemons already staged for ${targetTriple}`);
    return;
  }

  const releaseApi = requestedTag
    ? `https://api.github.com/repos/mintlayer/mintlayer-core/releases/tags/${requestedTag}`
    : 'https://api.github.com/repos/mintlayer/mintlayer-core/releases/latest';

  console.log(`[fetch-ml-core] Querying mintlayer/mintlayer-core release metadata…`);
  const rel = await fetchJson(releaseApi);
  const versionNoV = String(rel.tag_name).replace(/^v/, '');
  const spec = assetPatternForTarget(targetTriple, versionNoV);
  const asset = (rel.assets || []).find((a) => a.name === spec.name);
  if (!asset) {
    throw new Error(`Could not find asset ${spec.name} in mintlayer-core ${rel.tag_name}`);
  }

  console.log(`[fetch-ml-core] Downloading ${spec.name} (${(asset.size / (1024 * 1024)).toFixed(1)} MiB)…`);
  const buf = await fetchBuffer(asset.browser_download_url);
  const actualSha = createHash('sha256').update(buf).digest('hex').toLowerCase();
  if (typeof asset.digest === 'string' && asset.digest.startsWith('sha256:')) {
    const expectedSha = asset.digest.slice('sha256:'.length).trim().toLowerCase();
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 mismatch for ${spec.name}: expected ${expectedSha}, got ${actualSha}`);
    }
    console.log(`[fetch-ml-core] Verified SHA-256 (${actualSha.slice(0, 16)}…)`);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'ml-core-dist-'));
  try {
    const archivePath = join(tmp, spec.name);
    writeFileSync(archivePath, buf);
    if (process.platform === 'win32') {
      const winTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      execFileSync(winTar, [spec.ext === 'tar.gz' ? '-xzf' : '-xf', archivePath, '-C', tmp]);
    } else if (spec.ext === 'tar.gz') {
      execFileSync('tar', ['-xzf', archivePath, '-C', tmp]);
    } else {
      execFileSync('unzip', ['-q', archivePath, '-d', tmp]);
    }

    const dlls = findDllsRecursive(tmp);
    if (dlls.length > 0) {
      console.log(`[fetch-ml-core] Note: companion DLLs found in archive:`, dlls.map((d) => d.split('/').pop()));
    }

    const stagedPaths = [];
    for (const name of ML_DAEMONS) {
      const found =
        findFileRecursive(tmp, `${name}${ext}`) ||
        findFileRecursive(tmp, `mintlayer-${name}${ext}`);
      if (!found) {
        throw new Error(`Daemon ${name}${ext} (or mintlayer-${name}${ext}) was not found inside ${spec.name}`);
      }
      const dst = join(binDir, `${name}-${targetTriple}${ext}`);
      copyFileSync(found, dst);
      if (!isWin) chmodSync(dst, 0o755);
      stagedPaths.push(dst);

      // When running natively (`targetTriple === hostTriple`), verify the prebuilt binary executes
      // cleanly on this runner's OS/glibc (e.g. Ubuntu 22.04 glibc 2.35). If upstream built against
      // a newer glibc, remove staged files and fail so CI falls back to a native source build.
      if (hostTriple && targetTriple === hostTriple) {
        try {
          const ver = execFileSync(dst, ['--version'], { encoding: 'utf8' }).trim();
          console.log(`[fetch-ml-core] Staged & verified ${name}${ext} (${ver}) -> ${dst}`);
        } catch (execErr) {
          for (const p of stagedPaths) {
            rmSync(p, { force: true });
          }
          throw new Error(
            `Prebuilt ${name}${ext} incompatible with host runner (${hostTriple}): ${execErr.message}`,
          );
        }
      } else {
        console.log(`[fetch-ml-core] Staged ${name}${ext} -> ${dst}`);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[fetch-ml-core] Failed:', err);
  process.exit(1);
});
