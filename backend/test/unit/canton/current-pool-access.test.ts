import { describe, expect, it } from 'vitest';
import { currentPoolAccess } from '../../../src/canton/pools.js';
import { DEX_PACKAGE_ID } from '../../../src/canton/packages.js';
import { createdEvent } from './fixtures.js';

const grant = createdEvent('grant', `${DEX_PACKAGE_ID}:PoolAccess:PoolAccess`, {
  trader: 'trader',
  venueOperator: 'operator',
  poolCid: 'pool',
  attestationCid: 'kyc',
});
const kyc = createdEvent('kyc', `${DEX_PACKAGE_ID}:KycAttestation:KycAttestation`, {
  trader: 'trader',
  venueOperator: 'operator',
  pools: ['pool'],
});

describe('current pool access', () => {
  it('requires both active contracts and the pool current operator', () => {
    expect(currentPoolAccess([grant], [kyc], 'trader', 'operator', 'pool')).toBe(grant);
    expect(currentPoolAccess([], [kyc], 'trader', 'operator', 'pool')).toBeUndefined();
    expect(currentPoolAccess([grant], [], 'trader', 'operator', 'pool')).toBeUndefined();
    expect(currentPoolAccess([grant], [kyc], 'trader', 'successor', 'pool')).toBeUndefined();
    expect(currentPoolAccess([grant], [kyc], 'other-trader', 'operator', 'pool')).toBeUndefined();
  });

  it.each([
    { trader: 'other', venueOperator: 'operator', pools: ['pool'] },
    { trader: 'trader', venueOperator: 'other', pools: ['pool'] },
    { trader: 'trader', venueOperator: 'operator', pools: ['other'] },
  ])('rejects mismatched KYC %j', (payload) => {
    expect(
      currentPoolAccess([grant], [{ ...kyc, createArgument: payload }], 'trader', 'operator', 'pool'),
    ).toBeUndefined();
  });

  it('rejects another package and an unlinked active attestation', () => {
    expect(
      currentPoolAccess([{ ...grant, templateId: 'old:PoolAccess:PoolAccess' }], [kyc], 'trader', 'operator', 'pool'),
    ).toBeUndefined();
    expect(
      currentPoolAccess([grant], [{ ...kyc, contractId: 'other-kyc' }], 'trader', 'operator', 'pool'),
    ).toBeUndefined();
    expect(
      currentPoolAccess(
        [grant],
        [{ ...kyc, templateId: 'old:KycAttestation:KycAttestation' }],
        'trader',
        'operator',
        'pool',
      ),
    ).toBeUndefined();
  });
});
