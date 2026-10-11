import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { DEX_PACKAGE_ID, FAUCET_PACKAGE_ID } from '../canton/packages.js';

const DAR_PACKAGES = new Map([
  ['canton-dex-ri-0.1.0.dar', DEX_PACKAGE_ID],
  ['canton-dex-test-faucet-0.2.0.dar', FAUCET_PACKAGE_ID],
]);
const HASH = /^[a-f0-9]{64}$/;
const MANIFEST_PATH = 'META-INF/MANIFEST.MF';
const ZIP_END = 0x06054b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_LOCAL = 0x04034b50;
const MAX_ZIP_COMMENT = 65_535;
const MAX_MANIFEST_BYTES = 1_048_576;

/** Bytes and the complete package inventory checked against one immutable generation. */
export interface PreparedDar {
  readonly file: string;
  readonly bytes: Uint8Array;
  readonly packageIds: readonly string[];
}

function object(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid DAR generation metadata');
  }
  return value as Readonly<Record<string, unknown>>;
}

function hash(value: unknown): string {
  if (typeof value !== 'string' || !HASH.test(value)) throw new Error('Invalid DAR generation hash');
  return value;
}

function packageId(path: string): string {
  const id = /(?:^|[-/])([a-f0-9]{64})\.dalf$/.exec(path)?.[1];
  if (!id) throw new Error(`Invalid DALF entry ${path}`);
  return id;
}

/** Reads only ZIP metadata and the small manifest; it never extracts a DAR onto the filesystem. */
function inventory(bytes: Buffer): { readonly mainPackageId: string; readonly packageIds: readonly string[] } {
  let end = bytes.length - 22;
  const earliest = Math.max(0, end - MAX_ZIP_COMMENT);
  while (end >= earliest) {
    if (bytes.readUInt32LE(end) === ZIP_END && end + 22 + bytes.readUInt16LE(end + 20) === bytes.length) break;
    end--;
  }
  if (end < earliest) throw new Error('DAR has no ZIP directory');
  const count = bytes.readUInt16LE(end + 10);
  const start = bytes.readUInt32LE(end + 16);
  const directoryEnd = start + bytes.readUInt32LE(end + 12);
  if (
    bytes.readUInt16LE(end + 4) !== 0 ||
    bytes.readUInt16LE(end + 6) !== 0 ||
    bytes.readUInt16LE(end + 8) !== count ||
    count === 65_535 ||
    directoryEnd !== end
  ) {
    throw new Error('Unsupported DAR ZIP directory');
  }
  const entries = new Set<string>();
  const packages = new Set<string>();
  let manifest: string | undefined;
  let offset = start;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > directoryEnd || bytes.readUInt32LE(offset) !== ZIP_CENTRAL) {
      throw new Error('Invalid DAR ZIP entry');
    }
    const nameLength = bytes.readUInt16LE(offset + 28);
    const next = offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    if (next > directoryEnd) throw new Error('Invalid DAR ZIP entry length');
    const name = bytes.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (entries.has(name)) throw new Error(`Duplicate DAR entry ${name}`);
    entries.add(name);
    if (name.endsWith('.dalf')) packages.add(packageId(name));
    if (name === MANIFEST_PATH) {
      const local = bytes.readUInt32LE(offset + 42);
      if (local + 30 > start || bytes.readUInt32LE(local) !== ZIP_LOCAL || (bytes.readUInt16LE(offset + 8) & 1) !== 0) {
        throw new Error('Invalid DAR manifest entry');
      }
      const data = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      const size = bytes.readUInt32LE(offset + 20);
      if (data + size > start || bytes.readUInt32LE(offset + 24) > MAX_MANIFEST_BYTES) {
        throw new Error('Invalid DAR manifest size');
      }
      const compressed = bytes.subarray(data, data + size);
      const method = bytes.readUInt16LE(offset + 10);
      if (method !== 0 && method !== 8) throw new Error('Unsupported DAR manifest compression');
      const expanded = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: MAX_MANIFEST_BYTES });
      if (expanded.length !== bytes.readUInt32LE(offset + 24)) throw new Error('Invalid DAR manifest length');
      manifest = expanded.toString('utf8').replace(/\r?\n /g, '');
    }
    offset = next;
  }
  if (offset !== directoryEnd || manifest === undefined) throw new Error('DAR manifest is missing');
  const mainEntries = [...manifest.matchAll(/^Main-Dalf: ([^\r\n]+)\r?$/gm)];
  const main = mainEntries[0]?.[1];
  if (mainEntries.length !== 1 || main === undefined || !entries.has(main)) {
    throw new Error('DAR manifest has no unique Main-Dalf entry');
  }
  return { mainPackageId: packageId(main), packageIds: [...packages].sort() };
}

/** Resolves `current` once and validates both DARs before bootstrap can make any upload. */
export async function loadDars(directory: string): Promise<readonly PreparedDar[]> {
  const generation = await realpath(directory);
  const parsed: unknown = JSON.parse(await readFile(join(generation, 'manifest.json'), 'utf8'));
  const manifest = object(parsed);
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.dars) || manifest.dars.length !== DAR_PACKAGES.size) {
    throw new Error('Invalid DAR generation schema');
  }
  hash(manifest.fingerprint);
  const metadata = new Map<string, Readonly<Record<string, unknown>>>();
  for (const entry of manifest.dars as unknown[]) {
    const dar = object(entry);
    if (typeof dar.file !== 'string' || !DAR_PACKAGES.has(dar.file) || metadata.has(dar.file)) {
      throw new Error('Unexpected or duplicate DAR generation entry');
    }
    metadata.set(dar.file, dar);
  }
  return Promise.all(
    [...DAR_PACKAGES].map(async ([file, expectedMain]): Promise<PreparedDar> => {
      const dar = metadata.get(file);
      if (!dar || !Array.isArray(dar.packageIds)) throw new Error(`Missing package metadata for ${file}`);
      const packages = (dar.packageIds as unknown[]).map(hash).sort();
      const bytes = await readFile(join(generation, file));
      if (createHash('sha256').update(bytes).digest('hex') !== hash(dar.sha256)) {
        throw new Error(`DAR checksum mismatch: ${file}`);
      }
      const actual = inventory(bytes);
      if (hash(dar.mainPackageId) !== expectedMain || actual.mainPackageId !== expectedMain) {
        throw new Error(`The built DAR ${file} does not contain the pinned main package ${expectedMain}`);
      }
      if (JSON.stringify(actual.packageIds) !== JSON.stringify(packages)) {
        throw new Error(`DAR package inventory mismatch: ${file}`);
      }
      return { file, bytes, packageIds: actual.packageIds };
    }),
  );
}
