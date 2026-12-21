#!/usr/bin/env node
/**
 * Native cross-platform post-build smoke test for Mintlayer Nexus Desktop.
 *
 * Runs natively on Windows (`windows-latest`), macOS (`macos-14`, `macos-15-intel`),
 * and Linux (`ubuntu-22.04`, `ubuntu-24.04-arm`) CI runners before artifacts are
 * uploaded or attached to a GitHub Release.
 *
 * Verifies:
 *  1. Bundle hygiene: zero build-host `file:///` URLs and zero POSIX symlinks in
 *     `desktop/resources/app/`.
 *  2. Staged sidecars execute natively (`bitcoind -version`, all 4 `mintlayer-core`
 *     daemons `--version`, and `bdk-wallet` live HTTP `/health -> 200` + SQLite init).
 *  3. Staged `node[.exe]` boots `desktop/resources/app/dist/server/entry.mjs` from an
 *     isolated OS temp directory (`C:\...\Temp\...` on Windows, `/tmp/...` on Unix),
 *     serves `GET /login -> 200`, resolves static client `/_astro/*` assets (`200`),
 *     protects `/setup` (`302`), writes `prefs.sqlite` via `node:sqlite`, and runs
 *     Mintlayer's WASM key-derivation wrapper.
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const binDir = join(repoRoot, 'desktop', 'binaries');
const stagedAppDir = join(repoRoot, 'desktop', 'resources', 'app');

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
}

function detectHostTriple() {
  const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8' });
  const m = /^host:\s*(\S+)/m.exec(out);
  if (!m) throw new Error('Could not detect host target triple from `rustc -vV`');
  return m[1];
}

const hostTriple = detectHostTriple();
const targetTriple = getArg('--target') || process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple;
const bundleOnly = process.argv.includes('--bundle-only') || targetTriple !== hostTriple;
const isWin = targetTriple.includes('windows');
const ext = isWin ? '.exe' : '';

function walkServerJs(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Forbidden POSIX symlink found in staged server dir: ${full}`);
    }
    if (st.isDirectory()) {
      walkServerJs(full, out);
    } else if (name.endsWith('.mjs') || name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function assertNoSymlinksOrNativeBinaries(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Forbidden symlink found in staged app bundle: ${full}`);
    }
    if (st.isDirectory()) {
      assertNoSymlinksOrNativeBinaries(full);
      continue;
    }
    if (/\.(?:node|dylib|so|dll|exe)$/i.test(name)) {
      throw new Error(`Forbidden native binary addon found in pure-JS/WASM app bundle: ${full}`);
    }
    if (st.size >= 4) {
      const fd = openSync(full, 'r');
      const magic = Buffer.alloc(4);
      try {
        // Check ELF, Mach-O (32/64/fat), and Windows PE MZ headers (WASM 0061736d is allowed)
        readSync(fd, magic, 0, 4, 0);
      } finally {
        closeSync(fd);
      }
      const hex = magic.toString('hex');
      if (
        hex === '7f454c46' ||
        hex === 'feedface' ||
        hex === 'feedfacf' ||
        hex === 'cefaedfe' ||
        hex === 'cffaedfe' ||
        (magic[0] === 0x4d && magic[1] === 0x5a && /\.(?:exe|dll|node)$/i.test(name))
      ) {
        throw new Error(`Forbidden native executable/Mach-O/ELF binary in staged app bundle: ${full} (${hex})`);
      }
    }
  }
}

function pickFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
    srv.on('error', reject);
  });
}

function httpGet(port, path, auth, headers = {}) {
  return new Promise((resolveRes, reject) => {
    if (auth) {
      headers.authorization = `Basic ${Buffer.from(auth).toString('base64')}`;
    }
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolveRes({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  console.log(`[smoke-test] Checking staged bundle hygiene (${stagedAppDir})…`);
  const entryPath = join(stagedAppDir, 'dist', 'server', 'entry.mjs');
  if (!existsSync(entryPath)) {
    throw new Error(`Missing staged Astro server entry: ${entryPath}`);
  }

  for (const file of walkServerJs(join(stagedAppDir, 'dist', 'server'))) {
    const src = readFileSync(file, 'utf8');
    const leaked = /["']file:\/\/\/[^"']+["']/.exec(src);
    if (leaked) {
      throw new Error(`Leaked build-host file:/// literal in ${file}: ${leaked[0]}`);
    }
  }
  assertNoSymlinksOrNativeBinaries(stagedAppDir);
  console.log('[smoke-test] PASS: Zero file:/// build-host literals, zero symlinks, and zero native addons in resources/app');

  if (bundleOnly) {
    console.log(
      `[smoke-test] Target (${targetTriple}) differs from host (${hostTriple}) or --bundle-only passed; skipping native binary execution.`,
    );
    return;
  }

  const sidecars = [
    'node',
    'bitcoind',
    'bdk-wallet',
    'node-daemon',
    'wallet-rpc-daemon',
    'api-blockchain-scanner-daemon',
    'api-web-server',
  ];
  for (const name of sidecars) {
    const p = join(binDir, `${name}-${targetTriple}${ext}`);
    if (!existsSync(p) || statSync(p).size < 50_000) {
      throw new Error(`Missing or stub sidecar binary: ${p}`);
    }
  }

  // 1. Version checks on native daemons
  const bitcoindVer = execFileSync(join(binDir, `bitcoind-${targetTriple}${ext}`), ['-version'], {
    encoding: 'utf8',
  })
    .split(/\r?\n/)[0]
    .trim();
  console.log(`[smoke-test] PASS: bitcoind -> ${bitcoindVer}`);

  for (const daemon of [
    'node-daemon',
    'wallet-rpc-daemon',
    'api-blockchain-scanner-daemon',
    'api-web-server',
  ]) {
    const ver = execFileSync(join(binDir, `${daemon}-${targetTriple}${ext}`), ['--version'], {
      encoding: 'utf8',
    }).trim();
    console.log(`[smoke-test] PASS: ${daemon} -> ${ver}`);
  }

  // 2. Copy resources/app into an isolated OS temp directory so relative `import.meta.url`
  //    resolution is exercised completely outside the repository checkout!
  const sandbox = mkdtempSync(join(tmpdir(), 'ml-nexus-smoke-'));
  const children = [];
  const logFds = [];
  try {
    const appCopy = join(sandbox, 'resources', 'app');
    const appData = join(sandbox, 'appdata');
    for (const sub of ['data', 'uploads', 'plugins', 'requests', 'bdk', 'logs']) {
      mkdirSync(join(appData, sub), { recursive: true });
    }
    mkdirSync(join(sandbox, 'resources'), { recursive: true });
    cpSync(stagedAppDir, appCopy, { recursive: true });

    const nodeBin = join(binDir, `node-${targetTriple}${ext}`);
    const bdkBin = join(binDir, `bdk-wallet-${targetTriple}${ext}`);

    // 3. Boot bdk-wallet and verify HTTP 200 on /health
    const bdkPort = await pickFreePort();
    const bdkLogPath = join(appData, 'logs', 'bdk-wallet.log');
    const bdkFd = openSync(bdkLogPath, 'w');
    logFds.push(bdkFd);
    const bdkChild = spawn(bdkBin, [], {
      cwd: join(appData, 'bdk'),
      env: {
        ...process.env,
        RUST_LOG: 'info',
        BIND_ADDR: `127.0.0.1:${bdkPort}`,
        DATA_DIR: join(appData, 'bdk'),
        BITCOIN_NETWORK: 'testnet',
        BITCOIN_RPC_URL: 'http://127.0.0.1:59332',
        BITCOIN_RPC_USERNAME: 'btcrpc',
        BITCOIN_RPC_PASSWORD: 'btcrpcpassword123',
        WALLET_HTTP_USERNAME: 'bdkhttp',
        WALLET_HTTP_PASSWORD: 'bdkhttppassword123',
        BITCOIN_WALLET_SEED_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
      stdio: ['ignore', bdkFd, bdkFd],
    });
    children.push(bdkChild);

    let bdkReady = false;
    for (let i = 0; i < 40; i++) {
      if (bdkChild.exitCode !== null) {
        throw new Error(
          `bdk-wallet exited early (${bdkChild.exitCode}):\n${readFileSync(bdkLogPath, 'utf8')}`,
        );
      }
      try {
        const r = await httpGet(bdkPort, '/health', 'bdkhttp:bdkhttppassword123');
        if (r.status === 200) {
          bdkReady = true;
          break;
        }
      } catch {}
      await sleep(200);
    }
    if (!bdkReady) {
      throw new Error(`bdk-wallet timed out:\n${readFileSync(bdkLogPath, 'utf8')}`);
    }
    console.log(`[smoke-test] PASS: bdk-wallet bound 127.0.0.1:${bdkPort} (/health -> HTTP 200)`);

    // 4. Boot staged Node + relocated Astro SSR bundle from OS temp directory
    const webPort = await pickFreePort();
    const astroLogPath = join(appData, 'logs', 'astro-web.log');
    const astroFd = openSync(astroLogPath, 'w');
    logFds.push(astroFd);
    const prefsDbPath = join(appData, 'prefs.sqlite');

    const astroChild = spawn(
      nodeBin,
      ['--disable-warning=ExperimentalWarning', join(appCopy, 'dist', 'server', 'entry.mjs')],
      {
        cwd: appCopy,
        env: {
          ...process.env,
          ML_RUNTIME: 'desktop',
          HOST: '127.0.0.1',
          PORT: String(webPort),
          NETWORK: 'testnet',
          WALLET_RPC_CMD: 'wallet-rpc-daemon testnet',
          SESSION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          WALLET_RPC_URL: 'http://127.0.0.1:59034',
          WALLET_RPC_USERNAME: 'walletrpc',
          WALLET_RPC_PASSWORD: 'walletrpcpassword123',
          NODE_RPC_URL: 'http://127.0.0.1:59030',
          NODE_RPC_USERNAME: 'mlrpc',
          NODE_RPC_PASSWORD: 'mlrpcpassword123',
          INDEXER_ENABLED: 'false',
          INDEXER_URL: 'http://127.0.0.1:59000',
          BITCOIN_ENABLED: 'true',
          BITCOIN_NETWORK: 'testnet',
          BITCOIN_PRUNE: '550',
          BITCOIN_WALLET_URL: `http://127.0.0.1:${bdkPort}`,
          BITCOIN_WALLET_USERNAME: 'bdkhttp',
          BITCOIN_WALLET_PASSWORD: 'bdkhttppassword123',
          ML_LOCAL_DATA_DIR: join(appData, 'data'),
          ML_DAEMON_DATA_DIR: join(appData, 'data'),
          ML_LOCAL_UPLOADS_DIR: join(appData, 'uploads'),
          ML_DAEMON_UPLOADS_DIR: join(appData, 'uploads'),
          PREFS_DB_PATH: prefsDbPath,
          PLUGINS_DIR: join(appData, 'plugins'),
          FEATURE_REQUESTS_DIR: join(appData, 'requests'),
        },
        stdio: ['ignore', astroFd, astroFd],
      },
    );
    children.push(astroChild);

    // Connect over IPv4, but use the same WebAuthn origin as the native window.
    const webGet = path => httpGet(webPort, path, undefined, { Host: `localhost:${webPort}` });
    let loginRes = null;
    for (let i = 0; i < 60; i++) {
      if (astroChild.exitCode !== null) {
        throw new Error(
          `Astro SSR node exited early (${astroChild.exitCode}):\n${readFileSync(astroLogPath, 'utf8')}`,
        );
      }
      try {
        const r = await webGet('/login');
        if (r.status === 200) {
          loginRes = r;
          break;
        }
      } catch {}
      await sleep(250);
    }
    if (!loginRes) {
      throw new Error(`Astro SSR server timed out:\n${readFileSync(astroLogPath, 'utf8')}`);
    }
    console.log(
      `[smoke-test] PASS: Relocated Astro SSR server bound 127.0.0.1:${webPort} (/login -> HTTP 200, ${loginRes.body.length} B)`,
    );

    const assetMatch = /(?:src|href)="(\/_astro\/[^"]+)"/.exec(loginRes.body);
    if (!assetMatch) {
      throw new Error('Expected /_astro/ static asset link in rendered /login HTML');
    }
    const assetRes = await webGet(assetMatch[1]);
    if (assetRes.status !== 200) {
      throw new Error(`Static asset ${assetMatch[1]} returned HTTP ${assetRes.status}`);
    }
    console.log(`[smoke-test] PASS: Static client asset ${assetMatch[1]} -> HTTP 200 (${assetRes.body.length} B)`);

    const setupRes = await webGet('/setup');
    if (setupRes.status !== 302) {
      throw new Error(`Expected unauthenticated /setup to return HTTP 302, got ${setupRes.status}`);
    }
    console.log('[smoke-test] PASS: Auth middleware protected /setup -> HTTP 302');

    if (!existsSync(prefsDbPath) || statSync(prefsDbPath).size === 0) {
      throw new Error(`Expected node:sqlite to create non-empty ${prefsDbPath}`);
    }
    console.log(`[smoke-test] PASS: node:sqlite created ${prefsDbPath} (${statSync(prefsDbPath).size} B)`);

    // 5. Exercise Mintlayer WASM crypto wrapper inside the bundled Node runtime
    const wasmOut = execFileSync(
      nodeBin,
      [
        '-e',
        `const w = require(${JSON.stringify(join(appCopy, 'wasm-wrappers', 'wasm_wrappers.js'))});
         const k = w.make_default_account_privkey('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', w.Network.Testnet);
         console.log('WASM_KEY_LEN=' + k.length);`,
      ],
      { encoding: 'utf8' },
    ).trim();
    if (!wasmOut.includes('WASM_KEY_LEN=78')) {
      throw new Error(`Unexpected WASM wrapper output: ${wasmOut}`);
    }
    console.log(`[smoke-test] PASS: Bundled Node executed WASM crypto wrapper (${wasmOut})`);
  } finally {
    for (const c of children) {
      try {
        c.kill();
      } catch {}
    }
    for (const fd of logFds) {
      try {
        closeSync(fd);
      } catch {}
    }
    await sleep(300);
    try {
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    } catch {}
  }

  console.log('[smoke-test] ALL DESKTOP BUNDLE SMOKE CHECKS PASSED');
}

main().catch((err) => {
  console.error('[smoke-test] FAILED:', err);
  process.exit(1);
});
