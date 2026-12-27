import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/step-up', () => ({
  requireStepUp: vi.fn(),
  totpFromBody: vi.fn(() => ''),
}));

const probe = vi.hoisted(() => vi.fn());
vi.mock('@/lib/wallet-rpc', () => ({
  walletInfo: probe,
  rpcCall: vi.fn(),
  WalletRpcError: class WalletRpcError extends Error {
    code: number;
    constructor(message: string, code: number) {
      super(message);
      this.code = code;
    }
  },
}));

import { rpcCall, WalletRpcError } from '@/lib/wallet-rpc';
import { requireStepUp } from '@/lib/step-up';

beforeEach(() => {
  probe.mockReset().mockResolvedValue({ wallet_id: 'A', account_names: [null, 'Ops', null] });
  vi.mocked(requireStepUp).mockClear();
  vi.mocked(rpcCall).mockClear();
  vi.mocked(requireStepUp).mockReturnValue({ ok: true });
});

const TOTP = { totp_code: '654321' };

function uploadContext(form: FormData, targetAccount = 2) {
  const headers = {
    'X-Nexus-Wallet': 'A', 'X-Nexus-Network': (process.env.NETWORK || 'mainnet').toLowerCase(),
    'X-Nexus-Account': String(targetAccount),
  };
  return {
    locals: { targetAccount },
    request: new Request('http://localhost/api/token-manage', { method: 'POST', body: form, headers }),
  } as never;
}

it.each(['easy', 'expert'])('authorizes %s fungible-token publication before pinning files', async mode => {
  const { POST } = await import('./token-manage');
  const publish = vi.spyOn(await import('./ipfs-upload'), 'publishFile')
    .mockImplementation(async () => Response.json({ ok: true, url: 'ipfs://fixture' }));
  const submit = () => {
    const form = new FormData();
    form.set('operation', JSON.stringify({ action: 'token_issue_new', params: VALID.issue, ...TOTP }));
    form.set('publish', 'yes');
    if (mode === 'easy') form.set('token_name', 'fixture');
    form.set(mode === 'easy' ? 'logo' : 'metadata_uri', new File(['test'], 'fixture.bin'));
    return POST(uploadContext(form));
  };
  try {
    vi.mocked(requireStepUp).mockReturnValueOnce({ ok: false, status: 401, error: 'Invalid code' });
    expect((await submit()).status).toBe(401);
    expect(publish).not.toHaveBeenCalled();
    vi.mocked(rpcCall).mockResolvedValueOnce({ tx_id: 'test' });
    expect((await submit()).status).toBe(200);
    expect(publish).toHaveBeenCalledTimes(mode === 'easy' ? 2 : 1);
    if (mode === 'easy') expect(JSON.parse(await publish.mock.calls[1][0].text())).toMatchObject({ name: 'fixture', image: 'ipfs://fixture' });
    expect(rpcCall).toHaveBeenCalledWith('token_issue_new', expect.objectContaining({
      metadata: expect.objectContaining({ metadata_uri: { hex: Buffer.from('ipfs://fixture').toString('hex') } }),
    }));
  } finally { publish.mockRestore(); }
});

it.each(['changed wallet', 'missing account', 'wrong digest'])('stops minting on %s during publication', async scenario => {
  const { POST } = await import('./token-manage');
  const publish = vi.spyOn(await import('./ipfs-upload'), 'publishFile').mockImplementation(async () => {
    probe.mockResolvedValue({ wallet_id: scenario === 'changed wallet' ? 'B' : 'A', account_names: [null] });
    return Response.json({ ok: true, url: 'ipfs://fixture' });
  });
  try {
    const form = new FormData();
    form.set('operation', JSON.stringify({ action: 'token_nft_issue_new', params: VALID.issue_nft, ...TOTP }));
    form.set('publish', 'yes');
    form.set('media_uri', new File([scenario === 'wrong digest' ? 'different' : 'test'], 'media.bin'));
    const response = await POST(uploadContext(form));
    expect(rpcCall).not.toHaveBeenCalled();
    if (scenario === 'wrong digest') {
      expect(response.status).toBe(400);
      expect(requireStepUp).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    } else {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, code_consumed: true, error: expect.stringContaining('public') });
    }
  } finally { publish.mockRestore(); }
});

it('does not publish NFT media until the mint passes step-up', async () => {
  const { POST } = await import('./token-manage');
  const publish = vi.spyOn(await import('./ipfs-upload'), 'publishFile')
    .mockResolvedValue(Response.json({ ok: true, url: 'ipfs://bafyexample' }));
  const submit = () => {
    const form = new FormData();
    form.set('operation', JSON.stringify({ action: 'token_nft_issue_new', params: VALID.issue_nft, ...TOTP }));
    form.set('publish', 'yes');
    form.set('media_uri', new File(['test'], 'media.bin'));
    return POST(uploadContext(form));
  };
  try {
    vi.mocked(requireStepUp).mockReturnValueOnce({ ok: false, status: 401, error: 'Invalid code' });
    expect((await submit()).status).toBe(401);
    expect(publish).not.toHaveBeenCalled();
    vi.mocked(rpcCall).mockResolvedValueOnce({ tx_id: 'test' });
    expect((await submit()).status).toBe(200);
    expect(publish).toHaveBeenCalledOnce();
    expect(rpcCall).toHaveBeenCalledWith('token_nft_issue_new', expect.objectContaining({
      metadata: expect.objectContaining({ media_uri: { hex: Buffer.from('ipfs://bafyexample').toString('hex') } }),
    }));
  } finally { publish.mockRestore(); }
});

const VALID = {
  issue: {
    account: 2,
    destination_address: 'ml1qsometestaddress0000000000000000000000000',
    metadata: {
      token_ticker: 'MYTKN',
      number_of_decimals: 6,
      metadata_uri: '',
      token_supply: { type: 'Unlimited' },
      is_freezable: true,
    },
    options: {},
  },
  issue_nft: {
    account: 2,
    destination_address: 'ml1qsometestaddress0000000000000000000000000',
    metadata: {
      media_hash: createHash('sha256').update('test').digest('hex'),
      name: 'Test NFT',
      description: null,
      ticker: 'TNFT',
      creator: null,
      icon_uri: { hex: '68747470733a2f2f6578616d706c65' },
      media_uri: null,
      additional_metadata_uri: null,
    },
    options: {},
  },
  mint: {
    account: 2,
    token_id: 'mmltk1q0000000000000000000000000000000000000',
    address: 'ml1qsometestaddress0000000000000000000000000',
    amount: { decimal: '10.5' },
    options: {},
  },
  unmint: {
    account: 2,
    token_id: 'mmltk1q0000000000000000000000000000000000000',
    amount: { decimal: '1' },
    options: {},
  },
  lock: { account_index: 2, token_id: 'mmltk1q0000000000000000000000000000000000000', options: {} },
  freeze: {
    account: 2,
    token_id: 'mmltk1q0000000000000000000000000000000000000',
    is_unfreezable: false,
    options: {},
  },
  unfreeze: { account: 2, token_id: 'mmltk1q0000000000000000000000000000000000000', options: {} },
  authority: {
    account: 2,
    token_id: 'mmltk1q0000000000000000000000000000000000000',
    address: 'ml1qsometestaddress0000000000000000000000000',
    options: {},
  },
  metaUri: {
    account: 2,
    token_id: 'mmltk1q0000000000000000000000000000000000000',
    metadata_uri: { hex: '2f697066732f616263' },
    options: {},
  },
} as const;

function makeCtx(body: unknown, targetAccount: unknown = 2) {
  return {
    locals: { targetAccount },
    request: new Request('http://localhost/api/token-manage', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  } as never;
}

describe('POST /api/token-manage', () => {
  it('uses the verified account for every operation, including account_index for locking', async () => {
    const { POST } = await import('./token-manage');
    const operations = {
      token_issue_new: VALID.issue, token_nft_issue_new: VALID.issue_nft, token_mint: VALID.mint,
      token_unmint: VALID.unmint, token_lock_supply: VALID.lock, token_freeze: VALID.freeze,
      token_unfreeze: VALID.unfreeze, token_change_authority: VALID.authority, token_change_metadata_uri: VALID.metaUri,
    };
    vi.mocked(rpcCall).mockResolvedValue({ tx_id: 'test' });
    for (const [action, params] of Object.entries(operations)) {
      expect((await POST(makeCtx({ action, params, ...TOTP }))).status).toBe(200);
      expect(rpcCall).toHaveBeenLastCalledWith(action, params);
    }
    const params = { ...VALID.mint, account: 0 };
    expect((await POST(makeCtx({ action: 'token_mint', params, ...TOTP }, 0))).status).toBe(200);
  });

  it('rejects missing, malformed, mixed and mismatched accounts before step-up', async () => {
    const { POST } = await import('./token-manage');
    for (const account of [undefined, '2', 'all', null, 0, -1, 1.5, [2]]) {
      const res = await POST(makeCtx({ action: 'token_mint', params: { ...VALID.mint, account }, ...TOTP }));
      expect(res.status).toBe(400);
    }
    for (const body of [
      { action: 'token_mint', params: { ...VALID.mint, account_index: 0 } },
      { action: 'token_lock_supply', params: { ...VALID.lock, account: 2 } },
      { action: 'token_lock_supply', params: { ...VALID.lock, account_index: '2' } },
      { action: 'token_mint', params: VALID.mint, account: 1 },
    ]) expect((await POST(makeCtx({ ...body, ...TOTP }))).status).toBe(400);
    for (const target of [null, 'all', -1, 1.5]) {
      expect((await POST(makeCtx({ action: 'token_mint', params: VALID.mint, ...TOTP }, target))).status).toBe(409);
    }
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(rpcCall).not.toHaveBeenCalled();
  });

  it('does not step up or publish mismatched, mixed or unapproved uploads', async () => {
    const { POST } = await import('./token-manage');
    const publish = vi.spyOn(await import('./ipfs-upload'), 'publishFile').mockRejectedValue(new Error('unexpected pin'));
    try {
      for (const params of [VALID.issue, { ...VALID.issue, account: 0 }, { ...VALID.issue, account_index: 1 }]) {
        const form = new FormData();
        form.set('operation', JSON.stringify({ action: 'token_issue_new', params, ...TOTP }));
        if (params !== VALID.issue) form.set('publish', 'yes');
        form.set('token_name', 'fixture');
        expect((await POST(uploadContext(form))).status).toBe(400);
      }
      expect(publish).not.toHaveBeenCalled();
      expect(requireStepUp).not.toHaveBeenCalled();
      expect(rpcCall).not.toHaveBeenCalled();
    } finally { publish.mockRestore(); }
  });

  it('returns 400 for an unknown action', async () => {
    const { POST } = await import('@/pages/api/token-manage');
    const res = await POST(makeCtx({ action: 'token_mint_all', params: {}, ...TOTP }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false });
  });

  it('rejects invalid params per action WITHOUT burning the TOTP code', async () => {
    const { POST } = await import('@/pages/api/token-manage');
    const cases = [
      { action: 'token_mint', params: { ...VALID.mint, amount: { decimal: '-1' } } },
      { action: 'token_mint', params: { ...VALID.mint, token_id: 'short' } },
      { action: 'token_issue_new', params: { ...VALID.issue, metadata: { ...VALID.issue.metadata, token_ticker: 'TOOLONGTICKER' } } },
      { action: 'token_issue_new', params: { ...VALID.issue, metadata: { ...VALID.issue.metadata, number_of_decimals: 19 } } },
      { action: 'token_issue_new', params: { ...VALID.issue, metadata: { ...VALID.issue.metadata, is_freezable: 'yes' } } },
      { action: 'token_freeze', params: { ...VALID.freeze, is_unfreezable: 'nope' } },
      { action: 'token_change_authority', params: { ...VALID.authority, address: '!!!' } },
      { action: 'token_change_metadata_uri', params: { ...VALID.metaUri, metadata_uri: { hex: 5 } } },
      { action: 'token_nft_issue_new', params: { ...VALID.issue_nft, metadata: { ...VALID.issue_nft.metadata, creator: '0x1' } } },
      { action: 'token_unmint', params: { ...VALID.unmint, amount: { decimal: 'abc' } } },
      { action: 'token_lock_supply', params: { ...VALID.lock, account_index: 1 } },
      { action: 'token_unfreeze', params: { ...VALID.unfreeze, token_id: undefined } },
    ];
    for (const c of cases) {
      const res = await POST(makeCtx({ ...c, ...TOTP }));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false });
    }
    expect(requireStepUp).not.toHaveBeenCalled();
  });

  it('performs a mint when step-up passes', async () => {
    const { POST } = await import('@/pages/api/token-manage');
    vi.mocked(rpcCall).mockResolvedValue({ tx_id: '0xtx' });
    const res = await POST(makeCtx({ action: 'token_mint', params: VALID.mint, ...TOTP }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, result: { tx_id: '0xtx' } });
    expect(rpcCall).toHaveBeenCalledWith('token_mint', VALID.mint);
    expect(requireStepUp).toHaveBeenCalledTimes(1);
  });

  it('flags code_consumed on daemon rejection (502)', async () => {
    const { POST } = await import('@/pages/api/token-manage');
    vi.mocked(rpcCall).mockRejectedValue(
      new WalletRpcError('not enough funds', -32005),
    );
    const res = await POST(makeCtx({ action: 'token_mint', params: VALID.mint, ...TOTP }));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false, code_consumed: true, error: 'not enough funds' });
  });

  it('redacts transport-class daemon errors (no URL leak)', async () => {
    const { POST } = await import('@/pages/api/token-manage');
    vi.mocked(rpcCall).mockRejectedValue(
      new WalletRpcError('Cannot reach wallet-rpc-daemon at http://127.0.0.1:8556 - is it running?', -32000),
    );
    const res = await POST(makeCtx({ action: 'token_mint', params: VALID.mint, ...TOTP }));
    expect(res.status).toBe(502);
    const data = await res.json();
    expect(data.code_consumed).toBe(true);
    expect(data.error).not.toContain('127.0.0.1');
    expect(data.error).toContain('wallet service is unavailable');
  });

  it('flags code_consumed with a generic message on unexpected errors (500)', async () => {
    const { POST } = await import('@/pages/api/token-manage');
    vi.mocked(rpcCall).mockRejectedValue(new Error('connect ECONNREFUSED http://127.0.0.1:8256'));
    const res = await POST(makeCtx({ action: 'token_mint', params: VALID.mint, ...TOTP }));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; error: string; code_consumed: boolean };
    expect(body.ok).toBe(false);
    expect(body.code_consumed).toBe(true);
    expect(body.error).not.toContain('127.0.0.1');
    expect(body.error).not.toContain('8256');
  });

  it('passes through step-up failures (429 throttled)', async () => {
    const { POST } = await import('@/pages/api/token-manage');
    vi.mocked(requireStepUp).mockReturnValue({
      ok: false,
      error: 'Too many attempts. Try again in 15 minutes.',
      status: 429,
    });
    const res = await POST(makeCtx({ action: 'token_mint', params: VALID.mint, ...TOTP }));
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ ok: false });
    expect(rpcCall).not.toHaveBeenCalled();
  });

  it('requires a totp_code', async () => {
    const { POST } = await import('@/pages/api/token-manage');
    vi.mocked(requireStepUp).mockReturnValue({
      ok: false,
      error: '2FA code required',
      status: 401,
    });
    const res = await POST(makeCtx({ action: 'token_mint', params: VALID.mint }));
    expect(res.status).toBe(401);
  });
});
