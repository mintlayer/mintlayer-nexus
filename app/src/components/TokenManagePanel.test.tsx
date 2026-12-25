// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import TokenManagePanel from './TokenManagePanel';

vi.mock('@/lib/client-rpc', () => ({ rpc: async (method: string) => method === 'node_get_tokens_info' ? [{
  type: 'FungibleToken', content: {
    token_ticker: { text: 'TEST' }, number_of_decimals: 2, metadata_uri: { text: '' },
    circulating_supply: { atoms: '123' }, total_supply: { type: 'Lockable' }, is_locked: false,
    frozen: { type: 'NotFrozen' }, authority: 'fixture',
  },
}] : [] }));
afterEach(cleanup);

it('shows one action at a time and discards the previous code when switching token operations', async () => {
  render(<TokenManagePanel tokenId="fixture" onClose={vi.fn()} onRefresh={vi.fn()} />);
  const mint = await screen.findByRole('button', { name: 'Mint new tokens' });
  expect(screen.queryByLabelText('Authenticator code')).toBeNull();
  fireEvent.click(mint);
  fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Unmint tokens' }));
  expect(screen.getByLabelText('Authenticator code')).toHaveValue('');
  expect(mint).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(screen.getByRole('button', { name: 'Token permissions and metadata' }));
  expect(screen.queryByLabelText('Authenticator code')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Change authority' }));
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(screen.getAllByLabelText('Authenticator code')).toHaveLength(1);
});
