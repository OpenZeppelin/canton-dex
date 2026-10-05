/* Reviewed architecture structure: layers, modules, templates and choices. Module prose is extracted from local TSDoc. */
const ATLAS = (() => {
  const N = {
    session:'frontend.session', trader:'frontend.trader', operator:'frontend.operator', wallet:'frontend.wallet', data:'frontend.data',
    reads:'client.reads', onboardingApi:'client.onboarding', traderApi:'client.trader', operatorApi:'client.operator', http:'client.http',
    api:'backend.api', application:'backend.application', onboarding:'backend.onboarding', pools:'backend.pools', swaps:'backend.swaps', liquidity:'backend.liquidity', settlements:'backend.settlements', cancellations:'backend.cancellations', settlementQueues:'backend.settlement-queues', settlementDecision:'backend.settlement-decision', settlementAutomation:'backend.settlement-automation', tokens:'backend.tokens', adapters:'backend.adapters', stores:'backend.stores', dbClient:'backend.database-client', iam:'backend.iam', activity:'backend.activity', operations:'backend.operations', platform:'backend.platform',
    kyc:'contracts.kyc', access:'contracts.access', factory:'contracts.factory', proposal:'contracts.proposal', delegation:'contracts.delegation', pool:'contracts.pool', config:'contracts.config', state:'contracts.state', swapReceipt:'contracts.swap-receipt', liquidityReceipt:'contracts.liquidity-receipt',
    ledgerApi:'canton.ledger-api', hosting:'canton.party-hosting', execution:'canton.execution', ledger:'canton.ledger-state', synchronizer:'canton.synchronizer',
    externalWallet:'external.wallet', keycloak:'external.keycloak', database:'external.postgres', dvv:'external.dvv', tokenStandard:'external.token-standard'
  };
  const C = {requestSwap:'PoolAccess_RequestSwap', requestDeposit:'PoolAccess_RequestLiquidityDeposit', requestWithdrawal:'PoolAccess_RequestLiquidityWithdrawal', recover:'PoolAccess_RecoverAllocations', propose:'PoolFactory_ProposePool', create:'PoolFactory_CreatePool', accept:'PoolProposal_Accept', reject:'PoolProposal_Reject', withdrawProposal:'PoolProposal_Withdraw', settleSwap:'VenueDelegation_SettleBatch', settleDeposit:'VenueDelegation_AddLiquidity', settleWithdrawal:'VenueDelegation_WithdrawLiquidity', cancelRequest:'VenueDelegation_CancelRequest', revoke:'VenueDelegation_Revoke', swap:'Pool_Swap', deposit:'Pool_AddLiquidity', withdrawal:'Pool_WithdrawLiquidity', fee:'PoolConfig_Update'};
  const nodes = {};
  function node(id,title,purpose,chips,source,extra={}) { nodes[id]={id,layer:id.split('.')[0],title,purpose,chips,source,...extra}; }
  const documentationSources = {
    [N.session]: {path:"frontend/src/app/runtime.tsx"},
    [N.trader]: {path:"frontend/src/features/swap/SwapDesk.tsx"},
    [N.operator]: {path:"frontend/src/features/settlement/PoolSettlement.tsx"},
    [N.wallet]: {path:"frontend/src/features/wallet/signing.ts"},
    [N.data]: {path:"frontend/src/app/useAsync.ts"},
    [N.reads]: {path:"client/src/client.ts"},
    [N.onboardingApi]: {path:"client/src/modules/onboarding/index.ts"},
    [N.traderApi]: {path:"client/src/modules/lp/index.ts"},
    [N.operatorApi]: {path:"client/src/modules/admin/index.ts"},
    [N.http]: {path:"client/src/core/http.ts"},
    [N.api]: {path:"backend/src/platform/server.ts",symbol:"createServer"},
    [N.application]: {path:"backend/src/main.ts"},
    [N.iam]: {path:"backend/src/iam/authentication.ts"},
    [N.activity]: {path:"backend/src/activity/routes.ts"},
    [N.operations]: {path:"backend/src/operations/commands.ts"},
    [N.platform]: {path:"backend/src/platform/server.ts"},
    [N.onboarding]: {path:"backend/src/onboarding/workflow.ts"},
    [N.pools]: {path:"backend/src/pools/workflow.ts"},
    [N.swaps]: {path:"backend/src/swaps/workflow.ts"},
    [N.liquidity]: {path:"backend/src/liquidity/workflow.ts"},
    [N.settlements]: {path:"backend/src/settlements/workflow.ts"},
    [N.cancellations]: {path:"backend/src/settlements/cancellation.ts",symbol:"CancellationWorkflow"},
    [N.settlementQueues]: {path:"backend/src/settlements/store.ts",symbol:"SettlementStore"},
    [N.settlementDecision]: {path:"backend/src/settlements/selection.ts"},
    [N.settlementAutomation]: {path:"backend/src/main.ts",symbol:"workers"},
    [N.tokens]: {path:"backend/src/tokens/workflow.ts"},
    [N.adapters]: {path:"backend/src/canton/ledger.ts"},
    [N.stores]: {path:"backend/src/swaps/store.ts",symbol:"SwapStore"},
    [N.dbClient]: {path:"backend/src/platform/database.ts"},
    [N.externalWallet]: {path:"frontend/src/wallet/types.ts"},
    [N.keycloak]: {path:"frontend/src/auth/keycloak.ts"},
    [N.dvv]: {path:"backend/src/cli/decide-pool.ts",symbol:"DVV"},
  };
  function documentedNode(id,title,chips,extra={}) { node(id,title,'',chips,`${documentationSources[id].path}:1`,extra); }
  documentedNode(N.session,"Session & navigation",["Sign-in", "Profile", "Role navigation"]);
  documentedNode(N.trader,"Trader workspace",["Onboarding", "Swap", "Liquidity", "Holdings"]);
  documentedNode(N.operator,"Operator workspace",["Access review", "Pools", "Settlement"]);
  documentedNode(N.wallet,"Wallet bridge",["Public key", "Topology signature", "Transaction signature"]);
  documentedNode(N.data,"API & live status",["API adapter", "Polling", "Notices"]);
  documentedNode(N.reads,"Account & catalogue",["Profile", "Pools", "Activity"]);
  documentedNode(N.onboardingApi,"Onboarding API",["Apply", "Prepare party", "Confirm party"]);
  documentedNode(N.traderApi,"Trader API",["Swaps", "Liquidity", "Tokens"]);
  documentedNode(N.operatorApi,"Operator API",["Review", "Proposals", "Settlement"]);
  documentedNode(N.http,"HTTP & errors",["Bearer token", "JSON", "Problem Details"]);
  documentedNode(N.api,"Fastify router",["HTTP entry point"]);
  documentedNode(N.application,"Application wiring",["main.ts"]);
  documentedNode(N.iam,"IAM",["iam/"]);
  documentedNode(N.activity,"Activity",["activity/"]);
  documentedNode(N.operations,"Operations",["operations/"]);
  documentedNode(N.platform,"Platform",["platform/"]);
  documentedNode(N.onboarding,"Onboarding",["Review", "Register party", "Grant access"],{"worker": true});
  documentedNode(N.pools,"Pools",["Proposals", "Withdrawals", "Discovery"],{"worker": true});
  documentedNode(N.swaps,"Swaps",["Quote", "Prepare", "Submit", "Recover"],{"worker": true});
  documentedNode(N.liquidity,"Liquidity",["Deposit", "Withdrawal", "Positions", "Recover"],{"worker": true});
  documentedNode(N.settlements,"Settlements",["Preview", "Dispatch", "Confirm / recover"],{"worker": true});
  documentedNode(N.cancellations,"Request cancellation",["Durable intent", "Native confirmation"],{"worker": true});
  documentedNode(N.settlementQueues,"Request queues",["Swap", "Deposit", "Withdrawal"]);
  documentedNode(N.settlementDecision,"Batch planner",["FIFO", "Family policies"]);
  documentedNode(N.settlementAutomation,"Background loops",["Automatic", "Recovery", "Cancellation"],{"worker": true});
  documentedNode(N.tokens,"Tokens",["Balances", "Development grant", "Signed claim"]);
  documentedNode(N.adapters,"Canton client library",["canton/"]);
  documentedNode(N.stores,"Domain stores",["Logical grouping"]);
  documentedNode(N.dbClient,"Database client",["Kysely · pg"]);
  function contract(id,title,exact,purpose,signs,sees,source,extra={}) { node(id,title,purpose,[],source,{exact,signs,sees,choices:[],...extra}); }
  contract(N.kyc,'KYC approval','KycAttestation','Approved trader and allowed pools.','Operator','Trader','contracts/daml/KycAttestation.daml:7');
  contract(N.access,'Trader access','PoolAccess','Requests and expired-fund recovery.','Operator','Trader','contracts/daml/PoolAccess.daml:22',{note:'Current app onboarding grants access only to the pools approved in that review. The active operator can review and approve access to another pool from the governance view. Requests and recovery read the pool through its current PoolConfig, so only access from the operator it names works. Swap requests derive their route from that pool; callers cannot supply another route. The DEX recovery wrapper requires current access/KYC; direct token withdrawal follows the issuer rules.'});
  contract(N.factory,'Pool factory','PoolFactory','Validates proposals and creates pool state.','DVV','Operator','contracts/daml/PoolFactory.daml:29',{note:'Development preparation creates a factory only for the active operator. Succession retires the outgoing operator\'s factories before accepting a successor; preparation keeps them absent while authority is revoked.'});
  contract(N.proposal,'Pool proposal','PoolProposal','Settings awaiting the DVV decision.','Operator · + DVV when accepted','DVV','contracts/daml/PoolFactory.daml:96',{note:'Conditional signatories: venueOperator always; settings.dvv only for an accepted proposal. Acceptance creates a successor then invokes the factory in the same transaction.'});
  contract(N.delegation,'Venue permission','VenueDelegation','DVV grants settlement and rejection-cancellation authority for one pool.','DVV','Operator','contracts/daml/VenueDelegation.daml:38',{note:'Settlement forwards this DVV grant and trader access evidence to the pool. The pool verifies the grant and requests its access and KYC checks before settling. Cancellation releases remaining request allocations atomically, even after its access or KYC was revoked. Revoking this grant moves no funds and does not erase trader allocations. ProposeSuccessor consumes it and offers the pool to a successor, whose acceptance replaces the operator in PoolConfig and creates the successor\'s grant. The backend hands over all venue pools together, consuming their configurations to prevent concurrent proposals and retiring the outgoing factories in the same transaction. Rejecting or withdrawing leaves settlement authority revoked.'});
  contract(N.pool,'Pool engine','Pool','Stable configuration and settlement choices.','DVV','None','contracts/daml/Pool.daml:39',{note:'Only the operator that PoolConfig names controls swaps and liquidity, with its active DVV-signed delegation for this pool and current trader access and KYC. The same checks apply to direct operator calls; DVV alone cannot exercise these choices. DVV signs the pool, owns reserves without a provider and remains the sole allocation executor. Pool rules verify the allocations bound to trader terms and the actual output limits. Token effects, receipts and state replacement commit together on-ledger; the prior request and application database are separate transactions.'});
  contract(N.config,'Pricing configuration','PoolConfig','Current operator, fee and approved initial ratio.','DVV','Operator','contracts/daml/Pool.daml:127');
  contract(N.state,'Reserves & LP supply','PoolState','Reserves, backing holdings and LP supply.','DVV','None','contracts/daml/Pool.daml:156');
  contract(N.swapReceipt,'Swap result','SwapReceipt','Evidence of a settled swap.','DVV','Operator · Trader','contracts/daml/Pool.daml:22');
  contract(N.liquidityReceipt,'Liquidity result','LiquidityReceipt','Evidence of a deposit or redemption.','DVV','Operator · Trader','contracts/daml/Pool.daml:262');
  const choices={};
  function choice(owner,id,label,controller,source,consuming=false) { const c={owner,id,label,controller,source,consuming};choices[id]=c;nodes[owner].choices.push(id); }
  choice(N.access,C.requestSwap,'Request swap','Trader','contracts/daml/PoolAccess.daml:33');
  choice(N.access,C.requestDeposit,'Request deposit','Trader','contracts/daml/PoolAccess.daml:56');
  choice(N.access,C.requestWithdrawal,'Request redemption','Trader','contracts/daml/PoolAccess.daml:73');
  choice(N.access,C.recover,'Recover expired funds','Trader','contracts/daml/PoolAccess.daml:89');
  choice(N.factory,C.propose,'Propose pool','Operator','contracts/daml/PoolFactory.daml:39');
  choice(N.factory,C.create,'Create pool','DVV + Operator','contracts/daml/PoolFactory.daml:52');
  choice(N.proposal,C.accept,'Accept','DVV','contracts/daml/PoolFactory.daml:110',true);
  choice(N.proposal,C.reject,'Reject','DVV','contracts/daml/PoolFactory.daml:121',true);
  choice(N.proposal,C.withdrawProposal,'Withdraw proposal','Operator','contracts/daml/PoolFactory.daml:126',true);
  choice(N.delegation,C.settleSwap,'Settle swaps','Operator','contracts/daml/VenueDelegation.daml:55');
  choice(N.delegation,C.settleDeposit,'Settle deposits','Operator','contracts/daml/VenueDelegation.daml:69');
  choice(N.delegation,C.settleWithdrawal,'Settle redemptions','Operator','contracts/daml/VenueDelegation.daml:82');
  choice(N.delegation,C.cancelRequest,'Release rejected funds','Operator','contracts/daml/VenueDelegation.daml:95');
  choice(N.delegation,C.revoke,'Revoke permission','DVV','contracts/daml/VenueDelegation.daml:130',true);
  choice(N.pool,C.swap,'Swap batch','Operator','contracts/daml/Pool.daml:61');
  choice(N.pool,C.deposit,'Deposit batch','Operator','contracts/daml/Pool.daml:85');
  choice(N.pool,C.withdrawal,'Redemption batch','Operator','contracts/daml/Pool.daml:106');
  choice(N.config,C.fee,'Change fee','DVV','contracts/daml/Pool.daml:148',true);
  node(N.ledgerApi,'Ledger API','Receives reads, commands and signed submissions.',['Read','Submit','Prepare / execute'],'backend/src/canton/http.ts:125');
  node(N.hosting,'Parties & hosting','Registers parties and verifies local confirmation hosting.',['Party identity','Public key','Hosting'],'backend/src/canton/external-parties.ts:168');
  node(N.execution,'Contract execution','Evaluates Daml rules and authorization.',['DEX packages','Authorization','Atomic effects'],'backend/src/canton/interactive.ts:197');
  node(N.ledger,'Ledger state & history','Exposes contracts and confirmed transaction effects.',['Active contracts','Transactions'],'backend/src/canton/ledger.ts:322',{note:'Separate from the DEX PostgreSQL database. This is a participant capability, not a new DEX storage service.'});
  node(N.synchronizer,'Global Synchronizer','Coordinates the connected participant.',['LocalNet: global'],'docker/compose.dev.yaml:21',{note:'LocalNet uses its own synchronizer under the alias global. It does not connect to the public Global Synchronizer.'});
  documentedNode(N.externalWallet,"MetaMask + Canton Snap",["External wallet"],{"external": true});
  documentedNode(N.keycloak,"Keycloak",["Identity provider"],{"external": true});
  node(N.database,'DEX PostgreSQL','Stores application progress and projections.',['Application database'],'docker/compose.dev.yaml:28',{external:true});
  documentedNode(N.dvv,"DVV",["Pool-authority party"]);
  node(N.tokenStandard,'Token Standard','Holdings, allocations and token settlement interfaces.',['Holdings','Allocation factory','Allocations','Settlement factory'],'contracts/daml/Lib/Tokens.daml:97',{external:true,note:'Ledger interfaces implemented by issuers. They are not local DEX templates or an HTTP token service.'});
  const layers={
    frontend:{name:'Frontend',number:'01',tag:'React application',purpose:'People request actions and understand their outcomes.',short:'Trader and operator workspaces · React + TypeScript',nodes:[N.session,N.trader,N.operator,N.wallet,N.data],context:[N.keycloak,N.externalWallet],boundary:'Browser application',note:'Wallet keys stay outside the application. The UI asks for a signature and sends it through the client.'},
    client:{name:'Client',number:'02',tag:'TypeScript library',purpose:'A small, typed vocabulary for calling the backend.',short:'Typed HTTP APIs for the backend · TypeScript',nodes:[N.reads,N.onboardingApi,N.traderApi,N.operatorApi,N.http],context:[],boundary:'Imported into the browser — no separate service',note:'The client sends requests. It does not sign, price, settle or own background polling.'},
    backend:{name:'Backend',number:'03',tag:'Node / TypeScript / Fastify',purpose:'Durable business workflows, explicit settlement and ledger integration.',short:'HTTP API, workflows and persistence · TypeScript + Fastify + PostgreSQL',nodes:[N.api,N.application,N.iam,N.activity,N.onboarding,N.pools,N.swaps,N.liquidity,N.settlements,N.cancellations,N.settlementQueues,N.settlementDecision,N.settlementAutomation,N.tokens,N.adapters,N.stores,N.dbClient,N.operations,N.platform],context:[N.database],boundary:'Backend process, with a separate Canton network boundary',note:'Automatic settlement, recovery and rejection cancellation run as independent loops in the API process. Recovery and cancellation continue when automatic dispatch is disabled. Settlement boxes show logical responsibilities; request queues and cancellation intents are backed by PostgreSQL. Canton client library is the internal canton/ integration package. Development setup tooling is omitted.'},
    contracts:{name:'Contracts',number:'04',tag:'Daml rules & state',purpose:'Who may act, what can change, and which effects commit together.',short:'Access, pools and settlement rules · Daml on Canton',nodes:[N.kyc,N.access,N.factory,N.proposal,N.delegation,N.pool,N.config,N.state,N.swapReceipt,N.liquidityReceipt],context:[N.tokenStandard],boundary:'DEX templates — executed by the Canton participant',note:'DVV = pool authority. Operator = venueOperator. Trader = trader. Signatory, observer and controller are different roles.'},
    canton:{name:'Canton',number:'05',tag:'Ledger runtime',purpose:'Hosts parties, evaluates contracts and confirms ledger effects.',short:'Participant · state · synchronizer',nodes:[N.ledgerApi,N.hosting,N.execution,N.ledger,N.synchronizer],context:[],boundary:'Application participant + its synchronizer connection',note:'Boxes show responsibilities. LocalNet configuration is the evidence baseline; no live deployment status is displayed.'}
  };
  // The All Layers view shows every layer at once; each view names its responsibility and stack in one line.
  const overview={name:'All Layers',short:'React UI → TypeScript client → Fastify backend → Daml contracts on Canton'};
  return {N,C,nodes,documentationSources,choices,layers,overview};
})();
if(typeof module!=='undefined') module.exports=ATLAS;
