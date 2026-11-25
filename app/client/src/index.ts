export { createDexClient, type DexClient } from './client.js';
export { DexClientError, type DexClientErrorKind, type ProblemDetails } from './errors.js';
export type { OnboardingApi } from './modules/onboarding/index.js';
export type { DexClientConfig, RequestOptions } from './types/common.js';
export type * from './types/onboarding.js';
export type * from './types/pool.js';
export type * from './types/profile.js';
