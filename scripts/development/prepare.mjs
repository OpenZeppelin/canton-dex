#!/usr/bin/env node
/** Prepare mounted development sources while keeping each container's writable outputs private. */
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { access, chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FORMAT = 1;
const DEPENDENCY_STAMP = '.dex-prepared.json';
const SEED_STAMP = 'seed.json';
const COPY_GUARD = '.dex-prepared-copying';
const SELF = fileURLToPath(import.meta.url);
const helperHash = createHash('sha256').update(await readFile(SELF)).digest('hex');
let runtime;
let nativeCopy;

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function exists(path) {
  try { await access(path); return true; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function json(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function atomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value)}\n`);
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

function toolchain() {
  if (!runtime) {
    const npm = spawnSync('npm', ['--version'], { encoding: 'utf8' });
    if (npm.error || npm.status !== 0) throw new Error('Cannot determine the npm toolchain version');
    runtime = { node: process.version, npm: npm.stdout.trim(), platform: process.platform,
      arch: process.arch, image: process.env.DEX_TOOLCHAIN_ID ?? '', helperHash };
  }
  return runtime;
}

function environment(names = []) {
  const keys = [...new Set(['NODE_ENV', ...Object.keys(process.env).filter((name) => /^npm_config_/i.test(name)), ...names])].sort();
  return Object.fromEntries(keys.map((name) => [name, process.env[name] ?? null]));
}

/** Hash names and contents, including missing inputs and symlink targets. */
export async function fingerprintInputs(project, inputs, excluded = []) {
  const entries = [];
  const exclusions = excluded.map((path) => resolve(project, path));
  async function visit(path, name, ancestors = []) {
    if (exclusions.some((excluded) => path === excluded || path.startsWith(`${excluded}${sep}`))) return;
    let stat;
    try { stat = await lstat(path); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      entries.push([name, 'missing']); return;
    }
    if (stat.isSymbolicLink()) {
      const target = await readlink(path);
      entries.push([name, 'link', target]);
      const next = resolve(dirname(path), target);
      if (ancestors.includes(next)) throw new Error(`Cyclic input symlink: ${name}`);
      await visit(next, `${name}/target`, [...ancestors, next]);
    } else if (stat.isDirectory()) {
      entries.push([name, 'directory']);
      for (const child of (await readdir(path)).sort()) await visit(join(path, child), `${name}/${child}`, ancestors);
    } else if (stat.isFile()) {
      entries.push([name, 'file', createHash('sha256').update(await readFile(path)).digest('hex')]);
    } else throw new Error(`Unsupported preparation input: ${name}`);
  }
  for (const input of [...new Set(inputs)].sort()) {
    const path = resolve(project, input);
    await visit(path, relative(project, path).split(sep).join('/'));
  }
  return digest(entries);
}

async function dependencyInventory(root) {
  const entries = [];
  async function visit(directory, prefix = '') {
    for (const child of (await readdir(directory)).sort()) {
      if (child.startsWith('.dex-prepared')) continue;
      const path = join(directory, child);
      const name = prefix ? `${prefix}/${child}` : child;
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) entries.push([name, 'link', await readlink(path)]);
      else if (stat.isDirectory()) { entries.push([name, 'directory']); await visit(path, name); }
      else if (stat.isFile()) entries.push([name, 'file', stat.size]);
      else throw new Error(`Unsupported dependency output: ${name}`);
    }
  }
  await visit(root);
  return entries;
}

async function inventoryValid(root, inventory) {
  if (!Array.isArray(inventory)) return false;
  for (let index = 0; index < inventory.length; index += 32) {
    const valid = await Promise.all(inventory.slice(index, index + 32).map(async ([name, type, detail]) => {
      const path = resolve(root, name);
      if (!path.startsWith(`${root}${sep}`)) return false;
      let stat;
      try { stat = await lstat(path); } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      }
      if (type === 'link') return stat.isSymbolicLink() && await readlink(path) === detail;
      if (type === 'directory') return stat.isDirectory();
      return type === 'file' && stat.isFile() && stat.size === detail;
    }));
    if (!valid.every(Boolean)) return false;
  }
  return true;
}

async function phaseKey(options, inputs, context = {}, excluded = []) {
  return digest({ format: FORMAT, tools: toolchain(), env: environment(options.envKeys),
    inputs: await fingerprintInputs(options.project, inputs, excluded), context });
}

function outputPath(project, path) {
  const resolved = resolve(project, path);
  if (resolved === project || !resolved.startsWith(`${project}${sep}`)) throw new Error(`Output must be inside the project: ${path}`);
  return resolved;
}

async function clearOutput(project, output) {
  const path = outputPath(project, output);
  await mkdir(path, { recursive: true });
  if ((await lstat(path)).isSymbolicLink()) throw new Error(`Output directory must not be a symlink: ${output}`);
  for (const child of await readdir(path)) await rm(join(path, child), { recursive: true, force: true });
}

async function probesExist(project, probes) {
  for (const probe of probes) if (!(await exists(resolve(project, probe)))) return false;
  return true;
}

async function artifactDigest(project, outputs) {
  const exclusions = [];
  for (const output of outputs) {
    const path = outputPath(project, output);
    if (!(await exists(path))) return undefined;
    for (const name of await readdir(path)) if (name.startsWith('.dex-prepared')) exclusions.push(join(path, name));
  }
  return fingerprintInputs(project, outputs, exclusions);
}

function log(label, status, started, key) {
  console.log(`[prepare:${label}] ${status} ${Math.round(performance.now() - started)}ms ${key.slice(0, 12)}`);
}

async function run(command, cwd) {
  await new Promise((accept, reject) => {
    const child = spawn(command[0], command.slice(1), { cwd, env: process.env, stdio: 'inherit' });
    const terminate = (signal) => child.kill(signal);
    const interrupt = () => terminate('SIGINT');
    const stop = () => terminate('SIGTERM');
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', stop);
    function cleanup() { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', stop); }
    child.once('error', (error) => { cleanup(); reject(error); });
    child.once('exit', (code, signal) => {
      cleanup();
      if (code === 0) accept();
      else reject(new Error(`Preparation command failed (${signal ?? code}): ${command.join(' ')}`));
    });
  });
}

function seedDirectory(options, phase, key) {
  return options.seedCache ? join(options.seedCache, phase, key) : undefined;
}

async function seedExists(options, phase, key, outputs) {
  const directory = seedDirectory(options, phase, key);
  if (!directory) return false;
  const stamp = await json(join(directory, SEED_STAMP));
  if (stamp?.format !== FORMAT || stamp.key !== key || digest(stamp.outputs) !== digest(outputs)
    || !(await probesExist(join(directory, 'outputs'), outputs))) return false;
  const project = join(directory, 'outputs');
  for (const output of outputs) {
    const root = join(project, output);
    if (output === 'node_modules') {
      const dependency = await json(join(root, DEPENDENCY_STAMP));
      if (dependency?.format !== FORMAT || !(await inventoryValid(root, dependency.inventory))) return false;
    } else {
      const names = (await readdir(root)).filter((name) => name.startsWith('.dex-prepared-') && name.endsWith('.json'));
      if (names.length !== 1) return false;
      const artifact = await json(join(root, names[0]));
      if (artifact?.format !== FORMAT || artifact.outputDigest !== await artifactDigest(project, [output])) return false;
    }
  }
  return true;
}

function canCopyNatively() {
  if (nativeCopy === undefined) {
    const version = process.platform === 'linux' ? spawnSync('cp', ['--version'], { encoding: 'utf8' }) : undefined;
    nativeCopy = version?.status === 0 && version.stdout.includes('GNU coreutils');
  }
  return nativeCopy;
}

async function copyDirectory(source, target, makeWritable = false) {
  await mkdir(target, { recursive: true });
  if (canCopyNatively()) {
    // Linux named volumes contain thousands of package files; bulk copy avoids one JS round-trip per file.
    await run(['cp', '-a', '--no-preserve=ownership', '--', `${source}/.`, `${target}/`], dirname(target));
    if (makeWritable) await run(['chmod', '-R', 'u+rwX', '--', target], dirname(target));
  } else {
    for (const child of await readdir(source)) {
      await cp(join(source, child), join(target, child), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
      if (makeWritable) await makePrivateWritable(join(target, child));
    }
  }
}

async function makePrivateWritable(path) {
  const stat = await lstat(path);
  // Do not follow a linked workspace package into its live source tree.
  if (stat.isSymbolicLink()) return;
  const permissions = stat.isDirectory() ? 0o700 : 0o600;
  if ((stat.mode & permissions) !== permissions) await chmod(path, stat.mode | permissions);
  if (stat.isDirectory()) for (const child of await readdir(path)) await makePrivateWritable(join(path, child));
}

async function hydrateSeed(options, phase, key, outputs, validate) {
  if (!(await seedExists(options, phase, key, outputs))) return false;
  const directory = seedDirectory(options, phase, key);
  for (const output of outputs) {
    await clearOutput(options.project, output);
    const target = outputPath(options.project, output);
    // Native bulk copy may copy success stamps before payload files. A persistent guard makes
    // such stamps unusable after interruption; only a completely materialized copy removes it.
    await writeFile(join(target, COPY_GUARD), 'copying\n');
    await copyDirectory(join(directory, 'outputs', output), target, true);
  }
  for (const output of outputs) await rm(join(outputPath(options.project, output), COPY_GUARD), { force: true });
  if (await validate()) return true;
  // Incomplete/corrupt seed outputs must not turn into a successful local preparation.
  for (const output of outputs) await clearOutput(options.project, output);
  console.log(`[prepare:${options.label}] rejected incomplete seed ${key.slice(0, 12)}`);
  return false;
}

async function publishSeed(options, phase, key, outputs) {
  if (!options.seedCache) throw new Error('Seed publication requires --seed-cache');
  const started = performance.now();
  if (await seedExists(options, phase, key, outputs)) { log(`${options.label}:seed`, 'hit', started, key); return; }
  const parent = join(options.seedCache, phase);
  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(join(parent, '.pending-'));
  try {
    for (const output of outputs) await copyDirectory(outputPath(options.project, output), join(temporary, 'outputs', output));
    await atomicJson(join(temporary, SEED_STAMP), { format: FORMAT, key, outputs });
    for (;;) {
      try { await rename(temporary, seedDirectory(options, phase, key)); break; } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        if (await seedExists(options, phase, key, outputs)) break;
        // Only the publisher can replace an invalid snapshot; consumers never mutate the cache.
        const rejected = join(parent, `.rejected-${key}-${randomUUID()}`);
        try { await rename(seedDirectory(options, phase, key), rejected); } catch (moved) {
          if (moved.code === 'ENOENT') continue;
          throw moved;
        }
        await rm(rejected, { recursive: true, force: true });
      }
    }
    log(`${options.label}:seed`, 'published', started, key);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

async function dependencyState(options) {
  const inputs = ['package.json', 'package-lock.json', '.npmrc', ...options.inputs];
  const key = await phaseKey(options, inputs, { phase: 'dependencies', command: ['npm', 'ci', '--no-audit', '--no-fund'] });
  const pkg = await json(join(options.project, 'package.json'));
  if (!pkg) throw new Error(`Missing or invalid package.json in ${options.project}`);
  const omitDev = process.env.NODE_ENV === 'production' || (process.env.npm_config_omit ?? '').split(/[,\s]+/).includes('dev');
  const dependencies = { ...pkg.dependencies, ...(omitDev ? {} : pkg.devDependencies) };
  const probes = [...Object.keys(dependencies).map((name) => `node_modules/${name}/package.json`), ...options.probes];
  const stampPath = join(options.project, 'node_modules', DEPENDENCY_STAMP);
  const valid = async (verifyInventory = false) => {
    const stamp = await json(stampPath);
    return stamp?.format === FORMAT && stamp.key === key
      && !(await exists(join(options.project, 'node_modules', COPY_GUARD))) && await probesExist(options.project, probes)
      && (!verifyInventory || await inventoryValid(join(options.project, 'node_modules'), stamp.inventory));
  };
  return { inputs, key, probes, stampPath, valid };
}

export async function prepareDependencies(options, publish = false) {
  const started = performance.now();
  const state = await dependencyState(options);
  if (await state.valid(publish)) log(options.label, 'hit', started, state.key);
  else if (await hydrateSeed(options, 'dependencies', state.key, ['node_modules'], () => state.valid(true))) log(options.label, 'seed', started, state.key);
  else {
    await rm(state.stampPath, { force: true });
    log(options.label, 'miss', started, state.key);
    await run(['npm', 'ci', '--no-audit', '--no-fund'], options.project);
    if (!(await probesExist(options.project, state.probes))) throw new Error(`Dependency installation lacks required modules: ${options.label}`);
    if ((await dependencyState(options)).key !== state.key) throw new Error('Dependency inputs changed during preparation; retry with stable sources');
    await atomicJson(state.stampPath, { format: FORMAT, key: state.key, inventory: await dependencyInventory(join(options.project, 'node_modules')) });
    log(options.label, 'ready', started, state.key);
  }
  // Recheck every path: manifests may also change during a large seed materialization.
  if ((await dependencyState(options)).key !== state.key) {
    await rm(state.stampPath, { force: true });
    throw new Error('Dependency inputs changed during preparation; retry with stable sources');
  }
  if (publish) await publishSeed(options, 'dependencies', state.key, ['node_modules']);
  return state.key;
}

async function artifactState(options) {
  if (!options.outputs.length || !options.command.length) throw new Error('Artifact requires --output and a command after --');
  const key = await phaseKey(options, options.inputs, { phase: 'artifact', command: options.command, context: options.context ?? {} }, options.excluded);
  const stampPath = join(outputPath(options.project, options.outputs[0]), `.dex-prepared-${options.label}.json`);
  const valid = async () => {
    const stamp = await json(stampPath);
    return stamp?.key === key && !(await exists(join(outputPath(options.project, options.outputs[0]), COPY_GUARD)))
      && await probesExist(options.project, options.probes)
      && stamp.outputDigest === await artifactDigest(options.project, options.outputs);
  };
  return { key, stampPath, valid };
}

export async function prepareArtifact(options) {
  const started = performance.now();
  const state = await artifactState(options);
  if (await state.valid()) { log(options.label, 'hit', started, state.key); return state.key; }
  log(options.label, 'miss', started, state.key);
  for (const output of options.outputs) await clearOutput(options.project, output);
  await run(options.command, options.project);
  if (!(await probesExist(options.project, options.probes))) throw new Error(`Preparation lacks required outputs: ${options.label}`);
  if ((await artifactState(options)).key !== state.key) throw new Error('Artifact inputs changed during preparation; retry with stable sources');
  await atomicJson(state.stampPath, { format: FORMAT, key: state.key, outputDigest: await artifactDigest(options.project, options.outputs) });
  log(options.label, 'ready', started, state.key);
  return state.key;
}

async function backendState(options) {
  const dependencies = { ...options, label: 'backend-dependencies', inputs: [], probes: ['node_modules/typescript/bin/tsc'] };
  const dependency = await dependencyState(dependencies);
  const generate = { ...options, label: 'backend-generate', inputs: ['src/canton/ledger-api/openapi.yaml'],
    outputs: ['src/canton/generated'], probes: ['src/canton/generated/ledger-api.ts'], command: ['npm', 'run', 'generate'],
    context: { dependencyKey: dependency.key }, excluded: [] };
  const generation = await artifactState(generate);
  // This is package.json's current build after its separately cached generate step.
  // A change to that build pipeline must update this command as well.
  const compile = { ...options, label: 'backend-compile', inputs: ['src', 'tsconfig.json', 'tsconfig.build.json'],
    outputs: ['dist'], probes: ['dist/main.js', 'dist/bootstrap/main.js'],
    command: [process.execPath, 'node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'],
    context: { dependencyKey: dependency.key, generationKey: generation.key }, excluded: ['src/canton/generated'] };
  const compilation = await artifactState(compile);
  return { dependencies, dependency, generate, generation, compile, compilation };
}

async function readPackageIds(source) {
  try { return await readFile(source, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Generated contract package IDs are missing: ${source}; complete contract-runtime-builder before preparing the backend`);
    }
    throw error;
  }
}

async function syncPackageIds(project) {
  const source = process.env.DEX_PACKAGE_IDS_FILE;
  if (!source) return undefined;
  const started = performance.now();
  const content = await readPackageIds(source);
  const target = join(project, 'src/canton/package-ids.generated.ts');
  const key = digest(content);
  let previous;
  try { previous = await readFile(target, 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (previous === content) log('backend-package-ids', 'hit', started, key);
  else {
    // This ignored source has the same lifecycle as the local contract build's generated IDs.
    // Unique temporary names also permit multiple consumers to synchronize the same bytes.
    await mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, content);
      await rename(temporary, target);
    } finally { await rm(temporary, { force: true }); }
    log('backend-package-ids', 'synchronized', started, key);
  }
  return { source, target, content };
}

export async function prepareBackend(options, publish = false) {
  const started = performance.now();
  // Compose waits for the runtime DAR builder; dependency-only preparation can run in parallel.
  // Synchronize before computing cache keys so old compiled package IDs cannot qualify as a hit.
  const packageIds = await syncPackageIds(options.project);
  const state = await backendState(options);
  // Dependency snapshots are shared between source revisions; do not duplicate them in every build seed.
  await prepareDependencies(state.dependencies, publish);
  const outputs = ['src/canton/generated', 'dist'];
  const valid = async () => await state.generation.valid() && await state.compilation.valid();
  if (!(await valid()) && await hydrateSeed(options, 'backend', state.compilation.key, outputs, valid)) {
    log('backend', 'seed', started, state.compilation.key);
  }
  await prepareArtifact(state.generate);
  await prepareArtifact(state.compile);
  if (packageIds) {
    let currentIds;
    let localIds;
    try {
      currentIds = await readPackageIds(packageIds.source);
      localIds = await readFile(packageIds.target, 'utf8');
    } catch (error) {
      await rm(state.compilation.stampPath, { force: true });
      throw error;
    }
    if (currentIds !== packageIds.content || localIds !== packageIds.content) {
      await rm(state.compilation.stampPath, { force: true });
      throw new Error('Contract package IDs changed during preparation; retry after the runtime DAR build completes');
    }
  }
  const current = await backendState(options);
  if (current.compilation.key !== state.compilation.key) {
    await rm(current.compilation.stampPath, { force: true });
    throw new Error('Backend inputs changed during preparation; retry with stable sources');
  }
  if (publish) await publishSeed(options, 'backend', state.compilation.key, outputs);
}

function argumentsFor(args) {
  const mode = args.shift();
  const options = { project: process.cwd(), label: '', inputs: [], outputs: [], probes: [], envKeys: [], excluded: [], command: [] };
  const flags = { '--project': 'project', '--label': 'label', '--input': 'inputs', '--output': 'outputs',
    '--probe': 'probes', '--env': 'envKeys', '--seed-cache': 'seedCache' };
  while (args.length) {
    const flag = args.shift();
    if (flag === '--') { options.command = args; break; }
    const field = flags[flag];
    const value = args.shift();
    if (!field || !value) throw new Error(`Unknown or incomplete preparation option: ${flag}`);
    if (Array.isArray(options[field])) options[field].push(value); else options[field] = value;
  }
  options.project = resolve(options.project);
  if (options.seedCache) options.seedCache = resolve(options.seedCache);
  if (!options.label) options.label = mode?.startsWith('backend') ? 'backend' : 'dependencies';
  if (!/^[a-zA-Z0-9_-]+$/.test(options.label)) throw new Error('Preparation label must contain only letters, digits, hyphens and underscores');
  return { mode, options };
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  try {
    const { mode, options } = argumentsFor(process.argv.slice(2));
    if (mode === 'dependencies' || mode === 'dependencies-seed') await prepareDependencies(options, mode.endsWith('-seed'));
    else if (mode === 'artifact') await prepareArtifact(options);
    else if (mode === 'backend' || mode === 'backend-seed') await prepareBackend(options, mode.endsWith('-seed'));
    else throw new Error('Use dependencies, dependencies-seed, artifact, backend or backend-seed');
  } catch (error) { console.error(`[prepare] ${error.message}`); process.exitCode = 1; }
}
