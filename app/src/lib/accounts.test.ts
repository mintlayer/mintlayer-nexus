import { describe, expect, it } from 'vitest';
import { accountContext, accountLabel, accountPath, accountTarget, selectedAccounts } from './accounts';

const info = { wallet_id: 'wallet-a', account_names: [null, 'Ops', null] };
const page = (query = '', names = info.account_names) => accountContext({ ...info, account_names: names }, 'mainnet', new URLSearchParams(query));

describe('Mintlayer account scope', () => {
  it('preserves positional unnamed accounts and uses all for multi-account navigation', () => {
    const context = page();
    expect(context.scope).toBe('all');
    expect(context.accounts.map(accountLabel)).toEqual(['Account 0', 'Ops', 'Account 2']);
    expect(selectedAccounts(context).map(a => a.index)).toEqual([0, 1, 2]);
    expect(selectedAccounts(page('account=2')).map(a => a.index)).toEqual([2]);
    expect(page('', [null]).scope).toBe(0);
    expect(page('account=all', [null]).scope).toBe(0);
    expect(page('', ['Same', 'Same']).accounts).toHaveLength(2);
  });

  it.each(['', '3', '001', '-1', '0.0', '1.5', '2e0', 'NaN', '1&account=2', 'all&account=all', '2147483648'])('never defaults invalid scope %s to account zero', raw => {
    expect(() => page(`account=${raw}`)).toThrow();
  });

  it('cannot infer an account from an unavailable directory or identity', () => {
    for (const account_names of [[], null, ['a', 1], new Array(2)]) {
      expect(() => accountContext({ wallet_id: 'wallet-a', account_names }, 'testnet', new URLSearchParams())).toThrow();
    }
    expect(() => accountContext({ ...info, wallet_id: '' }, 'mainnet', new URLSearchParams())).toThrow();
  });

  it('keeps query scope local to each page and removes stale account-bound cursors', () => {
    expect(accountPath('/staking?after=aa&wallet=abc#blocks', 1)).toBe('/staking?wallet=abc&account=1#blocks');
    expect(accountPath('/balances?account=1', 'all')).toBe('/balances?account=all');
    expect(accountPath('/staking', 0)).toBe('/staking?account=0');
    expect(() => accountPath('//other.invalid', 1)).toThrow();
    expect(() => accountPath('/\\other.invalid', 1)).toThrow();
  });

  it('requires the reviewed network, wallet and numeric target; all is never a transaction source', () => {
    const target = { network: 'mainnet', walletId: 'wallet-a', account: '2' };
    expect(accountTarget(page(), target)).toBe(2);
    expect(accountTarget(page('account=2'), target)).toBe(2);
    expect(accountTarget(page('account=1'), target)).toBeNull();
    for (const invalid of [{ network: 'testnet' }, { walletId: 'wallet-b' }, { walletId: '' }, { account: 'all' }, { account: '3' }, { account: '02' }, { account: null }]) {
      expect(accountTarget(page(), { ...target, ...invalid })).toBeNull();
    }
    expect(accountTarget(page('', [null]), { ...target, account: null })).toBeNull();
  });
});
