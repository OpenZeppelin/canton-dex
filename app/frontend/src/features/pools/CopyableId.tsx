import { Button } from '@openzeppelin/ui-components';
import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

const COPIED_NOTICE_MS = 2_000;

/** An ID shortened for display, with the full ID on hover and a button that copies the full ID. */
export function CopyableId({ value, shown, label }: { value: string; shown: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
    },
    [],
  );

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      return;
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setCopied(false);
    }, COPIED_NOTICE_MS);
  }

  return (
    <span className="pool-copyable-id">
      <code title={value}>{shown}</code>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="pool-copy-button"
        aria-label={copied ? `${label} copied` : `Copy ${label}`}
        onClick={() => void onCopy()}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </Button>
    </span>
  );
}
