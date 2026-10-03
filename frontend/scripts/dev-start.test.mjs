import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./dev-start.sh', import.meta.url));
const frontend = resolve(fileURLToPath(new URL('..', import.meta.url)));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dex-frontend-start-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = join(root, 'commands.jsonl');
  for (const tool of ['node', 'npm']) {
    const stub = join(root, tool);
    writeFileSync(stub, [
      `#!${process.execPath}`,
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(process.env.DEX_START_TEST_LOG, JSON.stringify({ tool: '${tool}', args: process.argv.slice(2), cwd: process.cwd(), skipPrepare: process.env.DEX_CLIENT_SKIP_PREPARE }) + '\\n');`,
      `process.exit('${tool}' === 'node' ? Number(process.env.DEX_START_TEST_PREPARE_STATUS ?? 0) : 0);`,
    ].join('\n'));
    chmodSync(stub, 0o755);
  }
  return {
    run(args = [], extraEnv = {}) {
      const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}`, DEX_START_TEST_LOG: log, ...extraEnv };
      delete env.DEX_CLIENT_SKIP_PREPARE;
      return spawnSync('sh', [script, ...args], { cwd: root, env, encoding: 'utf8' });
    },
    commands() {
      return readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    },
  };
}

test('startup prepares both source-linked projects before starting Vite', t => {
  const { run, commands } = fixture(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const calls = commands();
  assert.deepEqual(calls.map(call => call.tool), ['node', 'node', 'npm']);
  assert.equal(calls[0].args[1], 'dependencies');
  assert.equal(calls[0].args[calls[0].args.indexOf('--project') + 1], `${frontend}/../client`);
  assert.equal(calls[1].args[calls[1].args.indexOf('--project') + 1], frontend);
  assert.equal(calls[0].skipPrepare, '1');
  assert.equal(calls[1].skipPrepare, '1');
  assert.equal(calls[2].skipPrepare, undefined);
  assert.deepEqual(calls[2].args, ['run', 'dev:keycloak', '--', '--host', '0.0.0.0']);
  assert.ok(calls.every(call => call.cwd === frontend));
});

test('the seed service publishes both dependency trees without starting Vite', t => {
  const { run, commands } = fixture(t);
  const result = run(['--seed']);
  assert.equal(result.status, 0, result.stderr);
  const calls = commands();
  assert.deepEqual(calls.map(call => call.tool), ['node', 'node']);
  assert.ok(calls.every(call => call.args[1] === 'dependencies-seed'));
  assert.equal(calls[0].args[calls[0].args.indexOf('--seed-cache') + 1], '/prepared/client');
  assert.equal(calls[1].args[calls[1].args.indexOf('--seed-cache') + 1], '/prepared/frontend');
  assert.ok(calls[1].args.includes('../client/package.json'));
  assert.ok(calls[1].args.includes('../client/package-lock.json'));
});

test('failed dependency preparation stops startup before the server runs', t => {
  const { run, commands } = fixture(t);
  const result = run([], { DEX_START_TEST_PREPARE_STATUS: '13' });
  assert.equal(result.status, 13);
  assert.deepEqual(commands().map(call => call.tool), ['node']);
});
