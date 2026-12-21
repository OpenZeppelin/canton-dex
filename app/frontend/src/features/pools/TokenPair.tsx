import type { CSSProperties } from 'react';

/** The hue of a token's monogram, the same for every screen that shows the token. */
export function getTokenHue(symbol: string) {
  let hash = 2166136261;
  for (let index = 0; index < symbol.length; index += 1) {
    hash ^= symbol.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 360;
}

/** One token's monogram, colored from its symbol, as `TokenPair` shows it. */
export function TokenLogo({ symbol }: { symbol: string }) {
  return (
    <span
      aria-hidden="true"
      className="pool-token-logo inline-grid size-[1.875rem] place-items-center rounded-full text-[0.625rem] font-bold text-white"
      style={{ '--token-hue': getTokenHue(symbol) } as CSSProperties}
    >
      {(symbol.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?').toUpperCase()}
    </span>
  );
}

export function TokenPair({ baseSymbol, quoteSymbol }: { baseSymbol: string; quoteSymbol: string }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex flex-none items-center [&>*+*]:-ml-2 [&>*+*]:ring-2 [&>*+*]:ring-card"
    >
      <TokenLogo symbol={baseSymbol} />
      <TokenLogo symbol={quoteSymbol} />
    </span>
  );
}
