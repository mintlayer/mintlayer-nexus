import { afterEach, describe, expect, it, vi } from 'vitest';
import { pinToKubo } from './kubo';

const cid = 'bafkreigh2akiscaildcgk5d3wz2outt7xwqdegz4u5pjd3wrmo35t4ztsy';
const file = new File(['synthetic metadata'], 'metadata.json');

afterEach(() => vi.unstubAllGlobals());

describe('Kubo pinning', () => {
  it('pins through a fixed server-only endpoint and returns a CID', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ Hash: cid }));
    vi.stubGlobal('fetch', fetch);
    expect(await pinToKubo(file)).toEqual({ ok: true, cid });
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe('http://kubo:5001/api/v0/add?cid-version=1&pin=true&quiet=true&progress=false');
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) });
    const uploaded = (options.body as FormData).get('file') as File;
    expect(uploaded.name).toBe('metadata');
    expect(await uploaded.text()).toBe(await file.text());
  });

  it.each(['not-a-cid', '', null, 'bafkrei' + 'a'.repeat(500)])('rejects an invalid CID: %s', async (hash) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ Hash: hash })));
    expect(await pinToKubo(file)).toMatchObject({ ok: false, status: 502 });
  });

  it('tells the caller about a timeout or outage without exposing upstream errors', async () => {
    const fetch = vi.fn().mockRejectedValue(new DOMException('private upstream context', 'TimeoutError'));
    vi.stubGlobal('fetch', fetch);
    expect(await pinToKubo(file)).toEqual({ ok: false, status: 504, message: 'Local Kubo upload timed out.' });
    fetch.mockResolvedValue(new Response('private upstream context', { status: 500 }));
    expect(await pinToKubo(file)).toEqual({ ok: false, status: 502, message: 'Local Kubo could not pin this file.' });
  });
});
