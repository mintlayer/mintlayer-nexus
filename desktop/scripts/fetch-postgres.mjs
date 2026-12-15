#!/usr/bin/env node
/**
 * Stages a target-specific offline PostgreSQL runtime archive from
 * `theseus-rs/postgresql-binaries` into `desktop/resources/postgres/postgresql-<version>-<target>.tar.gz`,
 * verifying its SHA-256 checksum.
 *
 * Used when cross-compiling (e.g. Linux -> Windows x86_64) where `postgresql_embedded`'s
 * `build.rs` cannot embed a non-host target archive at compile time. At first boot,
 * `seed_bundled_postgres_runtime` in `desktop/src/indexer.rs` unpacks this archive into
 * `<AppData>/postgres/runtime/<version>/` completely offline.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const pgResDir = join(repoRoot, 'desktop', 'resources', 'postgres');
const theseusCacheDir = join(homedir(), '.theseus', 'postgresql');
const versionsManifest = JSON.parse(readFileSync(join(repoRoot, 'versions.json'), 'utf8'));

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
}

const targetTriple = getArg('--target') || process.env.TAURI_ENV_TARGET_TRIPLE || 'x86_64-pc-windows-msvc';
const requestedVersion = getArg('--version') || process.env.POSTGRES_DIST_VERSION || versionsManifest.postgres || '';
// On native CI builds (`--features bundled-postgres`), `postgresql_embedded`'s `build.rs` embeds the
// archive directly into the signed Rust binary from `~/.theseus/postgresql/`. Staging there avoids
// shipping a duplicate 45 MB `.tar.gz` inside `Contents/Resources/` (which Apple Notarization rejects).
const theseusCacheOnly = process.argv.includes('--theseus-cache');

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
  mkdirSync(pgResDir, { recursive: true });

  if (theseusCacheOnly) {
    // Ensure `desktop/resources/postgres/` holds only `.keep` (no duplicate `.tar.gz` resource)
    for (const name of readdirSync(pgResDir)) {
      if (name.endsWith('.tar.gz')) {
        unlinkSync(join(pgResDir, name));
      }
    }
    writeFileSync(join(pgResDir, '.keep'), '');
    mkdirSync(theseusCacheDir, { recursive: true });
  } else {
    // Clean out stale tarballs for other targets so cross-builds bundle only the target archive
    for (const name of readdirSync(pgResDir)) {
      if (name.endsWith('.tar.gz') && !name.includes(targetTriple)) {
        unlinkSync(join(pgResDir, name));
      }
    }
  }

  const outDir = theseusCacheOnly ? theseusCacheDir : pgResDir;
  const existing = readdirSync(outDir).find((name) => {
    if (!name.endsWith(`-${targetTriple}.tar.gz`) || !name.startsWith('postgresql-')) return false;
    if (requestedVersion) {
      return name === `postgresql-${requestedVersion.replace(/^v/, '')}-${targetTriple}.tar.gz`;
    }
    return true;
  });
  if (existing) {
    console.log(`[fetch-postgres] Already staged at ${join(outDir, existing)}`);
    return;
  }

  const releaseUrl = requestedVersion
    ? `https://api.github.com/repos/theseus-rs/postgresql-binaries/releases/tags/${requestedVersion}`
    : 'https://api.github.com/repos/theseus-rs/postgresql-binaries/releases/latest';

  console.log(`[fetch-postgres] Resolving PostgreSQL release for ${targetTriple}…`);
  const rel = await fetchJson(releaseUrl);
  const version = String(rel.tag_name).replace(/^v/, '');
  const assetName = `postgresql-${version}-${targetTriple}.tar.gz`;
  const destPath = join(outDir, assetName);

  if (existsSync(destPath)) {
    console.log(`[fetch-postgres] Already staged at ${destPath}`);
    return;
  }

  const asset = (rel.assets || []).find((a) => a.name === assetName);
  if (!asset) {
    throw new Error(`Asset ${assetName} not found in theseus-rs/postgresql-binaries ${rel.tag_name}`);
  }
  const shaAsset = (rel.assets || []).find((a) => a.name === `${assetName}.sha256`);

  console.log(`[fetch-postgres] Downloading ${assetName} (${(asset.size / (1024 * 1024)).toFixed(1)} MiB)…`);
  const buf = await fetchBuffer(asset.browser_download_url);
  const actualSha = createHash('sha256').update(buf).digest('hex').toLowerCase();

  let expectedSha = '';
  if (typeof asset.digest === 'string' && asset.digest.startsWith('sha256:')) {
    expectedSha = asset.digest.slice('sha256:'.length).trim().toLowerCase();
  } else if (shaAsset) {
    const shaText = (await fetchBuffer(shaAsset.browser_download_url)).toString('utf8');
    expectedSha = shaText.trim().split(/\s+/)[0].toLowerCase();
  }

  if (expectedSha) {
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 mismatch for ${assetName}: expected ${expectedSha}, got ${actualSha}`);
    }
    console.log(`[fetch-postgres] Verified SHA-256 (${actualSha.slice(0, 16)}…)`);
  }

  writeFileSync(destPath, buf);
  console.log(`[fetch-postgres] Staged ${destPath}`);
}

main().catch((err) => {
  console.error('[fetch-postgres] Failed:', err);
  process.exit(1);
});
