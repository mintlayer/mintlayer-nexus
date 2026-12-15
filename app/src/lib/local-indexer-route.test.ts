import { describe, it, expect, vi, afterEach } from 'vitest';
import { GET } from '@/pages/api/local-indexer/[...path]';

const getTokensInfoMock = vi.fn();
vi.mock('@/lib/wallet-rpc', () => ({
  getTokensInfo: (...a: unknown[]) => getTokensInfoMock(...(a as [])),
}));

function makeCtx(path: string, url = `http://localhost:4321/api/local-indexer/${path}`) {
  return {
    params: { path },
    request: new Request(url),
  } as unknown as Parameters<typeof GET>[0];
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('GET /api/local-indexer/[...path]', () => {
  it('returns 503 when INDEXER_ENABLED is not true', async () => {
    vi.stubEnv('INDEXER_ENABLED', 'false');
    const res = await GET(makeCtx('chain/tip'));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toContain('Local indexer is disabled');
  });

  it('rejects empty or traversal paths with 400', async () => {
    vi.stubEnv('INDEXER_ENABLED', 'true');
    expect((await GET(makeCtx(''))).status).toBe(400);
    expect((await GET(makeCtx('../secret'))).status).toBe(400);
    expect((await GET(makeCtx('http://evil.example/x'))).status).toBe(400);
  });

  it('forwards read-only GET requests to the configured local INDEXER_URL', async () => {
    vi.stubEnv('INDEXER_ENABLED', 'true');
    vi.stubEnv('INDEXER_URL', 'http://127.0.0.1:13000');
    const mockFetch = vi.fn(async () => new Response('{"block_height":42}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', mockFetch);

    const res = await GET(makeCtx('token/tmltk1', 'http://localhost:4321/api/local-indexer/token/tmltk1?limit=5'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ block_height: 42 });
    expect(mockFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:13000/api/v2/token/tmltk1?limit=5',
      expect.objectContaining({ method: 'GET', redirect: 'error' }),
    );
  });

  it('returns 502 when the local indexer is unreachable', async () => {
    vi.stubEnv('INDEXER_ENABLED', 'true');
    vi.stubEnv('INDEXER_URL', 'http://127.0.0.1:13000');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));

    const res = await GET(makeCtx('chain/tip'));
    expect(res.status).toBe(502);
  });

  it('falls back to local node-daemon chainstate for token/<id> metadata when indexer is disabled', async () => {
    vi.stubEnv('INDEXER_ENABLED', 'false');
    getTokensInfoMock.mockResolvedValue([
      {
        type: 'FungibleToken',
        content: {
          token_id: 'HexifiedTokenId{0x1234}',
          token_ticker: { text: 'mlDAI', hex: '6d6c444149' },
          number_of_decimals: 18,
          metadata_uri: { text: 'ipfs://QmUMiaBZZ79bhSpBkTpCQGNzy6wMJ3a3KZWU69AmAzcTLK', hex: '' },
        },
      },
    ]);

    const res = await GET(makeCtx('token/mmltk15zqmvanqu08h79dq2amn87nxgqvj3gmlcg3pm7ukhzhh8xghgwqs7j8970'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      token_ticker: { string: 'mlDAI' },
      number_of_decimals: 18,
      metadata_uri: { string: 'ipfs://QmUMiaBZZ79bhSpBkTpCQGNzy6wMJ3a3KZWU69AmAzcTLK' },
    });
  });
});
