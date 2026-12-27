import { createHash } from 'node:crypto';
import { createAccountSnapshots, mapAccounts } from './account-snapshots';
import type { AccountContext, WalletAccount } from './accounts';
import { trimTrailingZeros } from './decimal';
import { walletEpoch } from './wallet-selection';
import {
  getStakingStatus, listDecommissionablePools, listDelegations, listPools,
  type DelegationInfo, type PoolInfo, type StakingStatus,
} from './wallet-rpc';

export function formatML(atoms: string) {
  const digits = BigInt(atoms).toString().padStart(12, '0');
  return trimTrailingZeros(`${digits.slice(0, -11).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${digits.slice(-11)}`);
}

// Core 1.5.2: mainnet_schedule_table final supply divided by consensus K.
const MAINNET_CAP = 599_990_800n * 100_000_000_000n / 1000n;
export function saturation(atoms: string, network: string) {
  if (network !== 'mainnet') return null;
  const stake = BigInt(atoms);
  const tenths = stake * 1000n / MAINNET_CAP;
  const percent = trimTrailingZeros(`${tenths / 10n}.${tenths % 10n}`);
  const excess = stake > MAINNET_CAP;
  const difference = (excess ? stake - MAINNET_CAP : MAINNET_CAP - stake).toString();
  return { percent, excess, difference };
}

type Sections = { operated: PoolInfo[]; owned: PoolInfo[]; delegations: DelegationInfo[] };
const cache = createAccountSnapshots<Sections>({ freshMs: 30_000, staleMs: 0, maxEntries: 384 });
type PoolRow = { pool: PoolInfo; operator: WalletAccount | null; owner: WalletAccount | null };
type Control = { account: WalletAccount; eligible: boolean | null; status: StakingStatus | null };
function validAmount(amount: { atoms: string } | undefined) {
  return typeof amount?.atoms === 'string' && /^\d+$/.test(amount.atoms);
}
function validPools(pools: PoolInfo[]) {
  if (!Array.isArray(pools) || pools.some(p => !p?.pool_id || !validAmount(p.pledge) || !validAmount(p.balance) || BigInt(p.pledge.atoms) > BigInt(p.balance.atoms))) {
    throw new Error('Invalid pool data');
  }
  return pools;
}

/** Separate the right to produce blocks from the right to return the stake. */
export async function readStaking(context: AccountContext, { deferStatus = false } = {}) {
  const epoch = walletEpoch();
  const { results } = await mapAccounts(context, 4, async ({ index: account }) => {
    const key = { context, epoch, account };
    const [status, operated, owned, delegations] = await Promise.all([
      deferStatus ? null : getStakingStatus(account).catch(() => null),
      cache.read({ ...key, section: 'operated' }, () => listPools(account).then(validPools)).catch(() => null),
      cache.read({ ...key, section: 'owned' }, () => listDecommissionablePools(account).then(validPools)).catch(() => null),
      cache.read({ ...key, section: 'delegations' }, async () => {
        const list = await listDelegations(account);
        if (!Array.isArray(list) || list.some(d => !d?.delegation_id || !d.pool_id || !validAmount(d.balance))) throw new Error('Invalid delegation data');
        return list;
      }).catch(() => null),
    ]);
    return { status, operated, owned, delegations };
  });
  const pools = new Map<string, PoolRow>();
  const delegations = new Map<string, { account: WalletAccount; delegation: DelegationInfo }>();
  const rows: Control[] = [];
  let missingPools = false, missingOwners = false, missingDelegations = false;
  const invalidated = epoch !== walletEpoch();
  for (const row of results) {
    const account = row.account;
    const data = 'value' in row && !invalidated ? row.value : null;
    const status = data?.status === 'Staking' || data?.status === 'NotStaking' ? data.status : null;
    rows.push({ account, status, eligible: data?.operated ? data.operated.length > 0 : null });
    missingPools ||= !data?.operated;
    missingOwners ||= !data?.owned;
    missingDelegations ||= !data?.delegations;
    for (const pool of data?.operated ?? []) {
      const owner = pools.get(pool.pool_id)?.owner ?? null;
      pools.set(pool.pool_id, { pool, operator: account, owner });
    }
    for (const pool of data?.owned ?? []) {
      const current = pools.get(pool.pool_id);
      pools.set(pool.pool_id, { pool: current?.pool ?? pool, operator: current?.operator ?? null, owner: account });
    }
    for (const delegation of data?.delegations ?? []) delegations.set(delegation.delegation_id, { account, delegation });
  }
  const operated = [...pools.values()].filter(p => p.operator);
  const managed = missingPools ? null : operated.reduce((s, p) => s + BigInt(p.pool.balance.atoms), 0n).toString();
  const staker = missingOwners ? null : [...pools.values()].reduce((s, p) => s + (p.owner ? BigInt(p.pool.pledge.atoms) : 0n), 0n).toString();
  const delegated = missingDelegations ? null : [...delegations.values()].reduce((s, d) => s + BigInt(d.delegation.balance.atoms), 0n).toString();
  const poolRows = [...pools.values()].sort((a, b) => a.pool.pool_id.localeCompare(b.pool.pool_id));
  const positions = [...delegations.values()].sort((a, b) => a.delegation.delegation_id.localeCompare(b.delegation.delegation_id));
  const revision = createHash('sha256').update(JSON.stringify([context, poolRows, positions, missingPools, missingOwners, missingDelegations])).digest('hex');
  return { rows, managed, staker, delegated, missingPools, missingOwners, missingDelegations,
    pools: poolRows, delegations: positions, revision };
}
