import { Banner, LoadingButton, type LoadingButtonProps } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useLive } from '../../app/useAsync';
import { useWalletConnection } from '../../app/walletConnection';
import './wallet-action.css';

/** Keeps wallet prompts behind the action the reader clicks. */
export function WalletAction({
  children,
  className,
  variant,
  size,
  'aria-label': ariaLabel,
  disabled = false,
}: {
  children: ReactNode;
  className?: string;
  variant?: LoadingButtonProps['variant'];
  size?: LoadingButtonProps['size'];
  'aria-label'?: string;
  disabled?: boolean;
}) {
  const { ready, connecting, connect } = useWalletConnection();
  const [error, setError] = useState<Error>();
  const errorId = useId();
  const live = useLive();
  const currentConnect = useRef(connect);
  currentConnect.current = connect;

  useEffect(() => {
    setError(undefined);
  }, [ready, connect]);

  if (ready) return children;

  return (
    <div className="wallet-action">
      <LoadingButton
        type="button"
        className={className}
        variant={variant}
        size={size}
        aria-label={ariaLabel}
        loading={connecting}
        disabled={disabled || connecting}
        aria-busy={connecting}
        aria-describedby={error ? errorId : undefined}
        onClick={async () => {
          setError(undefined);
          try {
            await connect();
          } catch (failure) {
            if (live() && currentConnect.current === connect) {
              setError(failure instanceof Error ? failure : new Error('Could not connect the wallet.'));
            }
          }
        }}
      >
        Connect wallet
      </LoadingButton>
      {error ? (
        <div id={errorId} className="wallet-action-error">
          <Banner variant="error" size="compact" dismissible={false}>
            {error.message}
          </Banner>
        </div>
      ) : null}
    </div>
  );
}
