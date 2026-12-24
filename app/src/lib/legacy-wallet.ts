import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, unlink } from 'node:fs/promises';
import { WALLET_UPLOAD_MAX_BYTES } from './api-utils';
import { getLocalUploadFilePath, getLocalUploadsDir, WALLET_FILENAME } from './paths';
import { canReopenLegacyUpload, isUploadFilename, openUploadedWallet, walletNetwork } from './wallet-selection';

// Older releases kept each upload, including failed attempts. Never infer the
// active wallet from modification time, or take a filesystem path from a form.
function fingerprint(name: string, stat: Stats) {
  return createHash('sha256').update(JSON.stringify([
    walletNetwork(), name, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs,
  ])).digest('hex');
}

async function inspect(name: string) {
  const path = getLocalUploadFilePath(name);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > WALLET_UPLOAD_MAX_BYTES) return null;
  // A standalone copy is not safe if SQLite still has uncheckpointed changes.
  for (const suffix of ['-wal', '-journal']) {
    const sidecar = await lstat(path + suffix).catch(err => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (sidecar) return null;
  }
  return { name, token: fingerprint(name, stat), size: stat.size, modified: stat.mtime };
}

export async function legacyWalletFiles() {
  if (!canReopenLegacyUpload()) return [];
  const names = await readdir(getLocalUploadsDir()).catch(() => [] as string[]);
  const files = [];
  for (const name of names) {
    if (name !== WALLET_FILENAME && !isUploadFilename(name)) continue;
    const file = await inspect(name).catch(() => null);
    if (file) files.push(file);
  }
  return files;
}

export function reopenLegacyWallet(deps: Parameters<typeof openUploadedWallet>[0], token: string, password?: string) {
  // The upload lifecycle checks the daemon is closed and holds the exclusive
  // lease through staging, wallet_open, wallet_info and selection persistence.
  return openUploadedWallet(deps, async () => {
    const changed = new Error('The saved wallet file changed. Reload Setup and check the file before trying again.');
    const file = (await legacyWalletFiles()).find(item => item.token === token);
    if (!file) throw changed;
    const source = await open(getLocalUploadFilePath(file.name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (fingerprint(file.name, await source.stat()) !== token) throw changed;
      const name = `recovered-${randomUUID()}.wallet`;
      const path = getLocalUploadFilePath(name);
      const copy = await open(path, 'wx', 0o600);
      try {
        try {
          await copy.writeFile(source.createReadStream({ autoClose: false, end: file.size - 1 }));
          if ((await copy.stat()).size !== file.size || (await inspect(file.name))?.token !== token) throw changed;
          await copy.sync();
        } finally { await copy.close(); }
      } catch (error) {
        // Only discard an incomplete copy before handoff, never the source.
        await unlink(path).catch(() => {});
        throw error;
      }
      return name;
    } finally { await source.close(); }
  }, password);
}
