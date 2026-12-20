import { describe, it, expect, vi, afterEach } from 'vitest';
import { GET, upstreamForPath, gatewaysForPath } from '../pages/ipfs/[...path]';

const CID_V0 = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
const CID_V1 = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

function ctx(path: string) {
  return { params: { path } };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('upstreamForPath', () => {
  it('accepts a CID with an optional subpath', () => {
    expect(upstreamForPath(CID_V0)).toBe(`${'https://bridge.mintlayer.org/ipfs'}/${CID_V0}`);
    expect(upstreamForPath(`${CID_V1}/metadata.json`)).toBe(
      `https://bridge.mintlayer.org/ipfs/${CID_V1}/metadata.json`,
    );
  });

  it('rejects non-CID paths and traversal', () => {
    expect(upstreamForPath('')).toBe(null);
    expect(upstreamForPath('../etc/passwd')).toBe(null);
    expect(upstreamForPath(`${CID_V0}/../../secret`)).toBe(null);
    expect(upstreamForPath('https://evil.example')).toBe(null);
    expect(upstreamForPath(`${CID_V0}/${'x'.repeat(200)}`)).toBe(null);
  });
  it('honours the IPFS_GATEWAY_URLS override (failover list)', () => {
    vi.stubEnv('IPFS_GATEWAY_URLS', 'https://a.example/ipfs, https://b.example/ipfs/');
    expect(gatewaysForPath(CID_V0)).toEqual([
      `https://a.example/ipfs/${CID_V0}`,
      `https://b.example/ipfs/${CID_V0}`,
    ]);
  });

  it('defaults to the production proxy only', () => {
    expect(gatewaysForPath(CID_V0)).toEqual([`https://bridge.mintlayer.org/ipfs/${CID_V0}`]);
  });
});

/** Two-gateway env for the failover/redirect behaviour tests. */
function stubTwoGateways() {
  vi.stubEnv(
    'IPFS_GATEWAY_URLS',
    'https://bridge.mintlayer.org/ipfs, https://ipfs.io/ipfs',
  );
}

describe('GET /ipfs/[...path]', () => {
  it('404s without a valid CID', async () => {
    const res = await GET(ctx('not-a-cid'));
    expect(res.status).toBe(404);
  });

  it('proxies JSON from the gateway with caching headers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('{"name":"mlPEPE"}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ) as unknown as typeof fetch,
    );
    const res = await GET(ctx(CID_V0));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain("sandbox");
    expect(await res.text()).toBe('{"name":"mlPEPE"}');
    expect(vi.mocked(fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(
      `https://bridge.mintlayer.org/ipfs/${CID_V0}`,
    );
    // Hop 1 is manual - same-site redirects (CIDv1 → subdomain
    // gateway) are followed, foreign ones are not.
    expect(
      (vi.mocked(fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as RequestInit)
        .redirect,
    ).toBe('manual');
  });

  it('fails over to the next gateway when the first one rejects', async () => {
    stubTwoGateways();
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        calls.push(String(url));
        if (calls.length === 1) {
          return new Response('gateway switching to service worker only', { status: 429 });
        }
        return new Response('{"name":"mlPEPE"}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    );
    const res = await GET(ctx(CID_V0));
    expect(res.status).toBe(200);
    expect(calls[0]).toBe(`https://bridge.mintlayer.org/ipfs/${CID_V0}`);
    expect(calls[1]).toBe(`https://ipfs.io/ipfs/${CID_V0}`);
    expect(res.headers.get('x-ipfs-gateway')).toBe('ipfs.io');
  });

  it('gives up honestly when the only configured proxy fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
    );
    const res = await GET(ctx(CID_V0));
    expect(res.status).toBe(502);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('retries a network-level throw on the same gateway once', async () => {
    // Cold connects to the proxy intermittently fail (ETIMEDOUT well
    // under the per-gateway budget) and succeed on an immediate retry.
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        calls.push(String(url));
        if (calls.length === 1) {
          const err = new Error('connect ETIMEDOUT') as Error & { cause?: unknown };
          err.cause = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
          throw err;
        }
        return new Response('{"ok":true}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    );
    const res = await GET(ctx(CID_V0));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe(calls[1]); // same gateway, retried
    expect(res.headers.get('x-ipfs-gateway')).toBe('bridge.mintlayer.org');
  });

  it('does not retry HTTP-level failures', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        calls.push(String(url));
        return new Response('still down', { status: 503 });
      }) as unknown as typeof fetch,
    );
    const res = await GET(ctx(CID_V0));
    expect(res.status).toBe(502);
    expect(calls).toHaveLength(1); // HTTP answer → next gateway (none) → give up
  });

  it('follows same-site redirects but never foreign ones', async () => {
    stubTwoGateways();
    const subdomain = `https://${CID_V0.toLowerCase()}.ipfs.ipfs.io/ipfs/${CID_V0}`;
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        calls.push(String(url));
        if (calls.length === 1) {
          // First gateway bounces to a FOREIGN host - must not be followed.
          expect(String(url)).toBe(`https://bridge.mintlayer.org/ipfs/${CID_V0}`);
          expect(init?.redirect).toBe('manual');
          return new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example/ipfs/steal' },
          });
        }
        if (calls.length === 2) {
          // Second gateway bounces to its OWN subdomain - followed.
          expect(String(url)).toBe(`https://ipfs.io/ipfs/${CID_V0}`);
          expect(init?.redirect).toBe('manual');
          return new Response(null, {
            status: 302,
            headers: { location: subdomain },
          });
        }
        expect(String(url)).toBe(subdomain);
        expect(init?.redirect).toBe('error');
        return new Response('{"ok":true}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    );
    const res = await GET(ctx(CID_V0));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":true}');
    expect(calls.some((c) => c.includes('evil.example'))).toBe(false);
  });

  it('refuses svg - same-origin svg can carry script', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('<svg onload="alert(1)"></svg>', {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        }),
      ) as unknown as typeof fetch,
    );
    expect((await GET(ctx(CID_V0))).status).toBe(415);
  });

  it('caps streamed bodies that lie about their size', async () => {
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024).fill(120));
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(big, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ) as unknown as typeof fetch,
    );
    expect((await GET(ctx(CID_V0))).status).toBe(413);
  });

  it('rejects disallowed content types', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('<html></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      ) as unknown as typeof fetch,
    );
    const res = await GET(ctx(CID_V0));
    expect(res.status).toBe(415);
  });

  it('enforces the size cap', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('x', {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-length': String(99 * 1024 * 1024) },
        }),
      ) as unknown as typeof fetch,
    );
    const res = await GET(ctx(CID_V0));
    expect(res.status).toBe(413);
  });

  it('maps upstream failure to 502 and fetch errors to 502', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })) as unknown as typeof fetch,
    );
    expect((await GET(ctx(CID_V0))).status).toBe(502);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    );
    expect((await GET(ctx(CID_V0))).status).toBe(502);
  });

  it('honours the IPFS_GATEWAY_URL override', async () => {
    vi.stubEnv('IPFS_GATEWAY_URL', 'https://gateway.example/ipfs/');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('{}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ) as unknown as typeof fetch,
    );
    await GET(ctx(CID_V0));
    expect(vi.mocked(fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(
      `https://gateway.example/ipfs/${CID_V0}`,
    );
  });
});
