import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { accountContext } from '@/lib/accounts';
import { invalidateWalletSnapshots } from '@/lib/wallet-selection';
import { getBalance, getTokensInfo, type TokenInfo } from '@/lib/wallet-rpc';
import { loadHoldings, readHoldingMetadata } from './loadHoldings';
import AccountHoldings from './AccountHoldings';

vi.mock('@/lib/prefs-db', () => ({}));
vi.mock('@/lib/wallet-rpc', () => ({ getBalance: vi.fn(), getTokensInfo: vi.fn() }));

const context = accountContext({ wallet_id: 'A', account_names: ['Desk', 'Desk'] }, 'regtest', new URLSearchParams());
const amount = (atoms: string, decimal = atoms) => ({ atoms, decimal });
const token = (token_id: string, text: string) => ({
  type: 'FungibleToken', content: { token_id, token_ticker: { text, hex: '' } },
} as TokenInfo);

beforeEach(() => {
  vi.resetAllMocks();
  invalidateWalletSnapshots();
  vi.mocked(getBalance).mockResolvedValueOnce({
    coins: amount('900719925474099300000000001', '9007199254740993.00000000001'),
    tokens: { silver: amount('1000000000000000001', '1.000000000000000001'), empty: amount('0') },
  }).mockResolvedValueOnce({
    coins: amount('2', '0.00000000002'), tokens: { silver: amount('2', '0.000000000000000002'), art: amount('1') },
  });
});

it.each(['trading', 'token-management'])('renders shared holdings for All on %s', page => {
  const source = readFileSync(new URL(`../pages/${page}.astro`, import.meta.url), 'utf8');
  expect(source).toContain('loadHoldings(context)');
  expect(source).toContain('<AccountHoldings ');
  expect(source).not.toContain('Choose an account to view');
});

async function renderHoldings() {
  return renderToStaticMarkup(<AccountHoldings holdings={await loadHoldings(context)} />);
}

it('shows exact unlocked totals and account shares, with NFT identity independent of result order', async () => {
  vi.mocked(getTokensInfo).mockResolvedValue([
    { type: 'NonFungibleToken', content: { token_id: 'art', metadata: { name: { text: 'Watercolor', hex: '' } } } } as TokenInfo,
    token('silver', 'SLV'),
  ]);
  const html = await renderHoldings();
  expect(vi.mocked(getBalance).mock.calls).toEqual([[0, 'Unlocked'], [1, 'Unlocked']]);
  expect(getTokensInfo).toHaveBeenCalledWith(['silver', 'art']);
  expect(html).toContain('9007199254740993.00000000003');
  expect(html).toContain('1.000000000000000003');
  expect(html).toContain('1.000000000000000001');
  expect(html).toContain('0.000000000000000002');
  const items = html.split('</li>');
  expect(items.find(item => item.includes('SLV'))).toContain('silver');
  const nft = items.find(item => item.includes('Watercolor'));
  expect(nft).toContain('NFT');
  expect(nft).toContain('Desk (#1)');
  expect(nft).not.toContain('Desk (#0)');
  expect(html).not.toMatch(/<button|<form|empty/);
});

it('keeps IDs and balances without attributing duplicate, unrequested, or unavailable metadata', async () => {
  vi.mocked(getTokensInfo).mockResolvedValue([token('silver', 'BAD'), token('silver', 'WORSE'), token('other', 'FAKE')]);
  const html = await renderHoldings();
  expect(html).toContain('silver');
  expect(html).toContain('art');
  expect(html).not.toMatch(/BAD|WORSE|FAKE/);
  expect(html).toContain('1.000000000000000003');
});

it('binds core hexified IDs before checking duplicates and isolates failed batches', async () => {
  const id = 'mmltk1sektqhle6j5hvd5zslzfude5pw4fnan3pe7v9fydmvssxnl4xuus9kj3dx';
  const hexId = 'HexifiedTokenId{0x866cb05ff9d4a976368287c49e37340baa99f6710e7cc2a48ddb21034ff53739}';
  vi.mocked(getTokensInfo).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([token(hexId, 'SLV')])
    .mockResolvedValueOnce([token(hexId, 'SLV'), token(id, 'BAD')]);
  const ids = Array.from({ length: 50 }, (_, index) => String(index));
  const metadata = await readHoldingMetadata([...ids, id]);
  expect(metadata.get(id)).toEqual(token(id, 'SLV'));
  expect((await readHoldingMetadata([id])).size).toBe(0);
});

it('keeps holdings visible on metadata outage', async () => {
  vi.mocked(getTokensInfo).mockRejectedValue(new Error('private'));
  const html = await renderHoldings();
  expect(html).toContain('silver');
  expect(html).toContain('1.000000000000000003');
  expect(html).not.toContain('private');
});

it('withholds totals and empty states when even one account fails', async () => {
  vi.mocked(getBalance).mockReset().mockResolvedValueOnce({ coins: amount('123'), tokens: { silver: amount('456') } })
    .mockRejectedValueOnce(new Error('private'));
  const html = await renderHoldings();
  expect(html).toMatch(/unavailable/i);
  expect(html).not.toMatch(/123|456|private|No tokens/);
  expect(getTokensInfo).not.toHaveBeenCalled();
});
