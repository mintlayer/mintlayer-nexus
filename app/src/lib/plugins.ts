/**
 * Plugin system - install, registry, load, and context helpers.
 *
 * Plugins are trusted server-side Node.js modules uploaded as .tgz archives.
 * They run in the same process as the app (no sandboxing), consistent with
 * how Astro integrations and VS Code extensions work.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { getPref, setPref, deletePref } from './prefs-db';
import { rpcCall, walletInfo } from './wallet-rpc';
import { selectedWallet, verifySelectedWallet, walletNetwork, withWalletLifecycle } from './wallet-selection';
import { accountContext, accountTarget } from './accounts';
import { ALLOWED_RPC_METHODS, BOUND_WALLET_METHODS } from './rpc-allowlist';
import { indexerBaseUrl } from './indexer';
import { extractTgzArchive } from './tar-extract';

// ── Config ────────────────────────────────────────────────────────────────────

export const PLUGINS_DIR = process.env.PLUGINS_DIR ?? '/app/plugins';

// ── Types ─────────────────────────────────────────────────────────────────────

export type PluginNavSection = 'wallet' | 'assets' | 'trade' | 'apps';

export interface PluginManifest {
  id: string;
  name: string;
  navLabel: string;
  version: string;
  entry: string;
  navSection?: PluginNavSection;
  /** SVG path `d` attribute for the sidebar icon (single Heroicons-style path) */
  navIcon?: string;
}

export interface PluginResult {
  title: string;
  html: string;
}

export interface PluginContext {
  supportsWalletRpc: (method: string) => boolean;
  walletRpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  getPref: (key: string) => unknown;
  setPref: (key: string, value: unknown) => void;
  indexerBaseUrl: string | null;
  request: Request;
}

export interface PluginModule {
  handler: (request: Request, context: PluginContext) => Promise<Response | PluginResult>;
}

// ── Validation ────────────────────────────────────────────────────────────────

const VALID_ID = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;

function validateManifest(raw: unknown): PluginManifest {
  if (typeof raw !== 'object' || !raw) throw new Error('plugin.json must be a JSON object');
  const m = raw as Record<string, unknown>;
  for (const field of ['id', 'name', 'navLabel', 'version', 'entry']) {
    if (typeof m[field] !== 'string' || !(m[field] as string).trim()) {
      throw new Error(`plugin.json missing or invalid field: ${field}`);
    }
  }
  const validSections: PluginNavSection[] = ['wallet', 'assets', 'trade', 'apps'];
  if (m.navSection !== undefined && !validSections.includes(m.navSection as PluginNavSection)) {
    throw new Error(`plugin.json navSection must be one of: ${validSections.join(', ')}`);
  }
  if (m.navIcon !== undefined && typeof m.navIcon !== 'string') {
    throw new Error('plugin.json navIcon must be a string (SVG path d attribute)');
  }
  if (!VALID_ID.test(m.id as string)) {
    throw new Error(
      `plugin id "${m.id}" must match /^[a-z0-9][a-z0-9-]*[a-z0-9]$/ (no uppercase, no leading/trailing dash)`,
    );
  }
  return m as unknown as PluginManifest;
}

// ── Registry (SQLite-backed) ──────────────────────────────────────────────────

export function getInstalledPlugins(): PluginManifest[] {
  return getPref<PluginManifest[]>('plugins.registry') ?? [];
}

export function getEnabledPlugins(): PluginManifest[] {
  return getInstalledPlugins().filter(
    (p) => getPref<boolean>(`plugins.${p.id}.enabled`) === true,
  );
}

export function togglePlugin(id: string, enabled: boolean): void {
  if (!getInstalledPlugins().find((p) => p.id === id)) {
    throw new Error(`Plugin "${id}" is not installed`);
  }
  setPref(`plugins.${id}.enabled`, enabled);
}

// ── Install / Uninstall ───────────────────────────────────────────────────────

export async function installPlugin(buffer: Buffer): Promise<PluginManifest> {
  // Serialize installs: the read-modify-write on the registry pref and the
  // duplicate-id check must not interleave with another install's, or a
  // concurrent install silently vanishes from the registry (files stay on
  // disk, admin has to re-upload + burn another TOTP code).
  const done = installQueue.then(() => installPluginInner(buffer));
  // Swallow here so the queue never rejects; the caller still sees the error.
  installQueue = done.catch(() => {});
  return done;
}

let installQueue: Promise<unknown> = Promise.resolve();

function collectExtractedPaths(dir: string, out: string[] = [dir]): string[] {
  for (const name of readdirSync(dir)) {
    const child = join(dir, name);
    out.push(child);
    let st;
    try {
      st = statSync(child);
    } catch {
      // Dangling symlink or unreadable entry - let realpathSync below reject it
      continue;
    }
    if (st.isDirectory()) {
      collectExtractedPaths(child, out);
    }
  }
  return out;
}

async function installPluginInner(buffer: Buffer): Promise<PluginManifest> {
  // mkdtemp gives a unique directory per install - two same-millisecond
  // uploads must not share an extraction target.
  const tmpDir = mkdtempSync(join(tmpdir(), 'plugin-install-'));
  // The escape check canonicalizes every extracted entry; the base must be
  // canonical too or a symlinked TMPDIR (e.g. macOS /tmp -> /private/tmp)
  // rejects every path and fails 100% of installs.
  const realTmp = realpathSync(tmpDir);

  try {
    mkdirSync(tmpDir, { recursive: true });
    extractTgzArchive(buffer, tmpDir);

    // Defense-in-depth: verify no extracted path escapes tmpDir
    const allExtracted = collectExtractedPaths(tmpDir);
    const prefix = realTmp.endsWith(sep) ? realTmp : realTmp + sep;
    for (const p of allExtracted) {
      let real: string;
      try {
        real = realpathSync(p);
      } catch {
        throw new Error(`Archive contains path escaping extraction directory: ${p}`);
      }
      if (!real.startsWith(prefix) && real !== realTmp) {
        throw new Error(`Archive contains path escaping extraction directory: ${p}`);
      }
    }

    // Support both flat layout and single-directory layout (npm pack style)
    let pluginRoot = tmpDir;
    const entries = readdirSync(tmpDir);
    if (entries.length === 1 && statSync(join(tmpDir, entries[0])).isDirectory()) {
      pluginRoot = join(tmpDir, entries[0]);
    }

    const manifestPath = join(pluginRoot, 'plugin.json');
    if (!existsSync(manifestPath)) {
      throw new Error('plugin.json not found in archive root');
    }

    let manifest: PluginManifest;
    try {
      manifest = validateManifest(JSON.parse(readFileSync(manifestPath, 'utf-8')));
    } catch (err) {
      throw new Error(`Invalid plugin.json: ${(err as Error).message}`);
    }

    // Reject traversal attempts in the manifest entry (Minor hardening)
    if (manifest.entry.includes('..') || manifest.entry.startsWith('/') || manifest.entry.startsWith('\\')) {
      throw new Error(`Invalid plugin.json: entry "${manifest.entry}" must be a relative path without ".."`);
    }
    const entryPath = join(pluginRoot, manifest.entry);
    if (!existsSync(entryPath)) {
      throw new Error(`Entry file "${manifest.entry}" not found in archive`);
    }

    const existing = getInstalledPlugins();
    if (existing.find((p) => p.id === manifest.id)) {
      throw new Error(`Plugin "${manifest.id}" is already installed. Uninstall it first.`);
    }

    const destDir = join(PLUGINS_DIR, manifest.id);
    mkdirSync(PLUGINS_DIR, { recursive: true });
    // A crashed prior install can leave the directory without a registry
    // entry; clear first so stale files never linger.
    rmSync(destDir, { recursive: true, force: true });
    cpSync(pluginRoot, destDir, { recursive: true });

    existing.push(manifest);
    setPref('plugins.registry', existing);
    setPref(`plugins.${manifest.id}.enabled`, false);
    invalidatePluginCache(manifest.id);

    return manifest;
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export async function uninstallPlugin(id: string): Promise<void> {
  // Serialize against installs too: an uninstall interleaving with a queued
  // install's registry write could drop the fresh install from the registry
  // (files on disk, id gone) or resurrect the uninstalled id (files gone,
  // id still listed). Same queue, same reasoning as installPlugin.
  const done = installQueue.then(() => uninstallInner(id));
  installQueue = done.catch(() => {});
  return done;
}

async function uninstallInner(id: string): Promise<void> {
  const plugins = getInstalledPlugins();
  const idx = plugins.findIndex((p) => p.id === id);
  if (idx === -1) throw new Error(`Plugin "${id}" is not installed`);

  try { rmSync(join(PLUGINS_DIR, id), { recursive: true }); } catch { /* ignore */ }

  plugins.splice(idx, 1);
  setPref('plugins.registry', plugins);
  deletePref(`plugins.${id}.enabled`);
  invalidatePluginCache(id);
}

// ── Module cache & loader ─────────────────────────────────────────────────────

const _generations = new Map<string, number>();
const _cache = new Map<string, { gen: number; module: PluginModule }>();

function invalidatePluginCache(id: string): void {
  _generations.set(id, (_generations.get(id) ?? 0) + 1);
  _cache.delete(id);
}

export async function loadPluginHandler(id: string): Promise<PluginModule> {
  const gen = _generations.get(id) ?? 0;
  const cached = _cache.get(id);
  if (cached && cached.gen === gen) return cached.module;

  const manifest = getInstalledPlugins().find((p) => p.id === id);
  if (!manifest) throw new Error(`Plugin "${id}" is not installed`);

  // Defense in depth: validate at load time too (Minor hardening)
  if (manifest.entry.includes('..') || manifest.entry.startsWith('/')) {
    throw new Error(`Plugin "${id}" has an invalid entry path`);
  }

  const entryPath = join(PLUGINS_DIR, id, manifest.entry);
  // pathToFileURL percent-encodes reserved characters ('#', '?') so the
  // cache-busting query can't swallow part of the path.
  const url = `${pathToFileURL(entryPath).href}?gen=${gen}`;
  const module = await import(/* @vite-ignore */ url) as PluginModule;

  if (typeof module.handler !== 'function') {
    throw new Error(`Plugin "${id}" must export a "handler" function`);
  }

  _cache.set(id, { gen, module });
  return module;
}

// ── Context factory ───────────────────────────────────────────────────────────

export function makePluginContext(pluginId: string, request: Request): PluginContext {
  return {
    supportsWalletRpc: method => ALLOWED_RPC_METHODS.has(method),
    walletRpc: (method, params = {}) => {
      if (!ALLOWED_RPC_METHODS.has(method)) {
        return Promise.reject(new Error(`Method "${method}" is not permitted for plugins`));
      }
      if (BOUND_WALLET_METHODS.has(method)) {
        return withWalletLifecycle(async () => {
          const expected = request.headers.get('X-Nexus-Wallet');
          if (!expected || expected !== selectedWallet().id) throw new Error('Refresh and verify your wallet.');
          const verified = await verifySelectedWallet(expected, walletInfo);
          if (method === 'address_new' || method === 'staking_start' || method === 'staking_stop') {
            const context = accountContext(verified, walletNetwork(), new URLSearchParams());
            const target = accountTarget(context, { walletId: expected, network: request.headers.get('X-Nexus-Network'),
              account: typeof params.account === 'number' ? String(params.account) : null });
            if (target === null) throw new Error('Verify the wallet account and network.');
          }
          return rpcCall(method, params);
        });
      }
      return rpcCall(method, params);
    },
    getPref: (key) => getPref(`plugins.${pluginId}.data.${key}`),
    setPref: (key, value) => setPref(`plugins.${pluginId}.data.${key}`, value),
    indexerBaseUrl:
      process.env.INDEXER_ENABLED === 'true'
        ? // Same normalization as the built-in clients (trailing-slash 404s).
          indexerBaseUrl()
        : null,
    request,
  };
}
