#!/usr/bin/env node
/** Generate the backend's exact package identities from DPM's DAR metadata. */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const PACKAGES = {
  DEX_PACKAGE_ID: 'canton-dex-ri',
  TOKEN_PACKAGE_ID: 'openzeppelin-token-cip112-v1',
  FAUCET_PACKAGE_ID: 'canton-dex-test-faucet',
  HOLDING_PACKAGE_ID: 'splice-api-token-holding-v2',
  ALLOCATION_PACKAGE_ID: 'splice-api-token-allocation-v2',
  ALLOCATION_INSTRUCTION_PACKAGE_ID: 'splice-api-token-allocation-instruction-v2',
};

function mainPackageId(dar, name) {
  const id = dar.main_package_id;
  if (dar.packages[id]?.name !== name) throw new Error(`Expected ${name} as the main package`);
  return id;
}

function packageId(dar, name) {
  const matches = Object.entries(dar.packages).filter(([, metadata]) => metadata.name === name);
  if (matches.length !== 1) throw new Error(`Expected one package ID for ${name}; found ${matches.length}`);
  return matches[0][0];
}

try {
  const { values } = parseArgs({
    options: {
      dex: { type: 'string' },
      faucet: { type: 'string' },
      output: { type: 'string' },
    },
  });
  if (!values.dex || !values.faucet || !values.output) {
    throw new Error('Usage: generate-package-ids.mjs --dex DEX_JSON --faucet FAUCET_JSON --output TS_FILE');
  }
  const dex = JSON.parse(readFileSync(values.dex, 'utf8'));
  const faucet = JSON.parse(readFileSync(values.faucet, 'utf8'));
  const ids = {
    DEX_PACKAGE_ID: mainPackageId(dex, PACKAGES.DEX_PACKAGE_ID),
    TOKEN_PACKAGE_ID: packageId(faucet, PACKAGES.TOKEN_PACKAGE_ID),
    FAUCET_PACKAGE_ID: mainPackageId(faucet, PACKAGES.FAUCET_PACKAGE_ID),
  };
  for (const constant of ['HOLDING_PACKAGE_ID', 'ALLOCATION_PACKAGE_ID', 'ALLOCATION_INSTRUCTION_PACKAGE_ID']) {
    const name = PACKAGES[constant];
    const dexId = packageId(dex, name);
    if (dexId !== packageId(faucet, name)) {
      throw new Error(`DEX and faucet DARs use different package IDs for ${name}`);
    }
    ids[constant] = dexId;
  }
  const content =
    '// Generated from dpm inspect-dar --json by the contract build. Do not edit.\n\n' +
    Object.keys(PACKAGES)
      .map((constant) => `export const ${constant} = '${ids[constant]}';\n`)
      .join('');
  const previous = existsSync(values.output) ? readFileSync(values.output, 'utf8') : undefined;
  if (previous !== content) {
    const temporary = `${values.output}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, content);
      renameSync(temporary, values.output);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  console.log('Backend package IDs generated.');
} catch (error) {
  console.error(`Package ID generation failed: ${error.message}`);
  process.exitCode = 1;
}
