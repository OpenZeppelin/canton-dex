import { formatSummaryAmount } from './helpers';

/**
 * An amount for a trader's summary with two decimal places and its unit, such as `4,000.00 cUSDC`, with the exact amount
 * on hover. An approximate amount starts with `≈`.
 */
export function SummaryFigure({
  amount,
  unit,
  approximate = false,
}: {
  amount: string;
  unit: string;
  approximate?: boolean;
}) {
  return (
    <>
      <span title={amount}>
        {approximate && '≈ '}
        {formatSummaryAmount(amount, { padWhole: true })}
      </span>{' '}
      <span className="trader-pool-unit">{unit}</span>
    </>
  );
}
