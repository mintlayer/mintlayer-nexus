import { trimTrailingZeros } from './decimal';
import { indexerBaseUrl } from './indexer';
import { nodeChainstateInfo, showAddresses, walletInfo } from './wallet-rpc';

interface IndexedOrderMatch {
  id: string;
  destination: string;
  frozen: boolean;
  askRemaining: string;
  giveRemaining: string;
}

type DiscoveryResult = { status: 'complete'; orders: IndexedOrderMatch[] }
  | { status: 'stale' | 'unavailable' };

const MAX_ATOMS = (1n << 128n) - 1n;
const BECH32_TEXT = /^[a-z0-9]{8,128}$/;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid indexer object');
  return value as Record<string, unknown>;
}

function remaining(value: unknown, currency: unknown, scale: unknown, coin: string): string {
  const { atoms } = object(value);
  const { type, token_id: tokenId } = object(currency);
  if (typeof atoms !== 'string' || !/^(0|[1-9]\d{0,38})$/.test(atoms) || BigInt(atoms) > MAX_ATOMS) {
    throw new Error('Invalid order amount');
  }
  if (type === 'Coin' && scale !== 11) throw new Error('Invalid coin precision');
  if (type !== 'Coin' && (type !== 'Token' || typeof tokenId !== 'string' || !BECH32_TEXT.test(tokenId))) {
    throw new Error('Invalid order currency');
  }
  const asset = type === 'Coin' ? coin : tokenId;
  if (scale === null) return `${atoms} atoms (${asset})`;
  if (typeof scale !== 'number' || !Number.isInteger(scale) || scale < 0 || scale > 255) {
    throw new Error('Invalid order precision');
  }
  const digits = atoms.padStart(scale + 1, '0');
  const amount = scale === 0 ? digits : trimTrailingZeros(`${digits.slice(0, -scale)}.${digits.slice(-scale)}`);
  return `${amount} ${asset}`;
}

function readOrder(value: unknown, destination: string, coin: string): IndexedOrderMatch {
  const row = object(value);
  if (typeof row.order_id !== 'string' || !BECH32_TEXT.test(row.order_id) || row.conclude_destination !== destination ||
      typeof row.frozen !== 'boolean' || row.concluded !== false) throw new Error('Invalid discovered order');
  // This is a display projection. In particular, do not read the numeric u64 nonce from JSON.
  return {
    id: row.order_id, destination, frozen: row.frozen,
    askRemaining: remaining(row.ask_balance, row.ask_currency, row.ask_decimals, coin),
    giveRemaining: remaining(row.give_balance, row.give_currency, row.give_decimals, coin),
  };
}

/** Search only wallet-enumerated destinations on the configured local indexer. Never return a partial walk. */
export async function discoverIndexedOrders(
  account: number, walletId: string, network: string, knownOrderIds: Iterable<string>,
): Promise<DiscoveryResult> {
  try {
    const addresses = new Set((await showAddresses(account, true)).map(entry => entry.address));
    const known = new Set(knownOrderIds);
    const matches: IndexedOrderMatch[] = [];
    const seen = new Set<string>();
    const coin = network === 'mainnet' ? 'ML' : network === 'testnet' ? 'TML' : 'native coin';
    const baseUrl = indexerBaseUrl();
    const signal = AbortSignal.timeout(12_000);
    let snapshot: { id: string; height: number } | undefined;
    for (const address of addresses) {
      if (!BECH32_TEXT.test(address)) return { status: 'unavailable' };
      const url = new URL(`${baseUrl}/api/v2/address/${encodeURIComponent(address)}/orders`);
      url.searchParams.set('items', '100');
      const cursors = new Set<string>();
      for (;;) {
        const res = await fetch(url.toString(), { signal, redirect: 'error', cache: 'no-store' });
        if (res.status !== 200) {
          await res.body?.cancel();
          return { status: res.status === 409 ? 'stale' : 'unavailable' };
        }
        const { block_id: id, block_height: height, orders, next_cursor: next, complete } = object(await res.json());
        if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || typeof height !== 'number' ||
            !Number.isSafeInteger(height) || height < 0 || !Array.isArray(orders) || orders.length > 100 ||
            !(complete === true && next === null || complete === false && typeof next === 'string' && next.length > 0 && orders.length > 0)) {
          return { status: 'unavailable' };
        }
        if (snapshot && (id !== snapshot.id || height !== snapshot.height)) return { status: 'stale' };
        snapshot ??= { id, height };
        for (const value of orders) {
          const order = readOrder(value, address, coin);
          if (seen.has(order.id)) return { status: 'unavailable' };
          seen.add(order.id);
          if (!known.has(order.id)) matches.push(order);
        }
        if (typeof next !== 'string') break;
        if (cursors.has(next)) return { status: 'unavailable' };
        cursors.add(next);
        url.searchParams.set('cursor', next);
      }
    }
    const [wallet, node] = await Promise.all([walletInfo(), snapshot ? nodeChainstateInfo() : null]);
    if (wallet.wallet_id !== walletId || !wallet.account_names || account >= wallet.account_names.length ||
        (snapshot && (!node || node.is_initial_block_download ||
          node.best_block_id !== snapshot.id || node.best_block_height !== snapshot.height))) {
      return { status: 'stale' };
    }
    return { status: 'complete', orders: matches };
  } catch {
    return { status: 'unavailable' };
  }
}
