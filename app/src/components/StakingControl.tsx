"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccountContext, WalletAccount } from '@/lib/accounts';
import { accountTitle } from './StakingAccount';
import { rpc } from '@/lib/client-rpc';
import type { StakingStatus } from '@/lib/wallet-rpc';
import { ActionModal } from './ui/ActionModal';

interface Row {
  account: WalletAccount;
  status: StakingStatus | null;
  eligible: boolean | null;
}

interface Props {
  context: AccountContext;
  rows: Row[];
}

type Change = 'staking_start' | 'staking_stop';
type Control = Row & { pending?: 'read' | 'write'; error?: string };

function parseStatus(value: unknown): StakingStatus | null {
  return value === 'Staking' || value === 'NotStaking' ? value : null;
}

const button = 'min-h-11 rounded-lg px-3 text-sm font-medium disabled:opacity-50';
const neutral = `${button} border border-gray-700 text-gray-200 hover:bg-gray-800`;
const start = `${button} bg-mint-700 text-white hover:bg-mint-600`;

export default function StakingControl({ context, rows }: Props) {
  const selected = rows.filter(({ account }) => context.accounts[account.index]?.index === account.index
    && (context.scope === 'all' || account.index === context.scope));
  return <Controls key={JSON.stringify([context.walletId, context.network, context.scope])}
    all={context.scope === 'all'} rows={selected} />;
}

function Controls({ all, rows }: { all: boolean; rows: Row[] }) {
  const [controls, setControls] = useState<Control[]>(() => rows.map(row => ({ ...row, status: parseStatus(row.status) })));
  const [manager, setManager] = useState<'initial' | 'open' | 'closed'>('initial');
  const pending = useRef(new Set<number>());

  const check = useCallback(async (account: number, change?: Change) => {
    if (pending.current.has(account)) return;
    pending.current.add(account);
    function update(patch: Partial<Control>) {
      setControls(current => current.map(row => row.account.index === account ? { ...row, ...patch } : row));
    }
    update({ pending: change ? 'write' : 'read', error: undefined });
    let error: string | undefined;
    if (change) {
      try {
        await rpc(change, { account });
      } catch (err) {
        error = (err as Error).message;
      }
    }

    // A lost reply can follow a successful mutation. Only read back, never replay it.
    let status: StakingStatus | null = null;
    try {
      status = parseStatus(await rpc('staking_status', { account }));
    } catch (err) {
      error ??= (err as Error).message;
    }
    if (change && status === null) {
      error = `Outcome unknown. Retry status before trying again. ${error ?? ''}`;
    } else if (change && status !== (change === 'staking_start' ? 'Staking' : 'NotStaking')) {
      error = `Change not confirmed. ${error ?? ''}`;
    }
    update({ status, pending: undefined, error });
    pending.current.delete(account);
  }, []);

  const refresh = useCallback(() => {
    if (!document.hidden) rows.forEach(({ account }) => void check(account.index));
  }, [rows, check]);

  useEffect(() => {
    if (all && manager !== 'open') return;
    if (!all && rows.some(row => row.status === null)) refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [all, manager, refresh, rows]);

  const visible = controls.filter(row => !all || row.eligible !== false || row.status !== 'NotStaking' || row.error);
  const actions = visible.map(row => <AccountControl key={`${row.account.index}:${row.status}`} row={row} all={all}
    onAction={change => void check(row.account.index, change)} />);
  if (!all) return actions;
  return <>
    <button type="button" className={neutral} onClick={() => {
      refresh();
      setManager('open');
    }}>Manage staking</button>
    {manager === 'open' && <ActionModal title="Manage staking" busy={controls.some(row => row.pending === 'write')} onClose={() => setManager('closed')}>
      {actions.length ? actions : <p>No eligible or active accounts.</p>}
    </ActionModal>}
  </>;
}

function AccountControl({ row, all, onAction }: { row: Control; all: boolean; onAction: (change?: Change) => void }) {
  const [confirming, setConfirming] = useState(false);
  const { account, status, eligible, pending, error } = row;
  const label = accountTitle(account);
  const active = status === 'Staking';
  const disabled = { disabled: !!pending, 'aria-busy': !!pending };
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center justify-between gap-2 text-sm text-gray-300">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        {all && <p className="font-medium text-gray-100">{label}</p>}
        <span role="status">{pending ? 'Checking status…' : status === null ? 'Status unavailable' : active ? 'Staking' : 'Not staking'}</span>
      </div>
      {status === null ? (
        <button type="button" className={neutral} {...disabled} onClick={() => onAction()}>{pending ? 'Checking' : 'Retry status'}</button>
      ) : active && confirming ? (
        <div className="flex flex-wrap items-center gap-2 [overflow-wrap:anywhere]">
          <span>Stop staking for {label}?</span>
          <button type="button" className={neutral} {...disabled} onClick={() => setConfirming(false)}>{all ? 'Keep staking' : 'Cancel'}</button>
          <button type="button" className={neutral} {...disabled} onClick={() => {
            setConfirming(false);
            onAction('staking_stop');
          }}>Confirm stop</button>
        </div>
      ) : active ? (
        <button type="button" className={neutral} {...disabled} onClick={() => setConfirming(true)}>Stop staking</button>
      ) : eligible ? (
        <button type="button" className={start} {...disabled} onClick={() => onAction('staking_start')}>Start staking</button>
      ) : <span>{eligible === null ? 'Pool eligibility unavailable. Refresh the page.' : 'No eligible pools.'}</span>}
      {error && <p role="alert" className="w-full text-amber-300 [overflow-wrap:anywhere]">{error}</p>}
    </div>
  );
}
