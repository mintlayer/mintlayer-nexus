// Only installer-managed Kubo is supported. Never accept an RPC URL from a user.
const ADD_URL = 'http://kubo:5001/api/v0/add?cid-version=1&pin=true&quiet=true&progress=false';
export const KUBO_GATEWAY = 'http://kubo:8080/ipfs';

export function kuboAvailable(): boolean {
  return process.env.NEXUS_KUBO_ENABLED === 'true';
}

export function validIpfsProvider(provider: string): boolean {
  return provider === '' || provider === 'filebase' || provider === 'pinata' || (provider === 'kubo' && kuboAvailable());
}

// Kubo add produces CIDv1, sha2-256 with either the DAG-PB or raw codec.
const KUBO_CID = /^baf(?:ybei|krei)[a-z2-7]{51}[aeimquy4]$/;

type PinResult = { ok: true; cid: string } | { ok: false; status: number; message: string };
const PIN_FAILED = { ok: false, status: 502, message: 'Local Kubo could not pin this file.' } as const;

export async function pinToKubo(file: File): Promise<PinResult> {
  const body = new FormData();
  body.append('file', file, 'metadata');
  try {
    const response = await fetch(ADD_URL, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return PIN_FAILED;
    }
    const data = await response.json() as { Hash?: unknown } | null;
    return typeof data?.Hash === 'string' && KUBO_CID.test(data.Hash)
      ? { ok: true, cid: data.Hash }
      : PIN_FAILED;
  } catch (err) {
    return err instanceof Error && err.name === 'TimeoutError'
      ? { ok: false, status: 504, message: 'Local Kubo upload timed out.' }
      : PIN_FAILED;
  }
}
