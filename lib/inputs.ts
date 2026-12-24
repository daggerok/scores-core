/// <reference types="bun" />
/// <reference types="node" />
/// <reference lib="esnext" />
/**
 * inputs - how the item of a data repo reads the published data of another repo (pattern data-repo): the clone next to this
 * repo first, then the published site. Nothing here needs a token.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Io } from '../update-data';

export const PAGES_ORIGIN = 'https://daggerok.github.io/';

/** The waits before the second and the third try of a download that failed, in milliseconds */
export const RETRY_WAITS_MS: readonly number[] = [2000, 10000];

/**
 * A JSON input of another repo: `<siblings>/<repo>/<path>` when the clone has it (modes auto and local), else
 * `https://daggerok.github.io/<repo>/<path>` (modes auto and remote). undefined only when the file is not there: no clone file
 * in mode local, or the site answers 404. Any other answer, a timeout or a body that is not whole JSON is tried again after
 * each of `waits`, every failure is logged, and the last one throws: a failed download must never look like a missing file
 */
export async function readInput(io: Io, repo: string, path: string, waits: readonly number[] = RETRY_WAITS_MS): Promise<unknown> {
  const local = join(io.siblings, repo, ...path.split('/'));
  if (io.inputs !== 'remote' && existsSync(local)) return JSON.parse(readFileSync(local, 'utf8'));
  if (io.inputs === 'local') return undefined;
  const url = `${PAGES_ORIGIN}${repo}/${path}`;
  const tries = waits.length + 1;
  for (let n = 1; ; n += 1) {
    try {
      const res = await io.fetch(url, { signal: AbortSignal.timeout(60000) });
      if (res.status === 404) return undefined;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      io.log(`[ input ] try ${n} of ${tries} failed: ${url} : ${why}`);
      if (n >= tries) throw new Error(`could not read ${url} in ${tries} tries: ${why}`);
      await new Promise((done) => setTimeout(done, waits[n - 1]));
    }
  }
}
