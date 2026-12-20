/**
 * /api/ipfs-upload - Server-side proxy to IPFS pinning services.
 *
 * Supported providers (set IPFS_PROVIDER in .env):
 *   filebase - 5 GB free, always public  (FILEBASE_TOKEN)
 *              Bucket-specific API key from https://console.filebase.com/keys (scroll to bottom)
 *   pinata   - requires paid plan for public files  (PINATA_JWT)
 *   kubo     - installer-managed local node (NEXUS_KUBO_ENABLED)
 *
 * Backward compatibility: if IPFS_PROVIDER is unset but PINATA_JWT is present,
 * Pinata is used automatically.
 *
 * Returns 503 if no provider is configured.
 */

import type { APIRoute } from 'astro';
import { getStringPref } from '@/lib/prefs-db';
import { json, readFormWithinLimit } from '@/lib/api-utils';
import { kuboAvailable, pinToKubo } from '@/lib/kubo';

/** Hard cap for a single pinning-provider upload. */
const UPLOAD_TIMEOUT_MS = 120_000;
const MAX_UPLOAD_SIZE = 50 * 1024 * 1024;
const MAX_FORM_SIZE = MAX_UPLOAD_SIZE + 64 * 1024;

// Reserve a full upload slot before buffering. Hold it until the provider
// finishes so concurrent requests cannot grow the worker's memory unbounded.
let activeUploads = 0;
const MAX_IN_FLIGHT = 2;
export async function withUploadSlot(run: () => Promise<Response>): Promise<Response> {
  if (activeUploads >= MAX_IN_FLIGHT) {
    return json({ ok: false, error: { message: 'Uploads busy. Wait for another upload to finish.' } }, 429);
  }
  activeUploads++;
  try {
    return await run();
  } finally {
    activeUploads--;
  }
}

export const POST: APIRoute = async ({ request }) => withUploadSlot(() => upload(request));

async function upload(request: Request) {
  if (Number(request.headers.get('content-length')) > MAX_FORM_SIZE) {
    return json({ ok: false, error: { message: 'Upload too large (max 50 MB per file)' } }, 413);
  }
  const formData = await readFormWithinLimit(request, MAX_FORM_SIZE);
  if (!formData) return json({ ok: false, error: { message: 'Invalid or oversized upload form' } }, 400);

  const file = formData.get('file');
  if (!file || !(file instanceof File)) {
    return json({ ok: false, error: { message: 'Missing file field' } }, 400);
  }

  return publishFile(file);
}

// A fresh worker starts a fresh budget. Provider quotas remain the hard
// account-wide limit across processes and restarts.
let budgetStart = Date.now();
let publishedBytes = 0;
export async function publishFile(file: File): Promise<Response> {
  const provider = getStringPref('ipfs.provider');
  const effectiveProvider = provider || (getStringPref('ipfs.pinata_jwt') ? 'pinata' : '');
  if (!effectiveProvider) {
    return json({ ok: false, error: { message: 'IPFS upload not configured. Set up a provider in Settings.' } }, 503);
  }
  if (file.size > MAX_UPLOAD_SIZE) {
    return json({ ok: false, error: { message: 'File too large (max 50 MB)' } }, 413);
  }

  if (Date.now() - budgetStart >= 600_000) {
    budgetStart = Date.now();
    publishedBytes = 0;
  }
  if (publishedBytes + file.size > 256 * 1024 * 1024) {
    return json({ ok: false, error: { message: 'Upload limit reached. Try again in ten minutes.' } }, 429);
  }
  publishedBytes += file.size;
  switch (effectiveProvider) {
    case 'filebase':
      return uploadToFilebase(file, getStringPref('ipfs.filebase_token'));
    case 'pinata':
      return uploadToPinata(file, getStringPref('ipfs.pinata_jwt'));
    case 'kubo': {
      if (!kuboAvailable()) return json({ ok: false, error: { message: 'Local Kubo is not enabled in this deployment.' } }, 503);
      const result = await pinToKubo(file);
      return result.ok
        ? json({ ok: true, cid: result.cid, url: `ipfs://${result.cid}` }, 200)
        : json({ ok: false, error: { message: result.message } }, result.status);
    }
    default:
      return json({ ok: false, error: { message: `Unknown IPFS provider: ${effectiveProvider}` } }, 503);
  }
}

// ── Filebase (IPFS RPC API) ───────────────────────────────────────────────────

async function uploadToFilebase(file: File, token: string): Promise<Response> {
  if (!token) return json({ ok: false, error: { message: 'Filebase token not configured. Set it in Settings.' } }, 503);

  const form = new FormData();
  form.append('file', file, file.name);

  let res: Response;
  try {
    // A stalled upload must not hold the request (and its 50MB body)
    // open forever.
    res = await fetch('https://rpc.filebase.io/api/v0/add', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      return json({ ok: false, error: { message: 'Filebase upload timed out.' } }, 504);
    }
    return json({ ok: false, error: { message: `Filebase unreachable: ${String(err)}` } }, 502);
  }

  let data: { Name?: string; Hash?: string; Size?: string; Message?: string };
  try {
    data = await res.json();
  } catch (err) {
    return json({ ok: false, error: { message: `Failed to read Filebase response: ${String(err)}` } }, 502);
  }

  console.log(`[ipfs-upload] Filebase status=${res.status} hash=${data.Hash}`);

  if (!res.ok) {
    return json({ ok: false, error: { message: data.Message ?? `Filebase error ${res.status}` } }, 502);
  }

  const cid = data.Hash;
  if (!cid) {
    return json({ ok: false, error: { message: 'Filebase returned no CID' } }, 502);
  }

  return json({ ok: true, cid, url: `ipfs://${cid}` }, 200);
}

// ── Pinata ────────────────────────────────────────────────────────────────────

async function uploadToPinata(file: File, jwt: string): Promise<Response> {
  if (!jwt) return json({ ok: false, error: { message: 'Pinata JWT not configured. Set it in Settings.' } }, 503);

  const pinataForm = new FormData();
  pinataForm.append('file', file, file.name);
  pinataForm.append('name', file.name);
  pinataForm.append('network', 'public');

  let pinataRes: Response;
  try {
    pinataRes = await fetch('https://uploads.pinata.cloud/v3/files', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}` },
      body: pinataForm,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      return json({ ok: false, error: { message: 'Pinata upload timed out.' } }, 504);
    }
    return json({ ok: false, error: { message: `Pinata unreachable: ${String(err)}` } }, 502);
  }

  let rawBody: string;
  try {
    rawBody = await pinataRes.text();
  } catch (err) {
    return json({ ok: false, error: { message: `Failed to read Pinata response: ${String(err)}` } }, 502);
  }

  console.log(`[ipfs-upload] Pinata status=${pinataRes.status} body=${rawBody}`);

  let data: { data?: { cid: string }; error?: string };
  try {
    data = JSON.parse(rawBody);
  } catch {
    return json({ ok: false, error: { message: `Pinata returned non-JSON (status ${pinataRes.status}): ${rawBody.slice(0, 200)}` } }, 502);
  }

  if (!pinataRes.ok) {
    const msg = data.error ?? `Pinata error ${pinataRes.status}`;
    return json({ ok: false, error: { message: msg } }, 502);
  }

  const cid = data.data?.cid;
  if (!cid) {
    return json({ ok: false, error: { message: `Pinata returned no CID: ${rawBody.slice(0, 500)}` } }, 502);
  }

  return json({ ok: true, cid, url: `ipfs://${cid}` }, 200);
}

// ── Shared ────────────────────────────────────────────────────────────────────
