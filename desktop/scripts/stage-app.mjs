#!/usr/bin/env node
/**
 * Builds the Astro standalone SSR server (`app/dist`) and stages a clean,
 * 100% pure-JS/WASM, OS-relocatable production bundle into `desktop/resources/app/`.
 *
 * Key cross-platform hardening:
 *  1. `@astrojs/node` bakes absolute build-machine `file:///...` URLs (`rootDir`,
 *     `buildClientDir`, `buildServerDir`, `client`, `server`, `outDir`, etc.) into
 *     `dist/server/entry.mjs` and `dist/server/chunks/node_*.mjs`. On Windows, calling
 *     `url.fileURLToPath("file:///home/...")` crashes immediately on startup with
 *     `ERR_INVALID_FILE_URL_PATH` (missing Windows drive letter) before `server.listen()`
 *     ever runs! We rewrite every baked `file://<appDir>/...` string literal to a
 *     runtime `new URL("<rel>", import.meta.url).href` expression so the bundle runs
 *     cleanly from any directory or drive letter on Windows, macOS, and Linux.
 *  2. Uses `app/package-lock.json` dependency reachability to copy ONLY production
 *     `node_modules` packages, excluding devDependencies and host-OS-only native
 *     compiler/image addons (`@img/sharp-*`, `@astrojs/compiler-binding-*`, `@bruits/satteri-*`).
 */

import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const appDir = join(repoRoot, 'app');
const stageDir = join(repoRoot, 'desktop', 'resources', 'app');

const skipBuild = process.argv.includes('--skip-build');

if (!skipBuild) {
  console.log('[stage-app] Building Astro standalone SSR bundle…');
  execFileSync(process.execPath, [join(appDir, 'node_modules', 'astro', 'bin', 'astro.mjs'), 'build'], {
    cwd: appDir,
    stdio: 'inherit',
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' },
  });
}

if (!existsSync(join(appDir, 'dist', 'server', 'entry.mjs'))) {
  throw new Error('Astro server entry missing at app/dist/server/entry.mjs');
}

console.log('[stage-app] Cleaning desktop/resources/app/…');
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

for (const item of ['dist', 'wasm-wrappers', 'scripts', 'package.json']) {
  cpSync(join(appDir, item), join(stageDir, item), { recursive: true });
}

/**
 * Rewrites baked build-host `"file://<appDir>/<subpath>"` literals inside
 * `desktop/resources/app/dist/server/**\/*.{mjs,js}` into runtime-relative
 * `new URL("<relToStageRoot><subpath>", import.meta.url).href` expressions.
 */
function relativizeServerFileUrls(stagedAppRoot, sourceAppDir) {
  const appFileUrlPrefix = pathToFileURL(sourceAppDir).href.replace(/\/+$/, '') + '/';
  const escapedPrefix = appFileUrlPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const literalRe = new RegExp(`"${escapedPrefix}([^"\\\\]*)"`, 'g');

  function walk(dir, out = []) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full, out);
      } else if (entry.endsWith('.mjs') || entry.endsWith('.js')) {
        out.push(full);
      }
    }
    return out;
  }

  const serverFiles = walk(join(stagedAppRoot, 'dist', 'server'));
  let replacedCount = 0;

  for (const filePath of serverFiles) {
    const relDirToAppRoot = relative(dirname(filePath), stagedAppRoot)
      .split(/[/\\]+/)
      .filter(Boolean)
      .join('/');
    const urlPrefix = relDirToAppRoot ? `${posix.normalize(relDirToAppRoot)}/` : './';

    const original = readFileSync(filePath, 'utf8');
    const patched = original.replace(literalRe, (_fullMatch, subpath) => {
      replacedCount++;
      const targetRel = `${urlPrefix}${subpath}`;
      return `new URL(${JSON.stringify(targetRel)}, import.meta.url).href`;
    });

    if (patched !== original) {
      writeFileSync(filePath, patched, 'utf8');
    }

    // Hard gate: verify no baked build-host `file:///` paths survived in this server module
    const leftover = /"file:\/\/\/[^"]+"/.exec(patched);
    if (leftover) {
      throw new Error(
        `[stage-app] Unrelativized file:/// URL remained in ${filePath}: ${leftover[0]}`,
      );
    }
  }

  console.log(
    `[stage-app] Relativized ${replacedCount} build-host file:/// URLs across ${serverFiles.length} server modules`,
  );
}

relativizeServerFileUrls(stageDir, appDir);

// Host-OS-specific build-time/image/bundler native addons not used by Mintlayer Nexus SSR routes
const EXCLUDED_NATIVE_PREFIXES = [
  'node_modules/sharp',
  'node_modules/@img/sharp-',
  'node_modules/@astrojs/compiler-binding-',
  'node_modules/@bruits/satteri-',
  'node_modules/@rolldown/binding-',
  'node_modules/lightningcss-',
  'node_modules/@tailwindcss/oxide-',
  'node_modules/@esbuild/',
  'node_modules/@rollup/rollup-',
  'node_modules/@swc/core-',
  'node_modules/fsevents',
];

// Compute production-only package paths from package-lock.json (lockfileVersion 3)
const lock = JSON.parse(readFileSync(join(appDir, 'package-lock.json'), 'utf8'));
const visited = new Set(['']);
const queue = [''];

function resolvePkg(fromPkgPath, depName) {
  let prefix = fromPkgPath ? `${fromPkgPath}/node_modules/` : 'node_modules/';
  while (true) {
    const candidate = prefix + depName;
    if (lock.packages[candidate]) return candidate;
    const idx = prefix.lastIndexOf('/node_modules/', prefix.length - '/node_modules/'.length - 1);
    if (idx === -1) {
      if (prefix !== 'node_modules/' && lock.packages[`node_modules/${depName}`]) {
        return `node_modules/${depName}`;
      }
      return null;
    }
    prefix = prefix.slice(0, idx + '/node_modules/'.length);
  }
}

while (queue.length > 0) {
  const cur = queue.shift();
  const entry = lock.packages[cur];
  if (!entry) continue;
  // Note: devDependencies are intentionally omitted so test/build toolchains are excluded.
  const deps = {
    ...entry.dependencies,
    ...entry.optionalDependencies,
    ...entry.peerDependencies,
  };
  for (const depName of Object.keys(deps)) {
    const target = resolvePkg(cur, depName);
    if (target && !visited.has(target)) {
      visited.add(target);
      queue.push(target);
    }
  }
}

visited.delete('');
let copiedCount = 0;
for (const relPkgPath of visited) {
  if (
    EXCLUDED_NATIVE_PREFIXES.some(
      (p) => relPkgPath === p || relPkgPath.startsWith(p.endsWith('-') || p.endsWith('/') ? p : `${p}/`),
    )
  ) {
    continue;
  }
  const src = join(appDir, relPkgPath);
  if (!existsSync(src)) continue;
  const dst = join(stageDir, relPkgPath);
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true, dereference: true });
  copiedCount++;
}

// Remove any nested `.bin` folders, residual POSIX symlinks, or stray native binary addons
// (`.node`, `.dylib`, `.so`, `.dll`) so cross-container Docker builds, Windows NSIS/zip
// extraction, and Apple macOS Notarization never encounter broken links or unsigned Mach-O modules.
function pruneBinDirsSymlinksAndNativeAddons(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink() || name === '.bin' || /\.(?:node|dylib|so|dll)$/i.test(name)) {
      rmSync(full, { recursive: true, force: true });
    } else if (st.isDirectory()) {
      pruneBinDirsSymlinksAndNativeAddons(full);
    }
  }
}
pruneBinDirsSymlinksAndNativeAddons(join(stageDir, 'node_modules'));

console.log(`[stage-app] Staged Astro SSR server + ${copiedCount} pure-JS production packages into desktop/resources/app/`);
