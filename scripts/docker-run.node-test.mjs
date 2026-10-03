import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./docker-run.sh', import.meta.url));
const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
const project = 'coordinator-fixture';
const originalRunning = 'aaaaaaaaaaaa';
const originalStopped = 'bbbbbbbbbbbb';
const foreignRunning = 'cccccccccccc';
const newInfrastructure = 'dddddddddddd';
const newBackend = 'eeeeeeeeeeee';
const newFrontend = 'ffffffffffff';

const fakeDocker = String.raw`
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
const env = process.env;
const stateFile = env.FIXTURE_STATE;
const event = (kind, extra = {}) => appendFileSync(env.FIXTURE_LOG, JSON.stringify({ kind, args, pid: process.pid, at: Date.now(), ...extra }) + '\n');
const state = () => JSON.parse(readFileSync(stateFile, 'utf8'));
const save = value => writeFileSync(stateFile, JSON.stringify(value));
event('command');
process.on('SIGTERM', () => { event('terminated'); process.exit(143); });
process.on('SIGINT', () => { event('interrupted'); process.exit(130); });
const delay = ms => new Promise(resolve => setTimeout(resolve, Number(ms)));
if (args[0] === 'context') {
  console.log(args[1] === 'show' ? 'fixture-context' : 'unix:///fixture/docker.sock');
} else if (args[0] === 'ps') {
  if (env.FIXTURE_SNAPSHOT_FAIL === '1') process.exit(54);
  console.log(state().filter(c => c.project === env.COMPOSE_PROJECT_NAME).map(c => c.id).join('\n'));
} else if (args[0] === 'inspect') {
  if (env.FIXTURE_INSPECT_FAIL === '1') process.exit(55);
  const container = state().find(c => c.id === args.at(-1));
  if (!container) process.exit(1);
  console.log([container.id, container.running, container.project, container.service, container.oneoff ?? 'False'].join(' '));
} else if (args[0] === 'stop') {
  const containers = state();
  const container = containers.find(c => c.id === args[1]);
  if (container) container.running = false;
  save(containers);
  event('stopped', { id: args[1] });
} else if (args[0] === 'compose' && args.includes('config')) {
  console.log('name: ' + env.COMPOSE_PROJECT_NAME);
} else if (args[0] === 'compose' && args.includes('build')) {
  event('build-start');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  event('build-child', { child: child.pid });
  await delay(env.FIXTURE_BUILD_DELAY ?? 450);
  child.kill('SIGTERM');
  await new Promise(resolve => child.once('exit', resolve));
  event('build-done');
  process.exit(Number(env.FIXTURE_BUILD_STATUS ?? 0));
} else if (args[0] === 'compose' && args.includes('up')) {
  const early = args.includes('app-db');
  event(early ? 'infra-start' : 'frontend-start');
  const containers = state();
  if (early) {
    const database = containers.find(c => c.id === 'bbbbbbbbbbbb');
    if (database) database.running = true;
    else containers.push({ id: 'bbbbbbbbbbbb', running: true, project: env.COMPOSE_PROJECT_NAME, service: 'app-db' });
    containers.push({ id: 'dddddddddddd', running: true, project: env.COMPOSE_PROJECT_NAME, service: 'keycloak' });
  } else {
    containers.push({ id: 'eeeeeeeeeeee', running: true, project: env.COMPOSE_PROJECT_NAME, service: 'backend' });
    containers.push({ id: 'ffffffffffff', running: true, project: env.COMPOSE_PROJECT_NAME, service: 'frontend' });
  }
  save(containers);
  await delay(early ? (env.FIXTURE_INFRA_DELAY ?? 300) : 20);
  event(early ? 'infra-done' : 'frontend-done');
  process.exit(Number(early ? (env.FIXTURE_INFRA_STATUS ?? 0) : (env.FIXTURE_FRONTEND_STATUS ?? 0)));
} else if (args[0] === 'compose' && args.includes('run')) {
  event('provision');
  const containers = state();
  containers.push({ id: '999999999999', running: true, project: env.COMPOSE_PROJECT_NAME, service: 'frontend', oneoff: 'True' });
  save(containers);
  await delay(env.FIXTURE_PROVISION_DELAY ?? 0);
  save(state().filter(c => c.id !== '999999999999'));
  process.exit(Number(env.FIXTURE_PROVISION_STATUS ?? 0));
} else {
  console.error('Unexpected Docker call: ' + args.join(' '));
  process.exit(90);
}
`;

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dex-docker-run-')));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const docker = join(bin, 'docker');
  const implementation = join(bin, 'docker.mjs');
  await writeFile(implementation, fakeDocker);
  await writeFile(docker, `#!/bin/sh\nexec '${process.execPath}' -- '${implementation}' "$@"\n`);
  await chmod(docker, 0o755);
  const log = join(root, 'events.jsonl');
  const state = join(root, 'state.json');
  await writeFile(log, '');
  await writeFile(state, JSON.stringify([
    { id: originalRunning, running: true, project, service: 'postgres' },
    { id: originalStopped, running: false, project, service: 'app-db' },
    { id: foreignRunning, running: true, project: 'another-project', service: 'canton' },
  ]));
  const firstConfig = join(root, 'compose.first.yaml');
  const secondConfig = join(root, 'compose.second.yaml');
  await writeFile(firstConfig, 'name: coordinator-fixture\n');
  await writeFile(secondConfig, 'services: {}\n');
  const launches = [];
  const result = {
    root, firstConfig, secondConfig,
    async events() { return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)); },
    async containers() { return JSON.parse(await readFile(state, 'utf8')); },
    launch(extraEnv = {}) {
      const env = {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        TMPDIR: root,
        COMPOSE_FILE: firstConfig,
        COMPOSE_PROJECT_NAME: project,
        FIXTURE_LOG: log,
        FIXTURE_STATE: state,
        ...extraEnv,
      };
      delete env.DEX_DOCKER_BUILD_BUILDER;
      delete env.DEX_DOCKER_BUILD_NO_CACHE;
      delete env.DEX_WEB_ORIGIN;
      Object.assign(env, extraEnv);
      const child = spawn('/bin/bash', [script], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const completion = new Promise((accept, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => accept({ code, signal, stdout, stderr }));
      });
      const launch = { child, completion };
      launches.push(launch);
      return launch;
    },
  };
  t.after(async () => {
    for (const launch of launches) if (launch.child.exitCode === null) launch.child.kill('SIGTERM');
    await Promise.allSettled(launches.map(launch => launch.completion));
    for (const event of await result.events()) if (event.kind === 'build-child') {
      try { process.kill(event.child, 'SIGKILL'); } catch { /* already terminated */ }
    }
    await rm(root, { recursive: true, force: true });
  });
  return result;
}

async function waitFor(f, predicate) {
  const deadline = Date.now() + 3000;
  do {
    const events = await f.events();
    if (predicate(events)) return events;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  assert.fail('Coordinator did not reach the expected phase');
}

async function assertChildGone(pid) {
  for (let attempt = 0; attempt < 50; attempt++) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`Docker build child ${pid} survived coordinator cancellation`);
}

test('build and infrastructure overlap before readiness and provisioning', async t => {
  const f = await fixture(t);
  const result = await f.launch().completion;
  assert.equal(result.code, 0, result.stderr);
  const events = await f.events();
  const phase = kind => events.find(event => event.kind === kind);
  assert.ok(phase('infra-start').at < phase('build-done').at);
  assert.ok(phase('build-start').at < phase('infra-done').at);
  assert.ok(phase('frontend-start').at >= phase('build-done').at);
  assert.ok(phase('frontend-start').at >= phase('infra-done').at);
  assert.ok(phase('provision').at >= phase('frontend-done').at);
  assert.ok(phase('build-start').args.includes('contract-runtime-builder'));
  assert.equal(phase('build-start').args.includes('--builder'), false);
  assert.equal(phase('build-start').args.includes('--no-cache'), false);
  assert.ok(phase('infra-start').args.includes('--no-recreate'));
  assert.equal(phase('infra-start').args.includes('--wait'), false);
  assert.ok(phase('frontend-start').args.includes('--wait'));
  assert.ok(phase('provision').args.includes(`${repo}/docker/env/bootstrap.env:/app/keycloak.env:ro`));
  assert.equal(phase('provision').args.some(arg => arg.startsWith('DEX_WEB_ORIGIN=')), false);
  assert.equal(events.some(event => event.kind === 'stopped'), false);
});

test('image build failure cancels infrastructure and restores only owned changes', async t => {
  const f = await fixture(t);
  const result = await f.launch({ FIXTURE_BUILD_STATUS: '17', FIXTURE_BUILD_DELAY: '150', FIXTURE_INFRA_DELAY: '5000' }).completion;
  assert.equal(result.code, 17, result.stderr);
  const events = await f.events();
  assert.equal(events.some(event => event.kind === 'frontend-start'), false);
  assert.deepEqual(events.filter(event => event.kind === 'stopped').map(event => event.id).sort(), [originalStopped, newInfrastructure].sort());
  assert.equal((await f.containers()).find(c => c.id === originalRunning).running, true);
  assert.equal((await f.containers()).find(c => c.id === foreignRunning).running, true);
  assert.equal(events.some(event => event.args.includes('down') || event.args.includes('--volumes')), false);
});

test('a fresh project fails cleanly with empty snapshot arrays on Bash 3.2', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'state.json'), '[]');
  const result = await f.launch({ FIXTURE_BUILD_STATUS: '17', FIXTURE_BUILD_DELAY: '150', FIXTURE_INFRA_DELAY: '5000' }).completion;
  assert.equal(result.code, 17, result.stderr);
  assert.doesNotMatch(result.stderr, /unbound variable/);
  assert.deepEqual((await f.events()).filter(event => event.kind === 'stopped').map(event => event.id).sort(), [originalStopped, newInfrastructure].sort());
});

test('infrastructure failure cancels the build process group and its descendants', async t => {
  const f = await fixture(t);
  const started = Date.now();
  const result = await f.launch({ FIXTURE_INFRA_STATUS: '23', FIXTURE_INFRA_DELAY: '100', FIXTURE_BUILD_DELAY: '5000' }).completion;
  assert.equal(result.code, 23, result.stderr);
  assert.ok(Date.now() - started < 3000, 'Failure waited for the unrelated long-running build');
  const events = await f.events();
  assert.equal(events.some(event => event.kind === 'provision'), false);
  await assertChildGone(events.find(event => event.kind === 'build-child').child);
});

for (const [name, env, expected] of [
  ['frontend readiness', { FIXTURE_FRONTEND_STATUS: '31' }, 31],
  ['provisioning', { FIXTURE_PROVISION_STATUS: '32' }, 32],
]) {
  test(`${name} failure stops new application containers and preserves existing services`, async t => {
    const f = await fixture(t);
    const result = await f.launch(env).completion;
    assert.equal(result.code, expected, result.stderr);
    const events = await f.events();
    assert.deepEqual(events.filter(event => event.kind === 'stopped').map(event => event.id).sort(), [originalStopped, newInfrastructure, newBackend, newFrontend].sort());
    assert.equal((await f.containers()).find(c => c.id === originalRunning).running, true);
  });
}

for (const [signal, exitCode] of [['SIGTERM', 143], ['SIGINT', 130]]) {
  test(`${signal} cancels both concurrent CLIs without leaving the build descendant`, async t => {
    const f = await fixture(t);
    const launch = f.launch({ FIXTURE_BUILD_DELAY: '5000', FIXTURE_INFRA_DELAY: '5000' });
    const events = await waitFor(f, events => events.some(event => event.kind === 'build-child') && events.some(event => event.kind === 'infra-start'));
    launch.child.kill(signal);
    const result = await launch.completion;
    assert.equal(result.code, exitCode, result.stderr);
    await assertChildGone(events.find(event => event.kind === 'build-child').child);
    assert.equal((await f.containers()).find(c => c.id === originalRunning).running, true);
  });
}

test('a signal before PID registration still cancels the newly launched job', async t => {
  const f = await fixture(t);
  const debugHook = join(f.root, 'signal-before-registration.sh');
  await writeFile(debugHook, String.raw`trap 'if [[ "$BASH_COMMAND" = "build_pid=\$!" ]]; then
    for attempt in {1..300}; do
      if grep -q build-child "$FIXTURE_LOG"; then break; fi
      sleep 0.01
    done
    kill -TERM "$$"
  fi' DEBUG
`);
  const result = await f.launch({ BASH_ENV: debugHook, FIXTURE_BUILD_DELAY: '5000' }).completion;
  assert.equal(result.code, 143, result.stderr);
  const events = await f.events();
  await assertChildGone(events.find(event => event.kind === 'build-child').child);
  assert.equal(events.some(event => event.kind === 'infra-start'), false);
});

test('a failed resource snapshot aborts before any Docker mutation', async t => {
  const f = await fixture(t);
  const result = await f.launch({ FIXTURE_SNAPSHOT_FAIL: '1' }).completion;
  assert.equal(result.code, 54, result.stderr);
  const events = await f.events();
  assert.equal(events.some(event => ['build-start', 'infra-start', 'stopped'].includes(event.kind)), false);
});

test('provisioning cancellation stops its new one-off and preserves a running frontend', async t => {
  const f = await fixture(t);
  const containers = await f.containers();
  const existingFrontend = '111111111111';
  containers.push({ id: existingFrontend, running: true, project, service: 'frontend' });
  await writeFile(join(f.root, 'state.json'), JSON.stringify(containers));
  const launch = f.launch({ FIXTURE_PROVISION_DELAY: '5000' });
  await waitFor(f, events => events.some(event => event.kind === 'provision'));
  launch.child.kill('SIGTERM');
  const result = await launch.completion;
  assert.equal(result.code, 143, result.stderr);
  const stopped = (await f.events()).filter(event => event.kind === 'stopped').map(event => event.id);
  assert.ok(stopped.includes('999999999999'));
  assert.equal(stopped.includes(existingFrontend), false);
  assert.equal(stopped.includes(newFrontend), false);
});

test('caller-relative Compose files, benchmark flags and web origin stay scoped', async t => {
  const f = await fixture(t);
  const result = await f.launch({
    COMPOSE_FILE: 'compose.first.yaml;compose.second.yaml', COMPOSE_PATH_SEPARATOR: ';',
    DEX_DOCKER_BUILD_BUILDER: 'isolated-fixture', DEX_DOCKER_BUILD_NO_CACHE: '1',
    DEX_WEB_ORIGIN: 'http://localhost:15180',
  }).completion;
  assert.equal(result.code, 0, result.stderr);
  const events = await f.events();
  for (const event of events.filter(event => event.args[0] === 'compose')) {
    assert.deepEqual(event.args.slice(1, 5), ['-f', f.firstConfig, '-f', f.secondConfig]);
  }
  assert.ok(events.find(event => event.kind === 'build-start').args.includes('isolated-fixture'));
  assert.ok(events.find(event => event.kind === 'build-start').args.includes('--no-cache'));
  assert.ok(events.find(event => event.kind === 'provision').args.includes('DEX_WEB_ORIGIN=http://localhost:15180'));
});

test('a second coordinator cannot mutate the same project through another config', async t => {
  const f = await fixture(t);
  const owner = f.launch({ FIXTURE_BUILD_DELAY: '5000', FIXTURE_INFRA_DELAY: '5000' });
  await waitFor(f, events => events.some(event => event.kind === 'infra-start'));
  const second = await f.launch({ COMPOSE_FILE: f.secondConfig }).completion;
  assert.equal(second.code, 1, second.stderr);
  assert.match(second.stderr, /already runs/);
  assert.equal((await f.events()).filter(event => event.kind === 'build-start').length, 1);
  owner.child.kill('SIGTERM');
  await owner.completion;
});
