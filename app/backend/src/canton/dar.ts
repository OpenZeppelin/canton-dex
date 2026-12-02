import { readFile } from 'node:fs/promises';
import type { Template } from './ledger.js';

/** The manifest that the contracts build writes next to the DAR. */
interface DarManifest {
  main_package_id: string;
  packages: Record<string, { name: string }>;
}

/** Reads the manifest of the DAR at this path. */
export async function readDarManifest(darPath: string): Promise<DarManifest> {
  return JSON.parse(await readFile(darPath.replace(/\.dar$/, '.json'), 'utf8')) as DarManifest;
}

/** Finds the DAR's only package with this name. Its `template` builds IDs pinned to that package. */
export function namedPackage(manifest: DarManifest, name: string) {
  const [id, ...duplicates] = Object.keys(manifest.packages).filter((id) => manifest.packages[id]?.name === name);
  if (!id || duplicates.length) throw new Error(`Expected one ${name} package in the configured DAR`);
  return {
    id,
    template: (qualifiedName: string): Template => ({
      id: `${id}:${qualifiedName}`,
      query: `#${name}:${qualifiedName}`,
    }),
  };
}

/** Caches a successful load until restart. If the load fails, the next call tries again. */
export function cachedLoad<T>(load: () => Promise<T>): () => Promise<T> {
  let loading: Promise<T> | undefined;
  return () =>
    (loading ??= load().catch((error: unknown) => {
      loading = undefined;
      throw error;
    }));
}
