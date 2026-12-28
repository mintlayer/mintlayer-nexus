import { formatML } from '@/lib/decimal';

export default function StakingAmount({ atoms }: { atoms: string | null }) {
  if (atoms === null) return <>Unavailable</>;
  const exact = `${formatML(atoms)} ML`;
  return <span className="tabular-nums [overflow-wrap:anywhere]" title={exact}>
    <span data-compact="">{formatML(atoms, true)} ML</span>
    <span data-exact="">{exact}</span>
  </span>;
}
