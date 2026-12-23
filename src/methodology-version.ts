import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import yaml from 'js-yaml';

export interface MethodologySelection {
  methodologyVersion?: string;
  compositionContract1: boolean;
}

/** The nearest catalogue manifest owns compatibility, never per-file spec_version. */
export function readMethodologySelection(directory: string): MethodologySelection {
  let current = resolve(directory);
  for (;;) {
    const file = join(current, 'transitrix.yaml');
    if (existsSync(file)) {
      const manifest = yaml.load(readFileSync(file, 'utf8')) as Record<string, unknown> | null;
      const methodologyVersion = typeof manifest?.methodology_version === 'string' ? manifest.methodology_version : undefined;
      return {
        methodologyVersion,
        compositionContract1: manifest?.application_composition_contract === 1
          || methodologyVersion === 'application-composition-contract-1',
      };
    }
    const parent = dirname(current);
    if (parent === current) return { compositionContract1: false };
    current = parent;
  }
}

export function readMethodologyVersion(directory: string): string | undefined {
  return readMethodologySelection(directory).methodologyVersion;
}
