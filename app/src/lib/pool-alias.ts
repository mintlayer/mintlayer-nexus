import type { AccountContext } from './accounts';
import { deletePref, getStringPref, setPref } from './prefs-db';

function key(context: AccountContext, pool: string) {
  return `pool.alias:${JSON.stringify([context.network, context.walletId, pool])}`;
}
export function poolAlias(context: AccountContext, pool: string) {
  return getStringPref(key(context, pool));
}
export function savePoolAlias(context: AccountContext, pool: string, value: string) {
  if (value.length > 64 || /[\p{Cc}\p{Bidi_Control}]/u.test(value)) throw new Error('Invalid pool name');
  const name = value.trim();
  if (name) setPref(key(context, pool), name);
  else deletePref(key(context, pool));
}
