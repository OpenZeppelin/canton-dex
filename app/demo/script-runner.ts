import { execFile } from 'node:child_process';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServiceTokens, type Ledger } from '../backend/src/canton/ledger.js';
import { ledgerApiUrl, requireEnv } from '../backend/src/platform/config.js';

/** The demo template whose choices seed the venue and add pools. */
export const BOOTSTRAP_TICKET_TEMPLATE = 'Bootstrap:BootstrapTicket';
export const ADD_POOL_CHOICE = 'AddPool';

/** The demo DAR: the bootstrap and liquidity scripts, uploaded to the participant by the seed. */
export const demoArchive = fileURLToPath(new URL('./.daml/dist/canton-dex-demo-0.1.0.dar', import.meta.url));

/** Runs a script of the demo DAR as the ledger's service user with the JSON input and returns its JSON result. */
export async function runScript<T>(ledger: Ledger, scriptName: string, input: unknown): Promise<T> {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'dex-demo-'));
  const token = join(dir.path, 'token');
  const inputFile = join(dir.path, 'input.json');
  const outputFile = join(dir.path, 'output.json');
  await writeFile(token, await createServiceTokens(ledger.identity).getAccessToken(), { mode: 0o600 });
  await writeFile(inputFile, JSON.stringify(input));
  await promisify(execFile)('java', [
    '-jar',
    '/opt/daml/script-runner.jar',
    '--dar',
    demoArchive,
    '--script-name',
    scriptName,
    '--ledger-host',
    new URL(ledgerApiUrl).hostname,
    '--ledger-port',
    requireEnv('PARTICIPANT_LEDGER_PORT'),
    '--access-token-file',
    token,
    '--user-id',
    ledger.identity.userId,
    '--input-file',
    inputFile,
    '--output-file',
    outputFile,
  ]);
  return JSON.parse(await readFile(outputFile, 'utf8')) as T;
}
