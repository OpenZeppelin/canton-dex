export { createDexClient } from './client.js';
export type { DexClient } from './client.js';

export type { AdminApi, SettlementsApi } from './modules/admin/index.js';
export type { GovernanceApi } from './modules/governance/index.js';
export type { LpApi } from './modules/lp/index.js';
export type { OnboardingApi } from './modules/onboarding/index.js';
export type { PoolsApi } from './modules/pools/index.js';
export type { SwapsApi } from './modules/swaps/index.js';
export type { TokensApi } from './modules/tokens/index.js';

export { DexClientError } from './errors.js';
export type { DexClientErrorKind, ProblemDetails } from './errors.js';

export type { DexClientConfig, RequestOptions } from './types/common.js';
export type * from './types/activity.js';
export type * from './types/governance.js';
export type * from './types/liquidity.js';
export type * from './types/market.js';
export type * from './types/onboarding.js';
export type * from './types/pool.js';
export type * from './types/profile.js';
export type * from './types/settlement.js';
export type * from './types/swap.js';
export type * from './types/token.js';
