import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./prepare.mjs', import.meta.url));
const client = fileURLToPath(new URL('..', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dex-client-prepare-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const marker = join(root, 'build.json');
  const npmCli = join(root, 'npm.mjs');
  writeFileSync(npmCli, [
    "import { writeFileSync } from 'node:fs';",
    "writeFileSync(process.env.DEX_PREPARE_TEST_MARKER, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));",
    "process.exit(Number(process.env.DEX_PREPARE_TEST_STATUS ?? 0));",
  ].join('\n'));
  return {
    marker,
    run(extraEnv = {}) {
      const env = {
        ...process.env,
        npm_execpath: npmCli,
        DEX_PREPARE_TEST_MARKER: marker,
        ...extraEnv,
      };
      if (!Object.hasOwn(extraEnv, 'DEX_CLIENT_SKIP_PREPARE')) delete env.DEX_CLIENT_SKIP_PREPARE;
      return spawnSync(process.execPath, [script], { cwd: root, env, encoding: 'utf8' });
    },
  };
}

test('ordinary npm preparation builds the package from the client directory', t => {
  const { run, marker } = fixture(t);
  assert.equal(run().status, 0);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), {
    args: ['run', 'build'],
    cwd: client.replace(/\/$/, ''),
  });
});

test('the Docker source-consumer flag skips preparation without invoking npm', t => {
  const { run, marker } = fixture(t);
  const result = run({ DEX_CLIENT_SKIP_PREPARE: '1', npm_execpath: '/missing/npm.mjs' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(marker), false);
});

test('only the explicit flag skips preparation', t => {
  const { run, marker } = fixture(t);
  assert.equal(run({ DEX_CLIENT_SKIP_PREPARE: 'true' }).status, 0);
  assert.equal(existsSync(marker), true);
});

test('a failed client build fails the npm lifecycle', t => {
  const { run } = fixture(t);
  assert.equal(run({ DEX_PREPARE_TEST_STATUS: '17' }).status, 17);
});

test('direct and file-linked npm installs preserve other lifecycle scripts', t => {
  const root = mkdtempSync(join(tmpdir(), 'dex-client-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const linkedClient = join(root, 'client');
  const frontend = join(root, 'frontend');
  const clientName = '@canton-dex/client';
  for (const project of [linkedClient, frontend]) {
    mkdirSync(join(project, 'scripts'), { recursive: true });
    writeFileSync(join(project, 'scripts', 'postinstall.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('installed.txt', 'installed');\n");
  }
  writeFileSync(join(linkedClient, 'scripts', 'prepare.mjs'), readFileSync(script));
  const clientPackage = {
    name: clientName,
    version: '1.0.0',
    private: true,
    scripts: {
      prepare: 'node scripts/prepare.mjs',
      postinstall: 'node scripts/postinstall.mjs',
      build: "node -e \"require('node:fs').writeFileSync('built.txt', 'built')\"",
    },
  };
  const frontendPackage = {
    name: 'frontend-fixture',
    version: '1.0.0',
    private: true,
    dependencies: { [clientName]: 'file:../client' },
    scripts: { postinstall: 'node scripts/postinstall.mjs' },
  };
  writeFileSync(join(linkedClient, 'package.json'), JSON.stringify(clientPackage));
  writeFileSync(join(frontend, 'package.json'), JSON.stringify(frontendPackage));
  writeFileSync(join(linkedClient, 'package-lock.json'), JSON.stringify({
    name: clientName, version: '1.0.0', lockfileVersion: 3,
    packages: { '': { name: clientName, version: '1.0.0' } },
  }));
  writeFileSync(join(frontend, 'package-lock.json'), JSON.stringify({
    name: frontendPackage.name, version: '1.0.0', lockfileVersion: 3,
    packages: {
      '': { name: frontendPackage.name, version: '1.0.0', dependencies: frontendPackage.dependencies },
      '../client': { name: clientName, version: '1.0.0' },
      'node_modules/@canton-dex/client': { resolved: '../client', link: true },
    },
  }));
  for (const project of [linkedClient, frontend]) {
    const npmCli = process.env.npm_execpath;
    const args = ['ci', '--offline', '--no-audit', '--no-fund', '--foreground-scripts'];
    const result = spawnSync(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...args] : args, {
      cwd: project,
      env: { ...process.env, DEX_CLIENT_SKIP_PREPARE: '1', npm_config_cache: join(root, '.npm') },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(readFileSync(join(project, 'installed.txt'), 'utf8'), 'installed');
    assert.equal(existsSync(join(linkedClient, 'built.txt')), false);
  }
  assert.equal(readFileSync(join(frontend, 'node_modules', '@canton-dex', 'client', 'package.json'), 'utf8'), JSON.stringify(clientPackage));
});
