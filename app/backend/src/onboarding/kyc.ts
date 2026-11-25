import type { OnboardingApplication } from './model.js';

/** The demo always returns PASS. Add document checks here when implementing KYC. */
export const checkKyc: (application: OnboardingApplication) => 'PASS' = () => 'PASS';
