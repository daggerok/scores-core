/// <reference types="bun" />
/// <reference types="node" />
/// <reference lib="esnext" />
/**
 * commit - the data commit of a data repo (pattern data-repo, shared core scores-core): the check first, then the one way a
 * data run commits (./data-commit.ts: no change -> no commit, `chore(data): update data`, the squash of a row of data commits,
 * push with rebase and retry). A data repo calls it from its own scripts/data-commit.ts and gives its own root, so the script
 * works from any folder:
 *
 *   import { commitMain } from 'scores-core/commit';
 *   commitMain(join(__dirname, '..'), ITEM);
 *
 *   bun scripts/data-commit.ts api [--no-push] [--skip-ci] [--final]      options and env as in ./data-commit.ts
 *
 * A repo that fails the check commits nothing: the errors are printed and the exit code is 1. The same check runs again after
 * a rebase onto another run's data (`recheck`): two good runs merged line by line can disagree, then nothing is pushed.
 * ./data-commit.ts is the shared block of the 29 ETF brand repos, byte for byte: it is never edited here.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { checkRepo } from './check';
import { dataCommit, parseArgs, type DataCommitOptions } from './data-commit';

export type Commit = (options: DataCommitOptions) => unknown;

/**
 * The files of api/ whose name changed only by case since the last commit, on a case-blind disk (a Mac): git keeps the old name for
 * the new text there, so the commit would publish `Demo.json` with the key DEMO. On a case-sensitive disk (GitHub Actions) none
 */
export function caseRenames(repoRoot: string): string[] {
  const listed = spawnSync('git', ['ls-files', '-z', '--', 'api'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (listed.status !== 0 || !listed.stdout) return [];
  const onDisk = new Set(readdirSync(join(repoRoot, 'api'), { recursive: true }).map((n) => `api/${String(n)}`));
  return listed.stdout.split('\0').filter((n) => n && !onDisk.has(n) && existsSync(join(repoRoot, n)))
    .map((n) => `${n}: its name changed only by case, git on this disk would publish the new file under the old name. Restore api/ from git, the run on GitHub publishes it right`);
}

/** true = the repo passed the check and the data commit ran; false = the check failed or the commit threw (exit code 1) */
export function commitMain(repoRoot: string, item: string, argv: readonly string[] = process.argv.slice(2), env: Record<string, string | undefined> = process.env, commit: Commit = dataCommit): boolean {
  const errors = checkRepo(repoRoot, item).errors.concat(caseRenames(repoRoot));
  if (errors.length) {
    errors.forEach((e) => console.error(`ERROR ${e}`));
    console.error(`data-commit: the check failed with ${errors.length} error(s), nothing is committed`);
    process.exitCode = 1;
    return false;
  }
  try {
    commit({ ...parseArgs(argv, env), cwd: repoRoot, log: (line) => console.log(line), recheck: () => checkRepo(repoRoot, item).errors });
    return true;
  } catch (err) {
    console.error(`data-commit: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return false;
  }
}
