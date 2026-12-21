import { unavailableLabel } from './helpers';
import { SummaryFigure } from './SummaryFigure';

/** The pool's spot price in quote tokens per base token, or `Unavailable` while the pool state is unknown. */
export function PoolSpotPrice({
  spotPrice,
  baseSymbol,
  quoteSymbol,
}: {
  spotPrice: string | null;
  baseSymbol: string;
  quoteSymbol: string;
}) {
  return (
    <dl className="trader-pool-price">
      <dt>Spot price</dt>
      <dd>
        {spotPrice === null ? (
          unavailableLabel
        ) : (
          <SummaryFigure amount={spotPrice} unit={`${quoteSymbol} per ${baseSymbol}`} />
        )}
      </dd>
    </dl>
  );
}
