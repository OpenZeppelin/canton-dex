const STAGES = ['Amount', 'Review', 'Wallet', 'Track'];

/** Stage four follows submission; settlement is reported by the venue separately. */
export function SwapProgress({ stage }: { stage: number }) {
  return (
    <ol className="dx-swap-progress" aria-label="Swap progress">
      {STAGES.map((label, index) => (
        <li
          key={label}
          className={index === stage ? 'current' : index < stage ? 'complete' : ''}
          aria-current={index === stage ? 'step' : undefined}
        >
          <span aria-hidden="true">{index < stage ? '✓' : index + 1}</span>
          {label}
          {index < stage ? <span className="sr-only"> complete</span> : null}
        </li>
      ))}
    </ol>
  );
}
