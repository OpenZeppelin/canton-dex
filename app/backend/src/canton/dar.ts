import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Template } from './ledger.js';
import { requireObject, requireText } from './helpers.js';

/** The manifest that the contracts build writes next to the DAR. */
interface DarManifest {
  main_package_id: string;
  packages: Record<string, { name: string }>;
}

/** Reads the manifest of the DAR at this path. */
export async function loadDarManifest(darPath: string): Promise<DarManifest> {
  const path = darPath.replace(/\.dar$/, '.json');
  const manifest = JSON.parse(await readFile(path, 'utf8')) as DarManifest;
  if (!Object.hasOwn(requireObject(manifest.packages), requireText(manifest.main_package_id)))
    throw new Error(`DAR manifest ${path} does not list its main package`);
  return manifest;
}

/** Lists the manifests that have a matching DAR in the deployment directory. */
export async function listDarManifests(directory: string) {
  const files = new Set(await readdir(directory));
  const dars = [...files].filter((file) => file.endsWith('.dar') && files.has(file.replace(/\.dar$/, '.json')));
  return Promise.all(dars.map((file) => loadDarManifest(join(directory, file))));
}

/** Builds template IDs pinned to this package and queries using its name in the DAR. */
export function getPackageById(manifest: DarManifest, id: string) {
  const name = requireText(manifest.packages[id]?.name);
  return {
    id,
    getTemplate: (qualifiedName: string): Template => ({
      id: `${id}:${qualifiedName}`,
      query: `#${name}:${qualifiedName}`,
    }),
  };
}

/** Finds the DAR's only package with this name. */
export function requireNamedPackage(manifest: DarManifest, name: string) {
  const [id, ...duplicates] = Object.keys(manifest.packages).filter((id) => manifest.packages[id]?.name === name);
  if (!id || duplicates.length) throw new Error(`Expected one ${name} package in the configured DAR`);
  return getPackageById(manifest, id);
}
