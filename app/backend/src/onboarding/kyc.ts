import type { OnboardingApplication } from './model.js';

/** For demonstration only. Returns PASS for every application without verifying identity or documents. */
export const checkKyc: (application: OnboardingApplication) => 'PASS' = () => 'PASS';
