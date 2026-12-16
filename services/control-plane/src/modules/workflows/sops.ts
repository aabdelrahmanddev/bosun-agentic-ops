import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * The Agent SOPs that ship with the platform (`agents/sops`). A workflow version may carry its own text for an
 * SOP path; otherwise the path's file name selects the shipped SOP.
 */
export class SopLibrary {
  readonly #files: ReadonlyMap<string, string>;

  constructor(dir: string) {
    this.#files = new Map(
      readdirSync(dir)
        .filter((name) => name.endsWith('.md') || name.endsWith('.json'))
        .map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
    );
  }

  /** The SOP texts for the paths a spec names, the version's own text first. */
  resolve(paths: readonly string[], own: Readonly<Record<string, string>>): Record<string, string> {
    const result: Record<string, string> = {};
    for (const path of paths) {
      const text = own[path] ?? this.#files.get(basename(path));
      if (text !== undefined) result[path] = text;
    }
    return result;
  }

  names(): string[] {
    return [...this.#files.keys()].filter((name) => name.endsWith('.sop.md')).sort();
  }
}
