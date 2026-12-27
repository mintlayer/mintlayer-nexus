// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountContext } from '@/lib/accounts';
import AccountSelector from './AccountSelector';

const context = accountContext(
  { wallet_id: 'A&B', account_names: [' Savings ', null, 'Savings', '  '] },
  'mainnet', new URLSearchParams('account=2'),
);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function changeAccount(path: string, value: string) {
  const assign = vi.fn();
  const url = new URL(path, 'https://nexus.invalid');
  vi.stubGlobal('location', { pathname: url.pathname, search: url.search, hash: url.hash, assign });
  render(<AccountSelector context={context} />);
  fireEvent.change(screen.getByRole('combobox', { name: 'Account' }), { target: { value } });
  expect(assign).toHaveBeenCalledTimes(1);
  return assign.mock.calls[0][0];
}

describe('AccountSelector', () => {
  it.each([0, 1])('hides for %i accounts', count => {
    const { container } = render(<AccountSelector context={{ ...context, accounts: context.accounts.slice(0, count), scope: 0 }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('distinguishes duplicate names and keeps unnamed indices in both layouts', () => {
    const { rerender } = render(<AccountSelector context={context} />);
    expect(screen.getByRole('combobox', { name: 'Account' })).toHaveValue('2');
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
      'All accounts', 'Account 0 — Savings', 'Account 1', 'Account 2 — Savings', 'Account 3',
    ]);
    rerender(<AccountSelector mobile context={{ ...context, scope: 'all' }} />);
    expect(screen.getByRole('combobox', { name: 'Account' })).toHaveValue('all');
  });

  it.each([
    '/', '/staking', '/balances', '/management/accounts', '/management/addresses',
    '/management/wallet', '/management/settings', '/management/plugins',
    '/management/utxos', '/management/transactions', '/trading', '/token-management', '/bridge',
  ])('switches scope on %s without carrying cursors, results or fragments', route => {
    expect(changeAccount(`${route}?account=2&after=abc&success=1&switchFailed=testnet#result`, '0'))
      .toBe(`${route}?account=0`);
  });

  it('retains only the bound history wallet when switching to all accounts', () => {
    expect(changeAccount('/management/transactions?wallet=A%26B&after=abc#result', 'all'))
      .toBe('/management/transactions?wallet=A%26B&account=all');
  });

  it('drops staking cursor wallet bindings without writing storage or calling services', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const write = vi.spyOn(Storage.prototype, 'setItem');
    expect(changeAccount('/staking?wallet=A%26B&after=abc', '1')).toBe('/staking?account=1');
    expect(write).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['/bridge/history'])('returns to the dashboard from %s', route => {
    expect(changeAccount(`${route}?wallet=A%26B#result`, 'all')).toBe('/?account=all');
  });
});
