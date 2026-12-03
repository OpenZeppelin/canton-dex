import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { argv } from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const [dependenciesPath, dexPath, tokenPath] = argv.slice(2);
const { directDependencies } = readJson(dependenciesPath);
const dex = readJson(dexPath);
const token = readJson(tokenPath);

function mainPackageId({ main_package_id: id, packages }, path) {
  if (!Object.hasOwn(packages, id)) throw new Error(`Main package missing from ${path}`);
  return id;
}

function interfacePackageId(role) {
  const matches = Object.entries(dex.packages).filter(([, { name, version }]) => {
    const family = name.replace(/-v\d+$/, '');
    return family === `splice-api-token-${role}` && directDependencies.includes(`${name}-${version}`);
  });
  if (matches.length !== 1) throw new Error(`Expected one direct token ${role} dependency; found ${matches.length}`);
  return matches[0][0];
}

const ids = {
  DEX_PACKAGE_ID: mainPackageId(dex, dexPath),
  TOKEN_PACKAGE_ID: mainPackageId(token, tokenPath),
  HOLDING_PACKAGE_ID: interfacePackageId('holding'),
  ALLOCATION_PACKAGE_ID: interfacePackageId('allocation'),
  ALLOCATION_INSTRUCTION_PACKAGE_ID: interfacePackageId('allocation-instruction'),
};
const content =
  '// Generated from DAR manifests by the contract build. Do not edit.\n\n' +
  Object.entries(ids)
    .map(([name, id]) => `export const ${name} = '${id}';\n`)
    .join('');
const output = fileURLToPath(new URL('../dist/backend/src/canton/package-ids.generated.ts', import.meta.url));
const temporary = `${output}.${randomUUID()}.tmp`;
mkdirSync(dirname(output), { recursive: true });
try {
  writeFileSync(temporary, content);
  renameSync(temporary, output);
} finally {
  rmSync(temporary, { force: true });
}
