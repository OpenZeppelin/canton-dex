/** The venue's templates as the package manifest returns them. */
export const venueTemplates = {
  allocation: {
    id: 'allocation-pkg:Splice.Api.Token.AllocationV2:Allocation',
    query: '#splice-api-token-allocation-v2:Splice.Api.Token.AllocationV2:Allocation',
  },
  dexId: 'dex',
  delegation: { id: 'dex:VenueDelegation:VenueDelegation', query: '#dex:VenueDelegation:VenueDelegation' },
  factory: { id: 'dex:PoolFactory:PoolFactory', query: '#dex:PoolFactory:PoolFactory' },
  proposal: { id: 'dex:PoolFactory:PoolProposal', query: '#dex:PoolFactory:PoolProposal' },
  pool: { id: 'dex:Pool:Pool', query: '#dex:Pool:Pool' },
  config: { id: 'dex:Pool:PoolConfig', query: '#dex:Pool:PoolConfig' },
  state: { id: 'dex:Pool:PoolState', query: '#dex:Pool:PoolState' },
  receipt: { id: 'dex:Pool:LiquidityReceipt', query: '#dex:Pool:LiquidityReceipt' },
  access: { id: 'dex:Pool:PoolAccess', query: '#dex:Pool:PoolAccess' },
};

/** The synchronizer the venue's participant is connected to. */
export const venueSynchronizerId = 'global-domain::1220venue';
