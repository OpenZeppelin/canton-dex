import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDars } from '../../../src/bootstrap/dars.js';
import { DEX_PACKAGE_ID, FAUCET_PACKAGE_ID } from '../../../src/canton/packages.js';

const DEX_FILE = 'canton-dex-ri-0.1.0.dar';
const FAUCET_FILE = 'canton-dex-test-faucet-0.1.0.dar';
const DEPENDENCY = 'a'.repeat(64);
const FINGERPRINT = 'b'.repeat(64);
const directories: string[] = [];

/** A real ZIP with a compressed, folded manifest and stored DALF payloads. */
function zip(mainPackage: string): Buffer {
  const main = `package-${mainPackage}/package-${mainPackage}.dalf`;
  const folded = `${main.slice(0, 63)}\r\n ${main.slice(63)}`;
  const entries = [
    {
      name: 'META-INF/MANIFEST.MF',
      bytes: Buffer.from(`Manifest-Version: 1.0\r\nMain-Dalf: ${folded}\r\n`),
      compressed: true,
    },
    { name: main, bytes: Buffer.from('main DALF'), compressed: false },
    { name: `dependency-${DEPENDENCY}.dalf`, bytes: Buffer.from('dependency DALF'), compressed: false },
  ];
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = entry.compressed ? deflateRawSync(entry.bytes) : entry.bytes;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.compressed ? 8 : 0, 8);
    local.writeUInt32LE(crc32(entry.bytes), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(entry.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(entry.compressed ? 8 : 0, 10);
    directory.writeUInt32LE(crc32(entry.bytes), 16);
    directory.writeUInt32LE(data.length, 20);
    directory.writeUInt32LE(entry.bytes.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

interface DarMetadata {
  file: string;
  sha256: string;
  mainPackageId: string;
  packageIds: string[];
}

async function fixture(dexMain = DEX_PACKAGE_ID) {
  const root = await mkdtemp(join(tmpdir(), 'dex-dars-'));
  directories.push(root);
  const generation = join(root, 'generation');
  await mkdir(generation);
  const metadata: DarMetadata[] = [];
  for (const [file, mainPackageId] of [
    [DEX_FILE, dexMain],
    [FAUCET_FILE, FAUCET_PACKAGE_ID],
  ] as const) {
    const bytes = zip(mainPackageId);
    await writeFile(join(generation, file), bytes);
    metadata.push({
      file,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      mainPackageId,
      packageIds: [mainPackageId, DEPENDENCY],
    });
  }
  const publish = () =>
    writeFile(
      join(generation, 'manifest.json'),
      JSON.stringify({ schemaVersion: 1, fingerprint: FINGERPRINT, dars: metadata }),
    );
  await publish();
  await symlink('generation', join(root, 'current'));
  return { root, generation, metadata, publish };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('bootstrap DAR generation', () => {
  it('checks folded Main-Dalf, bytes and all packages, retaining one generation after current changes', async () => {
    const { root, generation } = await fixture();
    const dars = await loadDars(join(root, 'current'));
    expect(dars.map((dar) => dar.file)).toEqual([DEX_FILE, FAUCET_FILE]);
    expect(dars[0]?.packageIds).toEqual([DEX_PACKAGE_ID, DEPENDENCY].sort());
    expect(Buffer.from(dars[0]?.bytes ?? [])).toEqual(await readFile(join(generation, DEX_FILE)));
    await unlink(join(root, 'current'));
    await symlink('not-built', join(root, 'current'));
    expect(Buffer.from(dars[1]?.bytes ?? [])).toEqual(await readFile(join(generation, FAUCET_FILE)));
  });

  it('rejects corruption in either DAR before returning any uploads', async () => {
    const { root, generation } = await fixture();
    await writeFile(join(generation, FAUCET_FILE), 'partial DAR');
    await expect(loadDars(join(root, 'current'))).rejects.toThrow(`DAR checksum mismatch: ${FAUCET_FILE}`);
  });

  it('checks actual Main-Dalf against the backend pin, even with matching checksum and forged metadata', async () => {
    const { root, metadata, publish } = await fixture(DEPENDENCY);
    const dex = metadata.find((dar) => dar.file === DEX_FILE);
    if (!dex) throw new Error('Missing test DAR');
    dex.mainPackageId = DEX_PACKAGE_ID;
    dex.packageIds = [DEX_PACKAGE_ID, DEPENDENCY];
    await publish();
    await expect(loadDars(join(root, 'current'))).rejects.toThrow('does not contain the pinned main package');
  });

  it('rejects a manifest omitting a dependency, even if both main package pins match', async () => {
    const { root, metadata, publish } = await fixture();
    const faucet = metadata.find((dar) => dar.file === FAUCET_FILE);
    if (!faucet) throw new Error('Missing test DAR');
    faucet.packageIds = [FAUCET_PACKAGE_ID];
    await publish();
    await expect(loadDars(join(root, 'current'))).rejects.toThrow(`DAR package inventory mismatch: ${FAUCET_FILE}`);
  });

  it('rejects unexpected generation entries instead of following a metadata path', async () => {
    const { root, metadata, publish } = await fixture();
    const dex = metadata.find((dar) => dar.file === DEX_FILE);
    if (!dex) throw new Error('Missing test DAR');
    dex.file = '../outside.dar';
    await publish();
    await expect(loadDars(join(root, 'current'))).rejects.toThrow('Unexpected or duplicate DAR generation entry');
  });

  it('rejects unsupported or partial ZIP files even when their checksum matches', async () => {
    const { root, generation, metadata, publish } = await fixture();
    const bytes = Buffer.from('partial');
    const dex = metadata.find((dar) => dar.file === DEX_FILE);
    if (!dex) throw new Error('Missing test DAR');
    dex.sha256 = createHash('sha256').update(bytes).digest('hex');
    await writeFile(join(generation, DEX_FILE), bytes);
    await publish();
    await expect(loadDars(join(root, 'current'))).rejects.toThrow('DAR has no ZIP directory');
  });
});
