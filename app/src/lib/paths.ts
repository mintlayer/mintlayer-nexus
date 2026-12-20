import { readdirSync, statSync } from 'node:fs';
import { join as fsJoin, posix, win32 } from 'node:path';

export const WALLET_FILENAME = 'mintlayer.wallet';

function joinPath(base: string, ...parts: string[]): string {
  const isWinPath = /^[A-Za-z]:/.test(base) || base.includes('\\');
  return isWinPath ? win32.join(base, ...parts) : posix.join(base, ...parts);
}

/** True when running inside the Tauri desktop supervisor rather than Docker/server mode. */
export function isDesktopRuntime(): boolean {
  return process.env.ML_RUNTIME === 'desktop';
}

/** Wallet data directory as seen by this Node process (default: Docker bind mount /app/mintlayer-data). */
export function getLocalDataDir(): string {
  return process.env.ML_LOCAL_DATA_DIR?.trim() || '/app/mintlayer-data';
}

/** Wallet data directory as seen by wallet-rpc-daemon (default: Docker mount /home/mintlayer). */
export function getDaemonDataDir(): string {
  return process.env.ML_DAEMON_DATA_DIR?.trim() || '/home/mintlayer';
}

/** Uploaded wallet directory as seen by this Node process (default: Docker mount /app/uploads). */
export function getLocalUploadsDir(): string {
  return process.env.ML_LOCAL_UPLOADS_DIR?.trim() || '/app/uploads';
}

/** Uploaded wallet directory as seen by wallet-rpc-daemon (default: <daemonDataDir>/uploads). */
export function getDaemonUploadsDir(): string {
  return process.env.ML_DAEMON_UPLOADS_DIR?.trim() || joinPath(getDaemonDataDir(), 'uploads');
}

// Keep the old desktop file untouched. It has no trustworthy network label.
export function defaultWalletFilename(): string {
  if (!isDesktopRuntime()) return WALLET_FILENAME;
  const network = process.env.NETWORK || 'mainnet';
  if (network !== 'mainnet' && network !== 'testnet') throw new Error('Unsupported desktop wallet network');
  return `mintlayer-${network}.wallet`;
}

export function legacyDesktopWalletPath() {
  return joinPath(getLocalDataDir(), WALLET_FILENAME);
}

/** Full default path as seen by this Node process. */
export function getLocalWalletPath(): string {
  return joinPath(getLocalDataDir(), defaultWalletFilename());
}

/** Full default path as seen by wallet-rpc-daemon. */
export function getDaemonWalletPath(): string {
  return joinPath(getDaemonDataDir(), defaultWalletFilename());
}

/** Full path to an uploaded wallet file `<fileName>` as seen by this Node process. */
export function getLocalUploadFilePath(fileName: string): string {
  return joinPath(getLocalUploadsDir(), fileName);
}

/** Full path to an uploaded wallet file `<fileName>` as seen by wallet-rpc-daemon. */
export function getDaemonUploadFilePath(fileName: string): string {
  return joinPath(getDaemonUploadsDir(), fileName);
}

/** Full path to an uploaded mintlayer.wallet as seen by this Node process. */
export function getLocalUploadedWalletPath(): string {
  return getLocalUploadFilePath(WALLET_FILENAME);
}

/** Full path to an uploaded mintlayer.wallet as seen by wallet-rpc-daemon. */
export function getDaemonUploadedWalletPath(): string {
  return getDaemonUploadFilePath(WALLET_FILENAME);
}

/** Recursively sum regular file sizes inside `dir`, ignoring missing dirs/files or permission races. */
export function getDirectorySizeBytes(dir: string | undefined, maxFiles = 50_000): number {
  const root = dir?.trim();
  if (!root) return 0;
  let total = 0;
  let seen = 0;
  const stack = [root];
  while (stack.length > 0 && seen < maxFiles) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (seen >= maxFiles) break;
      seen++;
      if (entry.isSymbolicLink()) continue;
      const full = fsJoin(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += statSync(full).size;
        } catch {
          /* file rotated/deleted concurrently */
        }
      }
    }
  }
  return total;
}

/** Count only the Core directories removed by chain cleanup. */
export function getBitcoinDiskUsageBytes(): number {
  const root = process.env.ML_BITCOIN_DATA_DIR?.trim();
  if (!root) return 0;
  let bytes = 0;
  for (const network of ['', 'testnet3', 'regtest', 'signet', 'testnet4']) {
    for (const name of ['blocks', 'chainstate', 'indexes']) {
      bytes += getDirectorySizeBytes(fsJoin(root, network, name));
    }
  }
  return bytes;
}

/** Human-readable decimal byte size (`18.4 GB`, `512 MB`, `420 KB`). */
export function formatDiskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1e12) return `${(bytes / 1e12).toFixed(2)} TB`;
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} KB`;
  return `${bytes} B`;
}
