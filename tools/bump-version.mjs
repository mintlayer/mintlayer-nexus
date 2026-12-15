#!/usr/bin/env node
/**
 * Single source of truth version synchronizer & CI preflight gate for Mintlayer Nexus.
 *
 * Usage:
 *   node tools/bump-version.mjs --check [--tag v1.0.0-rc7]
 *     Verifies that `versions.json`, `app/package.json`, `desktop/tauri.conf.json`,
 *     `desktop/Cargo.toml`, and `.github/workflows/mintlayer-daemons.yml` (`ML_CORE_REF`)
 *     are all synchronized (and match `--tag` if provided).
 *
 *   node tools/bump-version.mjs <new-version> [--core v1.5.1]
 *     Atomically updates the Nexus release version (and optional `mintlayerCore` tag)
 *     across all manifests.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const CORE_TAG_RE = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const paths = {
  versions: join(repoRoot, 'versions.json'),
  appPkg: join(repoRoot, 'app', 'package.json'),
  appLock: join(repoRoot, 'app', 'package-lock.json'),
  tauriConf: join(repoRoot, 'desktop', 'tauri.conf.json'),
  desktopCargo: join(repoRoot, 'desktop', 'Cargo.toml'),
  daemonsWorkflow: join(repoRoot, '.github', 'workflows', 'mintlayer-daemons.yml'),
  deployDownloadsJs: join(repoRoot, 'deploy', 'downloads.js'),
  deployIndexHtml: join(repoRoot, 'deploy', 'index.html'),
  testDownloadsCjs: join(repoRoot, 'packaging', 'test_downloads.cjs'),
};

function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8'));
}

function writeJson(p, obj) {
  writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function extractCargoVersion(toml) {
  const pkgBlock = toml.split(/\n\[(?!=package\])/)[0];
  const m = /^version\s*=\s*"([^"]+)"/m.exec(pkgBlock);
  if (!m) throw new Error('Could not locate [package] version in desktop/Cargo.toml');
  return m[1];
}

function replaceCargoVersion(toml, nextVersion) {
  let replaced = false;
  const updated = toml.replace(/(\[package\][\s\S]*?^version\s*=\s*)"([^"]+)"/m, (_all, prefix) => {
    replaced = true;
    return `${prefix}"${nextVersion}"`;
  });
  if (!replaced) throw new Error('Failed to update version in desktop/Cargo.toml');
  return updated;
}

function extractWorkflowCoreRef(yaml) {
  const m = /^  ML_CORE_REF:\s*(\S+)\s*$/m.exec(yaml);
  return m ? m[1] : null;
}

function replaceWorkflowCoreRef(yaml, nextCoreRef) {
  return yaml.replace(/^(  ML_CORE_REF:\s*)\S+\s*$/m, `$1${nextCoreRef}`);
}

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
}

const isCheck = process.argv.includes('--check');
const tagArg = getArg('--tag');
const coreArg = getArg('--core');

if (isCheck) {
  const manifest = readJson(paths.versions);
  const expected = manifest.nexus;
  if (!SEMVER_RE.test(expected)) {
    console.error(`[version-check] Invalid versions.json nexus version: ${expected}`);
    process.exit(1);
  }
  if (!CORE_TAG_RE.test(manifest.mintlayerCore)) {
    console.error(`[version-check] Invalid versions.json mintlayerCore tag: ${manifest.mintlayerCore}`);
    process.exit(1);
  }

  const appVersion = readJson(paths.appPkg).version;
  const tauriVersion = readJson(paths.tauriConf).version;
  const cargoVersion = extractCargoVersion(readFileSync(paths.desktopCargo, 'utf8'));
  const mismatches = [];

  if (appVersion !== expected) mismatches.push(`app/package.json (${appVersion} != ${expected})`);
  if (tauriVersion !== expected) mismatches.push(`desktop/tauri.conf.json (${tauriVersion} != ${expected})`);
  if (cargoVersion !== expected) mismatches.push(`desktop/Cargo.toml (${cargoVersion} != ${expected})`);

  if (tagArg) {
    const cleanTag = tagArg.replace(/^refs\/tags\//, '').replace(/^v/, '');
    if (cleanTag !== expected) {
      mismatches.push(`git tag (${tagArg} -> ${cleanTag} != ${expected})`);
    }
  }

  if (existsSync(paths.daemonsWorkflow)) {
    const wfCore = extractWorkflowCoreRef(readFileSync(paths.daemonsWorkflow, 'utf8'));
    if (wfCore && wfCore !== manifest.mintlayerCore) {
      mismatches.push(
        `.github/workflows/mintlayer-daemons.yml ML_CORE_REF (${wfCore} != ${manifest.mintlayerCore})`,
      );
    }
  }

  if (existsSync(paths.deployDownloadsJs)) {
    const dlJs = readFileSync(paths.deployDownloadsJs, 'utf8');
    const m = /const\s+RELEASE_VER\s*=\s*'([^']+)'/.exec(dlJs);
    if (m && m[1] !== expected) {
      mismatches.push(`deploy/downloads.js RELEASE_VER (${m[1]} != ${expected})`);
    }
  }

  if (mismatches.length > 0) {
    console.error('[version-check] Version mismatch detected:');
    for (const item of mismatches) {
      console.error(`  - ${item}`);
    }
    console.error('Run `node tools/bump-version.mjs <version>` to synchronize all manifests.');
    process.exit(1);
  }

  console.log(
    `[version-check] OK — Nexus v${expected} (mintlayer-core ${manifest.mintlayerCore}, Bitcoin Core ${manifest.bitcoinCore}, Node ${manifest.node}, Postgres ${manifest.postgres})`,
  );
  process.exit(0);
}

const positional = process.argv.slice(2).filter((a, i, arr) => {
  if (a.startsWith('--')) return false;
  if (i > 0 && (arr[i - 1] === '--tag' || arr[i - 1] === '--core')) return false;
  return true;
});

const nextVersion = positional[0]?.replace(/^v/, '');
if (!nextVersion || !SEMVER_RE.test(nextVersion)) {
  console.error('Usage:\n  node tools/bump-version.mjs --check [--tag vX.Y.Z]\n  node tools/bump-version.mjs <X.Y.Z[-rcN]> [--core v1.5.1]');
  process.exit(1);
}

if (coreArg && !CORE_TAG_RE.test(coreArg)) {
  console.error(`Invalid --core tag '${coreArg}' (expected format like v1.5.1)`);
  process.exit(1);
}

const manifest = readJson(paths.versions);
const prevVersion = manifest.nexus;
manifest.nexus = nextVersion;
if (coreArg) manifest.mintlayerCore = coreArg;
writeJson(paths.versions, manifest);

const appPkg = readJson(paths.appPkg);
appPkg.version = nextVersion;
writeJson(paths.appPkg, appPkg);

if (existsSync(paths.appLock)) {
  const appLock = readJson(paths.appLock);
  appLock.version = nextVersion;
  if (appLock.packages?.['']) {
    appLock.packages[''].version = nextVersion;
  }
  writeJson(paths.appLock, appLock);
}

const tauriConf = readJson(paths.tauriConf);
tauriConf.version = nextVersion;
writeJson(paths.tauriConf, tauriConf);

const cargoToml = readFileSync(paths.desktopCargo, 'utf8');
writeFileSync(paths.desktopCargo, replaceCargoVersion(cargoToml, nextVersion), 'utf8');

if (existsSync(paths.daemonsWorkflow)) {
  const wf = readFileSync(paths.daemonsWorkflow, 'utf8');
  writeFileSync(paths.daemonsWorkflow, replaceWorkflowCoreRef(wf, manifest.mintlayerCore), 'utf8');
}

function replaceDeployVersionTokens(text, fromVer, toVer) {
  if (!fromVer || fromVer === toVer) return text;
  const fromDebRpm = fromVer.replace('-', '.');
  const toDebRpm = toVer.replace('-', '.');
  const fromArch = fromVer.replace('-', '');
  const toArch = toVer.replace('-', '');
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  let out = text
    .replace(new RegExp(esc(fromVer), 'g'), toVer)
    .replace(new RegExp(`mintlayer-nexus_${esc(fromDebRpm)}_all\\.deb`, 'g'), `mintlayer-nexus_${toDebRpm}_all.deb`)
    .replace(new RegExp(`mintlayer-nexus-${esc(fromDebRpm)}-1\\.noarch\\.rpm`, 'g'), `mintlayer-nexus-${toDebRpm}-1.noarch.rpm`)
    .replace(new RegExp(`mintlayer-nexus-${esc(fromArch)}-1-any\\.pkg\\.tar\\.zst`, 'g'), `mintlayer-nexus-${toArch}-1-any.pkg.tar.zst`)
    .replace(new RegExp(esc(esc(fromVer)), 'g'), esc(toVer));

  const isPrerelease = toVer.includes('-');
  out = out.replace(
    new RegExp(`v${esc(toVer)} · (?:Prerelease|Latest Stable)`, 'g'),
    `v${toVer} · ${isPrerelease ? 'Prerelease' : 'Latest Stable'}`,
  );
  return out;
}

for (const webPath of [paths.deployDownloadsJs, paths.deployIndexHtml, paths.testDownloadsCjs]) {
  if (existsSync(webPath)) {
    const current = readFileSync(webPath, 'utf8');
    writeFileSync(webPath, replaceDeployVersionTokens(current, prevVersion, nextVersion), 'utf8');
  }
}

console.log(`[bump-version] Synchronized Nexus version -> ${nextVersion} (mintlayer-core ${manifest.mintlayerCore})`);
