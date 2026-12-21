import { Badge } from '@openzeppelin/ui-components';
import type { NamedBalance } from './namedBalances';

/**
 * The name of a balance, as the Faucet and the Account show it. The LP token of one known pool shows the pool's pair
 * and an LP badge, which screen readers read as `LP token`. Another token whose instrument ID reads as the pair and `LP`
 * shows that ID with no badge, so the two stay apart.
 */
export function BalanceName({ balance: { name, isNamedByPool } }: { balance: NamedBalance }) {
  if (!isNamedByPool) return name;
  return (
    <>
      {name} <Badge variant="outline" label="LP" /> <span className="sr-only">token</span>
    </>
  );
}
