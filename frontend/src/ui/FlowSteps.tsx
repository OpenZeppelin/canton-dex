import { Check } from 'lucide-react';
import './flow-steps.css';

export function FlowSteps({ label, steps, stage }: { label: string; steps: readonly string[]; stage: number }) {
  return (
    <ol className="dx-flow-steps" aria-label={label}>
      {steps.map((step, index) => (
        <li key={step} aria-current={index === stage ? 'step' : undefined} data-complete={index < stage || undefined}>
          <span className="dx-flow-step-number" aria-hidden="true">
            {index < stage ? <Check size={14} /> : index + 1}
          </span>
          <span>{step}</span>
          {index < stage ? <span className="sr-only"> complete</span> : null}
        </li>
      ))}
    </ol>
  );
}
