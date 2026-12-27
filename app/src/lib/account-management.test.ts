import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountContext } from './accounts';
import { accountNotice, postAccountManagement } from './account-management';
import { requireStepUp } from './step-up';
import { rpcCall, walletInfo, WalletRpcError } from './wallet-rpc';
import { withWalletLifecycle, WalletBusy } from './wallet-selection';

vi.mock('./prefs-db', () => ({ getPref: (key: string) => key === 'wallet.selection'
  ? { file: 'mintlayer.wallet', id: 'wallet-a' } : null }));
vi.mock('./step-up', async importOriginal => ({
  ...await importOriginal<typeof import('./step-up')>(), requireStepUp: vi.fn(),
}));
vi.mock('./wallet-rpc', async importOriginal => ({
  ...await importOriginal<typeof import('./wallet-rpc')>(), walletInfo: vi.fn(), rpcCall: vi.fn(),
}));

const info = { wallet_id: 'wallet-a', account_names: [null, 'Ops', null] };
const directory = accountContext(info, 'testnet', new URLSearchParams());
const base = 'https://localhost/management/accounts';
const rename = { action: 'rename', account: '2', name: 'Ops' };
const create = { action: 'create', account_count: '3', name: '' };
function post(fields: Record<string, string>, query = '?account=0', duplicate?: string) {
  const body = new URLSearchParams({ wallet_id: 'wallet-a', network: 'testnet', totp_code: '123456', ...fields });
  if (duplicate) body.append(duplicate, '0');
  return postAccountManagement(new Request(base + query, { method: 'POST', body }), '127.0.0.1');
}

function follow(response: Response) {
  expect(response.status).toBe(303);
  const url = new URL(response.headers.get('location')!, base);
  expect(url.pathname).toBe('/management/accounts');
  const cookie = response.headers.get('set-cookie')!.split(';')[0];
  expect(url.href + cookie).not.toMatch(/totp|Ops|secret-error/);
  expect(url.href).not.toContain('wallet-a');
  return new Request(url, { headers: { cookie } });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('NETWORK', 'testnet');
  vi.mocked(walletInfo).mockResolvedValue(info);
  vi.mocked(requireStepUp).mockReturnValue({ ok: true });
});

afterEach(() => { vi.unstubAllEnvs(); });

describe('postAccountManagement', () => {
  it('renames an explicit unnamed slot under the wallet lease, independently of the return scope', async () => {
    vi.mocked(rpcCall).mockImplementation(async () => {
      await expect(withWalletLifecycle(async () => {})).rejects.toBeInstanceOf(WalletBusy);
      return { account: 2, name: 'Ops' };
    });
    const get = follow(await post(rename));
    expect(walletInfo).toHaveBeenCalledTimes(1);
    expect(requireStepUp).toHaveBeenCalledWith('123456', expect.any(Request), '127.0.0.1');
    expect(requireStepUp).toHaveBeenCalledBefore(vi.mocked(rpcCall));
    expect(rpcCall).toHaveBeenCalledExactlyOnceWith('account_rename', { account: 2, name: 'Ops' });
    expect(new URL(get.url).searchParams.get('account')).toBe('0');
    expect(accountNotice(get, directory)).toMatchObject({ success: true, message: expect.stringMatching(/account 2/i) });
  });

  it('clears a name with null, including on account zero', async () => {
    vi.mocked(rpcCall).mockResolvedValue({ account: 0, name: null });
    const get = follow(await post({ ...rename, account: '0', name: '  ' }, '?account=all'));
    expect(rpcCall).toHaveBeenCalledExactlyOnceWith('account_rename', { account: 0, name: null });
    expect(new URL(get.url).searchParams.get('account')).toBe('all');
  });

  it('creates by name alone and stays on 0 when the original wallet had just one account', async () => {
    vi.mocked(walletInfo).mockResolvedValue({ ...info, account_names: [null] });
    vi.mocked(rpcCall).mockResolvedValue({ account: 1, name: null });
    const get = follow(await post({ ...create, account_count: '1' }, ''));
    expect(new URL(get.url).searchParams.get('account')).toBe('0');
    expect(rpcCall).toHaveBeenCalledExactlyOnceWith('account_create', { name: null });
    expect(accountNotice(get, directory)?.message).toMatch(/account 1/i);
    expect(accountNotice(get, { ...directory, walletId: 'other' })?.message).not.toMatch(/created/i);
    expect(accountNotice(get, { ...directory, network: 'mainnet' })?.message).not.toMatch(/created/i);
  });

  it('does not show another tab’s success or render arbitrary notice text', async () => {
    vi.mocked(rpcCall).mockResolvedValue({ account: 2, name: 'Ops' });
    const get = follow(await post(rename));
    const other = follow(await post(rename));
    const forged = { id: new URL(get.url).searchParams.get('result'), walletId: 'wallet-a', network: 'testnet', index: 2, message: 'fake', success: true };
    for (const cookie of [other.headers.get('cookie')!, `account_result=${encodeURIComponent(JSON.stringify(forged))}`, 'account_result=bad']) {
      const notice = accountNotice(new Request(get.url, { headers: { cookie } }), directory);
      expect(notice).toMatchObject({ success: false, message: expect.stringMatching(/unknown/i) });
    }
    expect(accountNotice(new Request(base), directory)).toBeNull();
  });

  it.each(['all', '', '3', '01', '1.0', '-1', '2e0'])('refuses a non-directory target %s before authorization', async account => {
    expect((await post({ ...rename, account })).status).toBe(409);
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(rpcCall).not.toHaveBeenCalled();
  });

  it('rejects stale, missing and ambiguous form bindings without burning a code', async () => {
    const invalid: Record<string, string>[] = [
      { ...rename, wallet_id: 'other' }, { ...create, network: 'mainnet' }, { ...create, account_count: '2' },
      { ...create, account_count: '03' }, { ...create, account: '0' }, { action: 'rename', name: '' },
      { action: 'rename', account: '0' }, { ...rename, action: 'delete' }, { ...rename, name: 'x'.repeat(65) },
      { ...rename, name: 'Ops\u202E' }, { ...create, name: 'x'.repeat(8193) },
    ];
    for (const fields of invalid) expect((await post(fields)).status).toBeGreaterThanOrEqual(400);
    for (const field of ['wallet_id', 'network', 'action', 'account', 'name', 'totp_code']) {
      expect((await post(rename, '', field)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await post(create, '', 'account_count')).status).toBeGreaterThanOrEqual(400);
    expect((await post(create, '?account=0&account=1')).status).toBe(409);
    vi.mocked(walletInfo).mockResolvedValueOnce({ ...info, wallet_id: 'other' }).mockResolvedValueOnce({ ...info, account_names: [] });
    expect((await post(create)).status).toBe(409);
    expect((await post(rename)).status).toBe(409);
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(rpcCall).not.toHaveBeenCalled();
  });

  it.each([create, rename])('stops $action when step-up fails', async fields => {
    vi.mocked(requireStepUp).mockReturnValue({ ok: false, status: 401, error: 'Invalid authenticator code.' });
    expect(accountNotice(follow(await post(fields)), directory)?.message).toMatch(/authenticator/i);
    expect(rpcCall).not.toHaveBeenCalled();
  });

  it('explains the confirmed-history requirement on Core rejection', async () => {
    vi.mocked(rpcCall).mockRejectedValue(new WalletRpcError('Cannot create a new account when last account is still empty', -1));
    expect(accountNotice(follow(await post(create)), directory)?.message).toMatch(/confirmed/i);
  });

  it('redacts a definite Core rejection and requires a fresh code', async () => {
    vi.mocked(rpcCall).mockRejectedValue(new WalletRpcError('locked secret-error', -1));
    const notice = accountNotice(follow(await post(create)), directory);
    expect(notice).toMatchObject({ success: false, message: expect.stringMatching(/fresh code/i) });
  });

  it.each([new WalletRpcError('secret-error', -32000), new WalletRpcError('secret-error', 502),
    new Error('secret-error'), undefined, { account: 2, name: 'Ops' }, { account: 3, name: null }])(
    'preserves uncertain writes without retrying or exposing daemon details (%#)', async reply => {
      if (reply instanceof Error) vi.mocked(rpcCall).mockRejectedValue(reply);
      else vi.mocked(rpcCall).mockResolvedValue(reply);
      const get = follow(await post({ ...create, name: ' Ops ' }));
      for (let reload = 0; reload < 2; reload++) {
        expect(accountNotice(get, directory)?.message).toMatch(/unknown.*check/i);
      }
      expect(rpcCall).toHaveBeenCalledExactlyOnceWith('account_create', { name: 'Ops' });
    });
});
