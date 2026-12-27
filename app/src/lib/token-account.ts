/** The wallet lease middleware verifies the directory and header binding. Never infer a source from the operation. */
export function tokenAccount(locals: App.Locals): number | null {
  const account = locals && 'targetAccount' in locals ? locals.targetAccount : null;
  return typeof account === 'number' && Number.isInteger(account) && account >= 0 && account < 2 ** 31 ? account : null;
}
