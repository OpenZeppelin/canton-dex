const createTemplate = (name: string) => ({ id: `faucet-package:${name}`, query: `#faucet:${name}` });

/** The faucet's templates as the package manifest returns them. */
export const faucetTemplates = {
  faucet: createTemplate('TestTokenFaucet'),
  grant: createTemplate('TestTokenGrant'),
  receipt: createTemplate('TestTokenReceipt'),
  rules: createTemplate('TokenRules'),
  holding: createTemplate('TokenHolding'),
};
