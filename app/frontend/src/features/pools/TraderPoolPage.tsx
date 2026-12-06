import type { PoolSummary } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader, Input, Label } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef } from 'react';

export function TraderPoolPage({
  pool,
  accessLabel,
  onBack,
}: {
  pool: PoolSummary;
  accessLabel: string;
  onBack: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const depositHeadingId = useId();
  const baseAmountId = useId();
  const quoteAmountId = useId();
  const depositStatusId = useId();

  useEffect(() => {
    heading.current?.focus();
  }, []);

  return (
    <section className="flex flex-col gap-6">
      <header className="flex flex-wrap items-center gap-4">
        <Button type="button" variant="ghost" onClick={onBack}>
          <span aria-hidden="true">←</span> All pools
        </Button>
        <h1 ref={heading} tabIndex={-1}>
          {pool.name}
        </h1>
      </header>
      <div className="pool-page-layout">
        <Card>
          <CardHeader>
            <h2 id={depositHeadingId}>Provide liquidity</h2>
          </CardHeader>
          <CardContent>
            <form
              className="grid gap-4"
              aria-labelledby={depositHeadingId}
              onSubmit={(event) => {
                event.preventDefault();
              }}
            >
              <div className="grid gap-2">
                <Label htmlFor={baseAmountId}>Base amount ({pool.baseSymbol})</Label>
                <Input id={baseAmountId} inputMode="decimal" placeholder="0.00" />
              </div>
              <div className="grid gap-2">
                <Label htmlFor={quoteAmountId}>Quote amount ({pool.quoteSymbol})</Label>
                <Input id={quoteAmountId} inputMode="decimal" placeholder="0.00" />
              </div>
              <Button type="submit" disabled aria-describedby={depositStatusId}>
                Deposit
              </Button>
              <p id={depositStatusId} className="text-sm text-muted-foreground">
                Deposits are currently unavailable.
              </p>
            </form>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <h2>Pool access</h2>
          </CardHeader>
          <CardContent>{accessLabel}</CardContent>
        </Card>
      </div>
    </section>
  );
}
