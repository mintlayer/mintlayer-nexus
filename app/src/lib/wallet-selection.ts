import { defaultWalletFilename, isDesktopRuntime, getDaemonUploadFilePath, getDaemonWalletPath, getLocalUploadFilePath, getLocalWalletPath } from './paths';
import { getPref, setPref, deletePref, withPrefsTransaction } from './prefs-db';

// The daemon owns one open wallet. Do not queue stale operations across an
// identity change: callers must refresh and explicitly retry instead.
let busy = false;
let readers = 0;
let epoch = 0;

/** Display snapshots never survive an exclusive operation or a wallet event. */
export function walletEpoch() { return epoch; }
export function invalidateWalletSnapshots() { epoch++; }

export class WalletBusy extends Error {}

export async function withWalletLifecycle<T>(operation: () => Promise<T>): Promise<T> {
  if (busy || readers) throw new WalletBusy('Another wallet operation is in progress. Wait for it to finish.');
  busy = true;
  try { return await operation(); } finally {
    invalidateWalletSnapshots();
    busy = false;
  }
}

// Read-only address and token scans can run together, but a switch cannot
// interrupt them. Never queue a pending write for a different wallet.
export async function withWalletRead<T>(operation: () => Promise<T>): Promise<T> {
  if (busy) throw new WalletBusy('Wallet operation in progress.');
  readers++;
  try { return await operation(); } finally { readers--; }
}

export function walletNetwork(): string {
  return (process.env.NETWORK || 'mainnet').toLowerCase();
}

// Setup can replace a missing selection, but an old tab must not silently
// follow the daemon to another network or a different selected file.
export function selectionMatchesForm(form: FormData) {
  if (form.get('network') !== walletNetwork()) return false;
  let current = '';
  try { current = selectedWallet().id ?? ''; } catch (error) {
    if (!(error instanceof SelectionRequired)) return false;
  }
  return form.get('wallet_id') === current;
}

export function walletPassword(form: FormData, field: 'passphrase' | 'wallet_encryption_key') {
  const value = form.get(field);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

// Desktop networks share the preference database, not the daemon or wallet.
function key(name: string) {
  return isDesktopRuntime() ? `wallet.${walletNetwork()}.${name}` : `wallet.${name}`;
}

export function walletPreference<T>(name: 'origin' | 'created_at') {
  return getPref<T>(key(name));
}

interface Selection { file: string; id: string }
const generated = /^(upload|recovered)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.wallet$/;

export class SelectionRequired extends Error {}
export class LegacyUpload extends SelectionRequired {
  constructor() {
    super('After the update, Nexus needs you to confirm which wallet to open. Go to Setup to reopen a saved copy or choose your wallet backup. You don’t need to create a new wallet.');
  }
}

export function canReopenLegacyUpload() {
  if (getPref(key('selection')) || getPref(key('selection_required')) || getPref(key('switch_pending'))) return false;
  if (isDesktopRuntime() && (getPref('wallet.selection') || getPref('wallet.selection_required') || getPref('wallet.switch_pending'))) return false;
  return (walletPreference<string>('origin') ?? getPref('wallet.origin')) === 'upload';
}

export function isUploadFilename(file: string) {
  return file.startsWith('upload-') && generated.test(file);
}

// Persist uncertainty across restarts. A failed cleanup must never allow a
// default-file backup while the daemon may still have the candidate open.
export async function switchWallet(operation: () => Promise<void>, close: () => Promise<unknown>, notOpen: (e: unknown) => boolean) {
  const wasPending = beginSelectionChange();
  try {
    await operation();
  } catch (error) {
    try { await close(); } catch (cleanup) {
      if (!notOpen(cleanup)) throw new SelectionRequired('Wallet switch incomplete. Restart the wallet daemon and reopen your backup through Setup.');
    }
    if (!wasPending) deletePref(key('switch_pending'));
    throw error;
  }
}

type Probe = {
  walletInfo(options?: { timeoutMs?: number }): Promise<{ wallet_id: string }>;
  isWalletNotOpenError(error: unknown): boolean;
};

async function requireClosed(deps: Probe) {
  try { await deps.walletInfo(); } catch (error) {
    if (deps.isWalletNotOpenError(error)) return;
    throw error;
  }
  throw new Error('Close the current wallet before opening another wallet.');
}

// Only the explicit Reopen action can abandon an incomplete switch. Never
// clear this flag on a transient daemon error or a background dashboard poll.
export async function resumePreviousSelection(deps: Probe) {
  if (getPref(key('switch_pending')) !== true) return;
  await requireClosed(deps);
  deletePref(key('switch_pending'));
}

export function setupDefaultWallet<T>(deps: Probe, origin: 'create' | 'import', create: () => Promise<T>, createdAt?: number) {
  return withWalletLifecycle(async () => {
    await requireClosed(deps);
    const wasPending = beginSelectionChange();
    let value: T;
    try { value = await create(); } catch (error) {
      // A transport failure may be an unacknowledged success.
      if (!wasPending) await resumePreviousSelection(deps).catch(() => {});
      throw error;
    }
    try {
      const { wallet_id: id } = await deps.walletInfo();
      saveWalletSelection(origin, { file: defaultWalletFilename(), id }, createdAt);
      return { value, saved: true };
    } catch {
      // Creation has committed. Do not lose the one-time phrase or silently
      // fall back to the previous wallet if saving preferences failed.
      return { value, saved: false };
    }
  });
}

export function openUploadedWallet(deps: Probe & {
  openWallet(path: string, password?: string): Promise<unknown>;
  walletClose(): Promise<unknown>;
  isTimeout?(error: unknown): boolean;
}, stage: () => Promise<string>, password?: string) {
  return withWalletLifecycle(async () => {
    await requireClosed(deps);
    const file = await stage();
    await switchWallet(async () => {
      await deps.openWallet(getDaemonUploadFilePath(file), password);
      // A catch-up scan can occupy the RPC worker for longer than a single
      // request timeout. Retry only the read, never the wallet open.
      const info = await deps.walletInfo().catch(error => {
        if (!deps.isTimeout?.(error)) throw error;
        // Match wallet_recover: a scan can outlast the normal RPC deadline.
        return deps.walletInfo({ timeoutMs: 0 });
      });
      saveWalletSelection('upload', { file, id: info.wallet_id });
    }, deps.walletClose, deps.isWalletNotOpenError);
  });
}

function beginSelectionChange() {
  const wasPending = getPref(key('switch_pending')) === true;
  setPref(key('switch_pending'), true);
  return wasPending;
}

export function selectedWallet() {
  if (getPref(key('switch_pending')) === true) throw new SelectionRequired('Wallet selection unconfirmed. Close the active wallet in Settings, then explicitly reopen the previous wallet or use Setup.');
  const selection = getPref<Selection>(key('selection'));
  if (!selection) {
    const origin = walletPreference<string>('origin');
    // Never guess which network owns an old unscoped upload.
    const legacy = isDesktopRuntime() && !origin && (getPref('wallet.origin') === 'upload' || getPref('wallet.selection') || getPref('wallet.switch_pending'));
    if (legacy || origin === 'upload') {
      if (canReopenLegacyUpload()) throw new LegacyUpload();
      throw new SelectionRequired('Nexus can’t confirm which wallet to open. In Setup, choose “Upload existing wallet file” and select your original wallet backup.');
    }
    // Before file selections existed, Docker setup imported directly into
    // mintlayer.wallet. Only that legacy state may adopt the default on open.
    if (origin === 'recovered' || (origin === 'import' && isDesktopRuntime()) || getPref(key('selection_required'))) {
      throw new SelectionRequired('Missing wallet selection. Reopen the original backup through Setup.');
    }
    // This path may be opened by Nexus, but is not eligible for export or
    // actions until the successful open establishes the file identity.
    return { local: getLocalWalletPath(), rpc: getDaemonWalletPath(), id: null };
  }
  if (selection.file === defaultWalletFilename() && typeof selection.id === 'string' && selection.id) {
    return { local: getLocalWalletPath(), rpc: getDaemonWalletPath(), id: selection.id };
  }
  if (typeof selection.file !== 'string' || !generated.test(selection.file) || typeof selection.id !== 'string' || !selection.id) {
    throw new Error('Invalid wallet selection. Check the wallet file before continuing.');
  }
  return { local: getLocalUploadFilePath(selection.file), rpc: getDaemonUploadFilePath(selection.file), id: selection.id };
}

export function saveWalletSelection(origin: 'create' | 'import' | 'upload' | 'recovered' | 'existing', selection: Selection, createdAt?: number) {
  if ((!generated.test(selection.file) && selection.file !== defaultWalletFilename()) || typeof selection.id !== 'string' || !selection.id) {
    throw new Error('Could not verify wallet identity.');
  }
  withPrefsTransaction(() => {
    setPref(key('selection'), selection);
    setPref(key('selection_required'), true);
    deletePref(key('switch_pending'));
    setPref(key('origin'), origin);
    if (createdAt) setPref(key('created_at'), createdAt);
    else deletePref(key('created_at'));
  });
}

// Hold the lifecycle lock through the operation, not just the identity read.
// A preflight conflict is distinct from a lost response after submission.
export async function withDisplayedWallet<T extends { wallet_id: string }>(expected: unknown, info: () => Promise<T>,
  run: (wallet: ReturnType<typeof selectedWallet>, verified: T) => Promise<Response>, readOnly = false): Promise<Response> {
  if (typeof expected !== 'string' || !expected) return walletConflict();
  return withActiveWallet(info, run, expected, readOnly);
}

function walletConflict() {
  return Response.json({ ok: false, error: 'Wallet changed or unavailable. Refresh and verify the wallet before continuing.' },
    { status: 409, headers: { 'Cache-Control': 'no-store' } });
}

export async function withActiveWallet<T extends { wallet_id: string }>(info: () => Promise<T>,
  run: (wallet: ReturnType<typeof selectedWallet>, verified: T) => Promise<Response>, expected?: string, readOnly = false): Promise<Response> {
  if (busy || (!readOnly && readers)) return walletConflict();
  const lease = readOnly ? withWalletRead : withWalletLifecycle;
  return lease(async () => {
    let wallet: ReturnType<typeof selectedWallet>;
    let verified: T;
    try {
      wallet = selectedWallet();
      verified = await info();
      const active = verified.wallet_id;
      if (!active || wallet.id !== active || (expected && active !== expected)) return walletConflict();
    } catch { return walletConflict(); }
    return run(wallet, verified);
  });
}

// Use only immediately after *our* successful open of the selected path,
// never on an already-open daemon (another client can change its wallet).
export async function confirmOpenedWallet(id: string | null, info: Probe['walletInfo']) {
  if (id) return verifySelectedWallet(id, info);
  // Only for the first successful open: wait through the catch-up scan
  // rather than abandoning the one opportunity to bind this exact file.
  const { wallet_id } = await info({ timeoutMs: 0 });
  saveWalletSelection('existing', { file: defaultWalletFilename(), id: wallet_id });
}

export async function verifySelectedWallet<T extends { wallet_id: string }>(id: string | null, info: () => Promise<T>) {
  if (!id) throw new SelectionRequired('Wallet file identity unknown. Close the wallet in Settings and reopen it in Nexus.');
  const verified = await info();
  if (verified.wallet_id !== id) {
    throw new Error('The active wallet does not match the saved selection. Check the wallet before continuing.');
  }
  return verified;
}
