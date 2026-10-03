import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm,
  realpath, stat, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const helper = fileURLToPath(new URL('./prepare.mjs', import.meta.url));
const compiler = String.raw`
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const root = process.cwd();
if (process.env.FIXTURE_MUTATE_INPUT === 'source') writeFileSync('src/main.ts', 'export const main = 9;');
appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ event: 'compile', project: root }) + '\n');
mkdirSync('dist', { recursive: true });
writeFileSync('dist/main.js', 'partial output');
if (process.env.FIXTURE_FAIL === 'compile') process.exit(23);
if (process.env.FIXTURE_WAIT === 'compile') await new Promise(resolve => setTimeout(resolve, 30000));
function emit(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const source = path.join(dir, entry.name);
    if (entry.isDirectory()) emit(source);
    else if (entry.name.endsWith('.ts')) {
      const output = path.join('dist', path.relative('src', source).replace(/\.ts$/, '.js'));
      mkdirSync(path.dirname(output), { recursive: true });
      writeFileSync(output, '// emitted\n' + readFileSync(source, 'utf8'));
    }
  }
}
emit('src');
`;
const fakeNpm = String.raw`
import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log(process.env.FIXTURE_NPM_VERSION ?? '11.0.0');
  process.exit(0);
}
const event = args[0] === 'ci' ? 'install' : args[0] === 'run' && args[1] === 'generate' ? 'generate' : null;
if (!event) throw new Error('Unexpected real-command substitute: npm ' + args.join(' '));
appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ event, project: process.cwd(), args }) + '\n');
if (event === 'install') {
  rmSync('node_modules', { recursive: true, force: true });
  mkdirSync('node_modules/.bin', { recursive: true });
  writeFileSync('node_modules/partial', 'unfinished install');
  if (process.env.FIXTURE_FAIL === event) process.exit(23);
  if (process.env.FIXTURE_WAIT === event) await new Promise(resolve => setTimeout(resolve, 30000));
  if (process.env.FIXTURE_MUTATE_INPUT === 'lock') writeFileSync('package-lock.json', '{"lockfileVersion":3,"changedDuringPreparation":true}');
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    const directory = path.join('node_modules', name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version, type: 'module' }));
    writeFileSync(path.join(directory, 'index.js'), 'export const installed = true;');
  }
  mkdirSync('node_modules/fixture-transitive', { recursive: true });
  writeFileSync('node_modules/fixture-transitive/package.json', '{"name":"fixture-transitive","version":"1.0.0"}');
  writeFileSync('node_modules/fixture-transitive/index.js', 'module.exports = true;');
  mkdirSync('node_modules/typescript/bin', { recursive: true });
  writeFileSync('node_modules/typescript/bin/tsc', process.env.FIXTURE_COMPILER);
  symlinkSync('../typescript/bin/tsc', 'node_modules/.bin/tsc');
  mkdirSync('node_modules/openapi-typescript/bin', { recursive: true });
  writeFileSync('node_modules/openapi-typescript/bin/cli.js', 'export {};');
  mkdirSync('node_modules/@fixture', { recursive: true });
  symlinkSync('../../../peer', 'node_modules/@fixture/peer');
  writeFileSync('node_modules/.package-lock.json', readFileSync('package-lock.json'));
  rmSync('node_modules/partial');
} else {
  mkdirSync('src/canton/generated', { recursive: true });
  writeFileSync('src/canton/generated/ledger-api.ts', '// partial generation');
  if (process.env.FIXTURE_FAIL === event) process.exit(23);
  writeFileSync('src/canton/generated/ledger-api.ts', '// generated\n' + readFileSync('src/canton/ledger-api/openapi.yaml', 'utf8'));
}
`;

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'dex prepare ')));
  t.after(async () => {
    await makeWritable(root);
    await rm(root, { recursive: true, force: true });
  });
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'events.jsonl');
  await mkdir(bin);
  await writeFile(log, '');
  await writeFile(path.join(bin, 'npm'), `#!${process.execPath}\n${fakeNpm}`);
  await chmod(path.join(bin, 'npm'), 0o755);
  await mkdir(path.join(root, 'peer'));
  await writeFile(path.join(root, 'peer', 'package.json'), '{"name":"peer","version":"1.0.0"}');
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    FIXTURE_LOG: log,
    FIXTURE_COMPILER: compiler,
  };
  async function project(name = 'project') {
    const directory = path.join(root, name);
    await mkdir(directory);
    const files = {
      'package.json': JSON.stringify({
        name: 'prepare-fixture', version: '1.0.0', type: 'module',
        scripts: { generate: 'fixture-only', build: 'fixture-only' },
        dependencies: { 'fixture-runtime': '1.0.0' },
        devDependencies: { typescript: '5.9.0', 'openapi-typescript': '7.0.0' },
      }),
      'package-lock.json': '{"lockfileVersion":3,"fixture":1}',
      'tsconfig.json': '{"compilerOptions":{"target":"ES2022"}}',
      'tsconfig.build.json': '{"extends":"./tsconfig.json","include":["src"]}',
      'src/main.ts': 'export const main = 1;\n',
      'src/bootstrap/main.ts': 'export const bootstrap = 1;\n',
      'src/canton/ledger-api/openapi.yaml': 'openapi: 3.0.0\n',
      'build.mjs': compiler,
    };
    for (const [relative, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(directory, relative)), { recursive: true });
      await writeFile(path.join(directory, relative), content);
    }
    return directory;
  }
  async function events(event, directory) {
    return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(item => (!event || item.event === event) && (!directory || item.project === directory));
  }
  async function invoke(args, changes = {}) {
    const result = await run(process.execPath, [helper, ...args], { env: { ...env, ...changes } });
    assert.equal(result.signal, null, result.output);
    return result;
  }
  return { root, env, project, events, invoke };
}

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, output }));
  });
}
function successful(result) {
  assert.equal(result.code, 0, result.output);
}
function dependencies(project, extra = []) {
  return ['dependencies', '--project', project, '--label', 'fixture',
    '--probe', 'node_modules/fixture-runtime/package.json', ...extra];
}
function artifact(project) {
  return ['artifact', '--project', project, '--label', 'fixture-build',
    '--input', 'src', '--input', 'tsconfig.build.json', '--output', 'dist',
    '--probe', 'dist/main.js', '--', process.execPath, 'build.mjs'];
}
function backend(project, cache, mode = 'backend') {
  return [mode, '--project', project, ...(cache ? ['--seed-cache', cache] : [])];
}
async function exists(file) {
  try { await stat(file); return true; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
async function treeDigest(root) {
  const hash = createHash('sha256');
  async function visit(directory, relative = '') {
    for (const name of (await readdir(directory)).sort()) {
      const full = path.join(directory, name);
      const key = path.join(relative, name);
      const info = await lstat(full);
      hash.update(key);
      if (info.isSymbolicLink()) hash.update(`link:${await readlink(full)}`);
      else if (info.isDirectory()) await visit(full, key);
      else hash.update(await readFile(full));
    }
  }
  await visit(root);
  return hash.digest('hex');
}
async function makeWritable(root) {
  const info = await lstat(root);
  if (info.isSymbolicLink()) return;
  await chmod(root, info.isDirectory() ? 0o755 : 0o644);
  if (info.isDirectory()) {
    for (const name of await readdir(root)) await makeWritable(path.join(root, name));
  }
}
async function makeReadOnly(root) {
  const info = await lstat(root);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    for (const name of await readdir(root)) await makeReadOnly(path.join(root, name));
  }
  await chmod(root, info.isDirectory() ? 0o555 : 0o444);
}

test('dependencies reuse a completed installation and recover a missing probe', async t => {
  const f = await fixture(t);
  const project = await f.project();
  successful(await f.invoke(dependencies(project)));
  successful(await f.invoke(dependencies(project)));
  assert.equal((await f.events('install')).length, 1);
  await rm(path.join(project, 'node_modules/fixture-runtime/package.json'));
  successful(await f.invoke(dependencies(project)));
  assert.equal((await f.events('install')).length, 2);
});

test('dependencies invalidate manifests, config, extra inputs, environment and npm version', async t => {
  const f = await fixture(t);
  const project = await f.project();
  const args = dependencies(project, ['--input', 'optional.config', '--env', 'FIXTURE_OPTION']);
  successful(await f.invoke(args));
  const changes = [
    ['package.json', `${await readFile(path.join(project, 'package.json'), 'utf8')}\n`],
    ['package-lock.json', '{"lockfileVersion":3,"fixture":2}'],
    ['.npmrc', 'fund=false\n'],
    ['optional.config', 'newly created input\n'],
  ];
  for (const [relative, content] of changes) {
    await writeFile(path.join(project, relative), content);
    successful(await f.invoke(args));
  }
  successful(await f.invoke(args, { FIXTURE_OPTION: 'changed' }));
  successful(await f.invoke(args, { FIXTURE_OPTION: 'changed', FIXTURE_NPM_VERSION: '11.1.0' }));
  assert.equal((await f.events('install')).length, 7);
});

test('failed install never qualifies as a reusable installation', async t => {
  const f = await fixture(t);
  const project = await f.project();
  assert.notEqual((await f.invoke(dependencies(project), { FIXTURE_FAIL: 'install' })).code, 0);
  successful(await f.invoke(dependencies(project)));
  successful(await f.invoke(dependencies(project)));
  assert.equal((await f.events('install')).length, 2);
  assert.equal(await exists(path.join(project, 'node_modules/partial')), false);
});

test('artifact reuse detects renamed and removed sources and clears stale outputs', async t => {
  const f = await fixture(t);
  const project = await f.project();
  await writeFile(path.join(project, 'src/obsolete.ts'), 'export const obsolete = true;');
  successful(await f.invoke(artifact(project)));
  successful(await f.invoke(artifact(project)));
  assert.equal((await f.events('compile')).length, 1);
  await rename(path.join(project, 'src/obsolete.ts'), path.join(project, 'src/renamed.ts'));
  successful(await f.invoke(artifact(project)));
  assert.equal(await exists(path.join(project, 'dist/obsolete.js')), false);
  assert.equal(await exists(path.join(project, 'dist/renamed.js')), true);
  await rm(path.join(project, 'src/renamed.ts'));
  successful(await f.invoke(artifact(project)));
  assert.equal(await exists(path.join(project, 'dist/renamed.js')), false);
  await writeFile(path.join(project, 'dist/main.js'), 'corrupt output');
  successful(await f.invoke(artifact(project)));
  assert.match(await readFile(path.join(project, 'dist/main.js'), 'utf8'), /emitted/);
  await rm(path.join(project, 'dist/main.js'));
  successful(await f.invoke(artifact(project)));
  assert.equal((await f.events('compile')).length, 5);
});

test('failed artifact preparation cannot reuse a success marker or stale output', async t => {
  const f = await fixture(t);
  const project = await f.project();
  successful(await f.invoke(artifact(project)));
  await writeFile(path.join(project, 'src/main.ts'), 'export const main = 2;');
  assert.notEqual((await f.invoke(artifact(project), { FIXTURE_FAIL: 'compile' })).code, 0);
  successful(await f.invoke(artifact(project)));
  successful(await f.invoke(artifact(project)));
  assert.equal((await f.events('compile')).length, 3);
  assert.match(await readFile(path.join(project, 'dist/main.js'), 'utf8'), /main = 2/);
});

test('interrupted artifact preparation is retried before outputs can be reused', async t => {
  const f = await fixture(t);
  const project = await f.project();
  const child = spawn(process.execPath, [helper, ...artifact(project)], {
    env: { ...f.env, FIXTURE_WAIT: 'compile' }, detached: true, stdio: 'ignore',
  });
  const completion = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
  const deadline = Date.now() + 5000;
  while (!(await f.events('compile')).length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal((await f.events('compile')).length, 1, 'fixture compiler did not start');
  process.kill(-child.pid, 'SIGTERM');
  const interrupted = await completion;
  assert.ok(interrupted.code !== 0 || interrupted.signal, 'interrupted preparation returned success');
  successful(await f.invoke(artifact(project)));
  successful(await f.invoke(artifact(project)));
  assert.equal((await f.events('compile')).length, 2);
  assert.match(await readFile(path.join(project, 'dist/main.js'), 'utf8'), /emitted/);
});

test('backend warm preparation reuses all phases and independently invalidates source and OpenAPI', async t => {
  const f = await fixture(t);
  const project = await f.project();
  successful(await f.invoke(backend(project)));
  successful(await f.invoke(backend(project)));
  assert.equal((await f.events('install')).length, 1);
  assert.equal((await f.events('generate')).length, 1);
  assert.equal((await f.events('compile')).length, 1);
  await writeFile(path.join(project, 'src/main.ts'), 'export const main = 2;');
  successful(await f.invoke(backend(project)));
  assert.equal((await f.events('install')).length, 1);
  assert.equal((await f.events('generate')).length, 1);
  assert.equal((await f.events('compile')).length, 2);
  await writeFile(path.join(project, 'src/canton/ledger-api/openapi.yaml'), 'openapi: 3.1.0\n');
  successful(await f.invoke(backend(project)));
  assert.equal((await f.events('generate')).length, 2);
  assert.equal((await f.events('compile')).length, 3);
});

test('backend rebuilds missing required outputs and cleans deleted source artifacts', async t => {
  const f = await fixture(t);
  const project = await f.project();
  await writeFile(path.join(project, 'src/remove.ts'), 'export const removed = true;');
  successful(await f.invoke(backend(project)));
  await rm(path.join(project, 'src/remove.ts'));
  successful(await f.invoke(backend(project)));
  assert.equal(await exists(path.join(project, 'dist/remove.js')), false);
  await rm(path.join(project, 'dist/bootstrap/main.js'));
  successful(await f.invoke(backend(project)));
  assert.equal((await f.events('compile')).length, 3);
  await writeFile(path.join(project, 'src/canton/generated/ledger-api.ts'), 'corrupt generated output');
  successful(await f.invoke(backend(project)));
  assert.equal((await f.events('generate')).length, 2);
  assert.match(await readFile(path.join(project, 'src/canton/generated/ledger-api.ts'), 'utf8'), /generated/);
  await rm(path.join(project, 'src/canton/generated/ledger-api.ts'));
  successful(await f.invoke(backend(project)));
  assert.equal((await f.events('generate')).length, 3);
  assert.equal(await exists(path.join(project, 'dist/bootstrap/main.js')), true);
});

test('dependencies hydrate a read-only seed into private copies and preserve relative symlinks', async t => {
  const f = await fixture(t);
  const publisher = await f.project('publisher');
  const consumer = await f.project('consumer');
  const cache = path.join(f.root, 'cache');
  successful(await f.invoke(['dependencies-seed', ...dependencies(publisher).slice(1), '--seed-cache', cache]));
  const before = await treeDigest(cache);
  await makeReadOnly(cache);
  successful(await f.invoke(dependencies(consumer, ['--seed-cache', cache])));
  assert.equal((await f.events('install', consumer)).length, 0);
  assert.equal(await readlink(path.join(consumer, 'node_modules/.bin/tsc')), '../typescript/bin/tsc');
  assert.equal(await readlink(path.join(consumer, 'node_modules/@fixture/peer')), '../../../peer');
  assert.equal(await exists(path.join(consumer, 'node_modules/@fixture/peer/package.json')), true);
  await writeFile(path.join(consumer, 'node_modules/fixture-runtime/index.js'), 'private mutation');
  assert.equal(await treeDigest(cache), before);
});

test('backend seed hydrates all phases without commands and leaves snapshots immutable', async t => {
  const f = await fixture(t);
  const publisher = await f.project('publisher');
  const consumer = await f.project('consumer');
  const sibling = await f.project('sibling');
  const cache = path.join(f.root, 'cache');
  successful(await f.invoke(backend(publisher, cache, 'backend-seed')));
  const before = await treeDigest(cache);
  await makeReadOnly(cache);
  successful(await f.invoke(backend(consumer, cache)));
  successful(await f.invoke(backend(sibling, cache)));
  assert.equal((await f.events(undefined, consumer)).length, 0);
  assert.equal((await f.events(undefined, sibling)).length, 0);
  await writeFile(path.join(consumer, 'src/main.ts'), 'export const main = 3;');
  successful(await f.invoke(backend(consumer, cache)));
  assert.equal((await f.events('compile', consumer)).length, 1);
  assert.match(await readFile(path.join(consumer, 'dist/main.js'), 'utf8'), /main = 3/);
  assert.match(await readFile(path.join(sibling, 'dist/main.js'), 'utf8'), /main = 1/);
  assert.equal(await treeDigest(cache), before);
});

test('stale backend seed falls back privately for current inputs', async t => {
  const f = await fixture(t);
  const publisher = await f.project('publisher');
  const consumer = await f.project('consumer');
  const cache = path.join(f.root, 'cache');
  successful(await f.invoke(backend(publisher, cache, 'backend-seed')));
  const before = await treeDigest(cache);
  await writeFile(path.join(consumer, 'package-lock.json'), '{"lockfileVersion":3,"fixture":2}');
  await writeFile(path.join(consumer, 'src/main.ts'), 'export const main = 4;');
  successful(await f.invoke(backend(consumer, cache)));
  assert.equal((await f.events('install', consumer)).length, 1);
  assert.equal((await f.events('compile', consumer)).length, 1);
  assert.match(await readFile(path.join(consumer, 'dist/main.js'), 'utf8'), /main = 4/);
  assert.equal(await treeDigest(cache), before);
});

test('failed backend seed never publishes a reusable build', async t => {
  const f = await fixture(t);
  const publisher = await f.project('publisher');
  const consumer = await f.project('consumer');
  const cache = path.join(f.root, 'cache');
  assert.notEqual((await f.invoke(backend(publisher, cache, 'backend-seed'), { FIXTURE_FAIL: 'compile' })).code, 0);
  successful(await f.invoke(backend(consumer, cache)));
  assert.equal((await f.events('compile', consumer)).length, 1);
  assert.match(await readFile(path.join(consumer, 'dist/main.js'), 'utf8'), /emitted/);
});


test('inputs edited during preparation never receive a success marker', async t => {
  const f = await fixture(t);
  const dependencyProject = await f.project('dependency-project');
  assert.notEqual((await f.invoke(dependencies(dependencyProject), { FIXTURE_MUTATE_INPUT: 'lock' })).code, 0);
  successful(await f.invoke(dependencies(dependencyProject)));
  successful(await f.invoke(dependencies(dependencyProject)));
  assert.equal((await f.events('install')).length, 2);
  const artifactProject = await f.project('artifact-project');
  assert.notEqual((await f.invoke(artifact(artifactProject), { FIXTURE_MUTATE_INPUT: 'source' })).code, 0);
  successful(await f.invoke(artifact(artifactProject)));
  successful(await f.invoke(artifact(artifactProject)));
  assert.equal((await f.events('compile')).length, 2);
  assert.match(await readFile(path.join(artifactProject, 'dist/main.js'), 'utf8'), /main = 9/);
});


async function snapshotDirectory(cache, phase) {
  const directories = await readdir(path.join(cache, phase));
  assert.equal(directories.length, 1, 'publication left incomplete or quarantined directories');
  return path.join(cache, phase, directories[0]);
}

for (const missing of ['fixture-runtime/index.js', 'fixture-transitive/index.js']) {
  test(`dependency seed missing ${missing} falls back despite intact direct package manifests`, async t => {
    const f = await fixture(t);
    const publisher = await f.project('publisher');
    const consumer = await f.project('consumer');
    const cache = path.join(f.root, 'cache');
    const publish = ['dependencies-seed', ...dependencies(publisher).slice(1), '--seed-cache', cache];
    successful(await f.invoke(publish));
    const snapshot = await snapshotDirectory(cache, 'dependencies');
    const modules = path.join(snapshot, 'outputs/node_modules');
    await rm(path.join(modules, missing));
    assert.equal(await exists(path.join(modules, 'fixture-runtime/package.json')), true);
    const damaged = await treeDigest(cache);
    successful(await f.invoke(dependencies(consumer, ['--seed-cache', cache])));
    assert.equal((await f.events('install', consumer)).length, 1);
    assert.equal(await exists(path.join(consumer, 'node_modules', missing)), true);
    assert.equal(await treeDigest(cache), damaged, 'consumer modified the damaged snapshot');
    successful(await f.invoke(publish));
    assert.equal((await f.events('install', publisher)).length, 1, 'publisher needlessly reinstalled intact private modules');
    assert.equal(await exists(path.join(modules, missing)), true);
    assert.equal(await snapshotDirectory(cache, 'dependencies'), snapshot);
  });
}

test('publisher replaces corrupted backend artifacts before a fresh consumer hydrates them', async t => {
  const f = await fixture(t);
  const publisher = await f.project('publisher');
  const consumer = await f.project('consumer');
  const cache = path.join(f.root, 'cache');
  successful(await f.invoke(backend(publisher, cache, 'backend-seed')));
  const snapshot = await snapshotDirectory(cache, 'backend');
  await writeFile(path.join(snapshot, 'outputs/dist/main.js'), 'corrupted compiled output');
  await writeFile(path.join(snapshot, 'outputs/src/canton/generated/ledger-api.ts'), 'corrupted generated output');
  successful(await f.invoke(backend(publisher, cache, 'backend-seed')));
  assert.equal((await f.events('compile', publisher)).length, 1, 'publisher needlessly rebuilt intact private outputs');
  assert.equal((await f.events('generate', publisher)).length, 1);
  assert.match(await readFile(path.join(snapshot, 'outputs/dist/main.js'), 'utf8'), /main = 1/);
  assert.match(await readFile(path.join(snapshot, 'outputs/src/canton/generated/ledger-api.ts'), 'utf8'), /openapi: 3.0.0/);
  assert.equal(await snapshotDirectory(cache, 'backend'), snapshot);
  successful(await f.invoke(backend(consumer, cache)));
  assert.equal((await f.events(undefined, consumer)).length, 0);
  assert.match(await readFile(path.join(consumer, 'dist/main.js'), 'utf8'), /main = 1/);
});

test('publisher repairs malformed metadata in existing keyed snapshots', async t => {
  const f = await fixture(t);
  const publisher = await f.project('publisher');
  const consumer = await f.project('consumer');
  const cache = path.join(f.root, 'cache');
  successful(await f.invoke(backend(publisher, cache, 'backend-seed')));
  const snapshots = await Promise.all(['dependencies', 'backend'].map(phase => snapshotDirectory(cache, phase)));
  for (const snapshot of snapshots) await writeFile(path.join(snapshot, 'seed.json'), '{malformed');
  successful(await f.invoke(backend(publisher, cache, 'backend-seed')));
  for (const snapshot of snapshots) {
    const metadata = JSON.parse(await readFile(path.join(snapshot, 'seed.json'), 'utf8'));
    assert.equal(metadata.key, path.basename(snapshot));
  }
  successful(await f.invoke(backend(consumer, cache)));
  assert.equal((await f.events(undefined, consumer)).length, 0);
  for (const phase of ['dependencies', 'backend']) await snapshotDirectory(cache, phase);
});
