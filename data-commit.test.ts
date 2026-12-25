/// <reference types="bun" />
/// <reference types="node" />
// Tests of the shared data-commit block (gate A of plan data-update-schedule section 11).
// run: bun test ./data-commit.test.ts (from etf-std). The integration part builds throwaway git repos in its own temp
// folder (created here, removed in afterAll), never touches a real repo or the network.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  canonicalJson, dataCommit, isDataSubject, isOn, isVolatileKey, messageArgs, parseArgs, parseSquashAfter, sameData,
  heldTickers, scanDepth, squashDecision, squashSubject, tipRun, type DataCommitOptions,
} from './data-commit';

const bytes = (s: string) => new Uint8Array(Buffer.from(s));

describe('no-op rule', () => {
  test('our clock fields are volatile, issuer and market dates are data', () => {
    for (const k of ['generatedAt', 'catalogReadAt', 'savedAt', 'fetchedAt', 'checkedAt', 'readAt', 'builtAt', 'holdingsReadAt']) expect(isVolatileKey(k)).toBe(true);
    for (const k of ['asOf', 'asOfDate', 'performanceAsOf', 'priceReturnsAsOf', 'benchmarkAsOf', 'ttmAsOf', 'Date', 'exDate', 'payDate', 'createdAt', 'updatedAt']) expect(isVolatileKey(k)).toBe(false);
    expect(isVolatileKey('lastRun', ['lastRun'])).toBe(true);
  });

  test('canonical form drops the clock at any depth and sorts object keys, arrays keep their order', () => {
    const a = { b: 1, generatedAt: 'x', funds: [{ t: 'A', savedAt: 1, m: { asOf: '2026-12-01', catalogReadAt: 'y' } }, { t: 'B' }] };
    const b = { funds: [{ m: { asOf: '2026-12-01' }, t: 'A' }, { t: 'B' }], b: 1, generatedAt: 'z' };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson({ l: [1, 2] })).not.toBe(canonicalJson({ l: [2, 1] }));
    expect(canonicalJson({ a: 1, lastRun: 1 }, ['lastRun'])).toBe(canonicalJson({ a: 1 }));
  });

  test('sameData: JSON by canonical form, a new asOf is a change, other files by bytes', () => {
    expect(sameData('api/x/index.json', bytes('{"a":1,"generatedAt":"1"}'), bytes('{\n  "generatedAt": "2",\n  "a": 1\n}'))).toBe(true);
    expect(sameData('api/x/index.json', bytes('{"a":1,"asOf":"2026-12-01"}'), bytes('{"a":1,"asOf":"2026-12-02"}'))).toBe(false);
    expect(sameData('api/x/index.json', bytes('{"a":1}'), bytes('{"a":2}'))).toBe(false);
    expect(sameData('api/x/h.csv', bytes('a,b\n1,2\n'), bytes('a,b\n1,2\n'))).toBe(true);
    expect(sameData('api/x/h.csv', bytes('{"a":1,"generatedAt":"1"}'), bytes('{"a":1,"generatedAt":"2"}'))).toBe(false);
    expect(sameData('api/x/broken.json', bytes('{"a":1'), bytes('{"a":1 '))).toBe(false);
  });
});

describe('squash rule and message', () => {
  test('tipRun counts data commits from the tip down to the first other commit; old subjects count', () => {
    expect(isDataSubject('chore(data): refresh AAM ETF feed')).toBe(true);
    expect(isDataSubject('feat(x): chore(data): in the middle')).toBe(false);
    expect(tipRun([])).toBe(0);
    expect(tipRun(['feat: x', 'chore(data): a'])).toBe(0);
    expect(tipRun(['chore(data): a', 'chore(data): b', 'fix: y', 'chore(data): c'])).toBe(2);
  });

  test('squash at the limit, or on a final run with 2 or more; never with SQUASH_AFTER=0', () => {
    expect(squashDecision({ run: 9, after: 10, final: false }).squash).toBe(false);
    expect(squashDecision({ run: 10, after: 10, final: false }).squash).toBe(true);
    expect(squashDecision({ run: 2, after: 10, final: true }).squash).toBe(true);
    expect(squashDecision({ run: 1, after: 10, final: true }).squash).toBe(false);
    expect(squashDecision({ run: 500, after: 0, final: true }).squash).toBe(false);
  });

  test('one subject everywhere, [skip ci] only in the body, strict SQUASH_AFTER, arguments', () => {
    expect(messageArgs('chore(data): update data', false)).toEqual(['-m', 'chore(data): update data']);
    expect(messageArgs('chore(data): update data', true)).toEqual(['-m', 'chore(data): update data', '-m', '[skip ci]']);
    expect(squashSubject(12)).toBe('chore(data): update data (squash of 12)');
    expect(isDataSubject(squashSubject(3))).toBe(true);
    expect([parseSquashAfter(undefined), parseSquashAfter(' '), parseSquashAfter('0'), parseSquashAfter('25')]).toEqual([10, 10, 0, 25]);
    expect(() => parseSquashAfter('-1')).toThrow('SQUASH_AFTER');
    expect(() => parseSquashAfter('1.5')).toThrow('SQUASH_AFTER');
    expect([isOn('true'), isOn('1'), isOn('false'), isOn(undefined)]).toEqual([true, true, false, false]);
    expect([scanDepth(10), scanDepth(100)]).toEqual([200, 300]);
    const p = parseArgs(['api/aam', '--skip-ci', '--volatile', 'a,b', '--no-push', 'api/x'], { SQUASH_AFTER: '5', FINAL: 'true', GITHUB_REF_NAME: 'main', DRY_RUN: '1' });
    expect([p.paths, p.volatile, p.skipCi, p.push, p.final, p.after, p.branch, p.remote, p.dryRun]).toEqual([['api/aam', 'api/x'], ['a', 'b'], true, false, true, 5, 'main', 'origin', true]);
    expect(() => parseArgs(['--force'], {})).toThrow('unknown option');
  });
});

// ---- the real thing: a bare remote, a seed that writes the history, and clones like CI (shallow) and the owner (full) ----

const root = mkdtempSync(join(tmpdir(), 'data-commit-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(cwd: string, file: string, text: string): void {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), text);
}

function commit(cwd: string, file: string, text: string, subject: string): void {
  write(cwd, file, text);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', subject);
}

const feed = (n: number, stamp = 'a') => JSON.stringify({ generatedAt: stamp, funds: [{ ticker: 'X', value: n }] }, null, 2);

/** A bare remote with `subjects` (oldest first) on main; data commits change api/f/index.json. */
function scene(name: string, subjects: string[], depth = 0): { remote: string; seed: string; clone: string } {
  const remote = join(root, `${name}-remote.git`);
  const seed = join(root, `${name}-seed`);
  const clone = join(root, `${name}-clone`);
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(remote, 'config', 'uploadpack.allowFilter', 'true');
  git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(root, 'init', '-q', '-b', 'main', seed);
  git(seed, 'remote', 'add', 'origin', remote);
  subjects.forEach((s, i) => (isDataSubject(s) ? commit(seed, 'api/f/index.json', feed(i), s) : commit(seed, `src/code-${i}.ts`, `${i}`, s)));
  git(seed, 'push', '-q', 'origin', 'main');
  if (depth) git(root, 'clone', '-q', `--depth=${depth}`, `file://${remote}`, clone);
  else git(root, 'clone', '-q', remote, clone);
  return { remote, seed, clone };
}

const run = (clone: string, over: Partial<DataCommitOptions> = {}) => {
  const lines: string[] = [];
  const prev = { ...process.env };
  Object.assign(process.env, GIT_ENV);
  try {
    const result = dataCommit({ cwd: clone, paths: ['api/f'], volatile: [], after: 10, final: false, branch: 'main', remote: 'origin', dryRun: false, push: true, skipCi: false, log: (l) => lines.push(l), ...over });
    return { ...result, lines };
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
  }
};

const subjectsOf = (repo: string) => git(repo, 'log', '--format=%s', 'main').split('\n');
const data = (n: number) => Array.from({ length: n }, (_, i) => `chore(data): old ${i + 1}`);

describe('dataCommit on a throwaway repo', () => {
  test('a file that differs only in our clock goes back to HEAD: no data change, no commit', () => {
    const s = scene('noop', ['feat: code', 'chore(data): 1']);
    const tip = git(s.remote, 'rev-parse', 'main');
    const committed = readFileSync(join(s.clone, 'api/f/index.json'), 'utf8');
    write(s.clone, 'api/f/index.json', JSON.stringify({ funds: [{ value: 1, ticker: 'X' }], generatedAt: 'later' }));
    const r = run(s.clone);
    expect(r.state).toBe('no-change');
    expect(r.lines).toContain('no data change');
    expect(r.putBack).toEqual(['api/f/index.json']);
    expect(readFileSync(join(s.clone, 'api/f/index.json'), 'utf8')).toBe(committed);
    expect(git(s.clone, 'status', '--porcelain')).toBe('');
    expect(git(s.remote, 'rev-parse', 'main')).toBe(tip);
  });

  test('only the really changed files are committed; new files count; dry run writes nothing', () => {
    const s = scene('mixed', ['feat: code', 'chore(data): 1']);
    write(s.clone, 'api/f/index.json', feed(1, 'later'));
    write(s.clone, 'api/f/funds/Y.json', '{"value":2}');
    write(s.clone, 'src/other.ts', 'not data');
    const dry = run(s.clone, { dryRun: true });
    expect(dry.state).toBe('dry-run');
    expect(dry.changed).toEqual(['api/f/funds/Y.json']);
    expect(git(s.clone, 'status', '--porcelain', '--', 'api/f/index.json')).not.toBe('');
    const r = run(s.clone);
    expect(r.state).toBe('pushed');
    expect(r.putBack).toEqual(['api/f/index.json']);
    expect(subjectsOf(s.remote)[0]).toBe('chore(data): update data');
    expect(git(s.remote, 'show', '--name-only', '--format=', 'main')).toBe('api/f/funds/Y.json');
    expect(git(s.clone, 'status', '--porcelain')).toBe('?? src/other.ts');
    // a named path that does not exist is left out, a path named twice counts once
    write(s.clone, 'api/f/funds/Y.json', '{"value":3}');
    const more = run(s.clone, { paths: ['api/missing', 'api/f', 'api/f'] });
    expect([more.state, more.changed]).toEqual(['pushed', ['api/f/funds/Y.json']]);
    expect(run(s.clone, { paths: ['api/missing'] }).state).toBe('no-change');
  });

  test('10 data commits at the tip become 1, the new commit goes on top; code below keeps its hash, data are the same', () => {
    const s = scene('ten', ['feat: code', ...data(10)], 1);
    const codeBefore = git(s.remote, 'rev-parse', 'main~10');
    const treeBefore = git(s.remote, 'rev-parse', 'main^{tree}');
    write(s.clone, 'api/f/index.json', feed(99));
    const r = run(s.clone, { skipCi: true });
    expect(r.squashed).toBe(true);
    expect(r.squashCount).toBe(10);
    expect(subjectsOf(s.remote)).toEqual(['chore(data): update data', 'chore(data): update data (squash of 10)', 'feat: code']);
    expect(git(s.remote, 'log', '-1', '--format=%b', 'main')).toBe('[skip ci]');
    expect(git(s.remote, 'rev-parse', 'main~2')).toBe(codeBefore);
    expect(git(s.remote, 'rev-parse', 'main~1^{tree}')).toBe(treeBefore);
    expect(JSON.parse(git(s.remote, 'show', 'main:api/f/index.json')).funds[0].value).toBe(99);
    expect(git(s.clone, 'rev-parse', 'HEAD')).toBe(git(s.remote, 'rev-parse', 'main'));
    // next run: 2 data commits at the tip, below the limit
    write(s.clone, 'api/f/index.json', feed(100));
    expect(run(s.clone).squashed).toBe(false);
  });

  test('a manual commit inside the row is never rewritten', () => {
    const s = scene('manual', ['feat: code', ...data(4), 'fix: manual', ...data(10)]);
    const manual = git(s.remote, 'rev-parse', 'main~10');
    write(s.clone, 'api/f/index.json', feed(99));
    const r = run(s.clone);
    expect(r.squashCount).toBe(10);
    expect(subjectsOf(s.remote).slice(0, 4)).toEqual(['chore(data): update data', 'chore(data): update data (squash of 10)', 'fix: manual', 'chore(data): old 4']);
    expect(git(s.remote, 'rev-parse', 'main~2')).toBe(manual);
    // 9 above a manual commit: below the limit, nothing rewritten
    const t = scene('manual9', ['feat: code', ...data(4), 'fix: manual', ...data(9)]);
    const before = git(t.remote, 'rev-parse', 'main');
    write(t.clone, 'api/f/index.json', feed(99));
    expect(run(t.clone).squashed).toBe(false);
    expect(git(t.remote, 'rev-parse', 'main~1')).toBe(before);
  });

  test('a remote that moved refuses the squash push and loses nothing: the data commit lands on the new tip', () => {
    const s = scene('moved', ['feat: code', ...data(10)], 1);
    const lease = git(s.remote, 'rev-parse', 'main');
    write(s.clone, 'api/f/index.json', feed(99));
    // somebody merges between the look at the tip and the push
    const r = run(s.clone, { beforePush: (attempt) => { if (attempt > 1) return; commit(s.seed, 'src/merged.ts', 'x', 'feat: merged meanwhile'); git(s.seed, 'push', '-q', 'origin', 'main'); } });
    expect(r.state).toBe('pushed');
    expect(r.squashed).toBe(false);
    expect(r.lines.some((l) => l.includes('push refused'))).toBe(true);
    expect(subjectsOf(s.remote).slice(0, 3)).toEqual(['chore(data): update data', 'feat: merged meanwhile', 'chore(data): old 10']);
    expect(git(s.remote, 'rev-parse', 'main~2')).toBe(lease);
    expect(JSON.parse(git(s.remote, 'show', 'main:api/f/index.json')).funds[0].value).toBe(99);
  });

  test('a remote that moved before the look: no squash, rebase and push; wrong branch and --no-push', () => {
    const s = scene('behind', ['feat: code', ...data(10)]);
    commit(s.seed, 'src/merged.ts', 'x', 'feat: merged before');
    git(s.seed, 'push', '-q', 'origin', 'main');
    write(s.clone, 'api/f/index.json', feed(99));
    const r = run(s.clone);
    expect(r.squashed).toBe(false);
    expect(r.squashWhy).toContain('local HEAD');
    expect(subjectsOf(s.remote).slice(0, 2)).toEqual(['chore(data): update data', 'feat: merged before']);
    write(s.clone, 'api/f/index.json', feed(100));
    const local = run(s.clone, { push: false });
    expect(local.state).toBe('committed');
    expect(git(s.remote, 'rev-parse', 'main')).not.toBe(local.commit);
    git(s.clone, 'switch', '-q', '-c', 'feature');
    write(s.clone, 'api/f/index.json', feed(101));
    expect(() => run(s.clone)).toThrow("not main");
  });

  // ---- another run rewrote main (SC-3, G-5): x and y are far apart, so the two runs never conflict by themselves ----

  const xy = (x: number, y: number) => JSON.stringify({ x, gap: Array.from({ length: 12 }, (_, i) => i), y }, null, 2);
  const at = (repo: string, file: string) => git(repo, 'show', `main:${file}`);

  /** code v1 and data x = 1..n on main, then a clone of it (depth 0 = full) */
  const rows = (name: string, n: number, depth: number) => {
    const s = scene(name, ['feat: code']);
    commit(s.seed, 'src/app.ts', 'v1', 'feat: app v1');
    for (let i = 1; i <= n; i++) commit(s.seed, 'api/f/index.json', xy(i, 0), `chore(data): old ${i}`);
    git(s.seed, 'push', '-q', 'origin', 'main');
    rmSync(s.clone, { recursive: true, force: true });
    git(root, 'clone', '-q', ...(depth ? [`--depth=${depth}`] : []), `file://${s.remote}`, s.clone);
    return s;
  };
  /** the other run: folds the `n` data commits at the tip, publishes x on top, then a pull request changes the code */
  const squashAndMerge = (seed: string, n: number, x: number, code: string) => {
    git(seed, 'reset', '-q', '--soft', `HEAD~${n}`);
    git(seed, 'commit', '-q', '-m', squashSubject(n));
    commit(seed, 'api/f/index.json', xy(x, 0), 'chore(data): update data');
    commit(seed, 'src/app.ts', code, `feat: app ${code}`);
    git(seed, 'push', '-q', '--force', 'origin', 'main');
  };

  for (const depth of [0, 1, 2]) {
    test(`main was squashed by another run, ${depth ? `clone of depth ${depth}` : 'full clone'}: its new data and the merged code stay, only our commit is replayed`, () => {
      const s = rows(`squashed-${depth}`, 5, depth);
      write(s.clone, 'api/f/index.json', xy(5, 7));
      squashAndMerge(s.seed, 5, 11, 'v2');
      const r = run(s.clone);
      expect(r.state).toBe('pushed');
      expect(JSON.parse(at(s.remote, 'api/f/index.json'))).toMatchObject({ x: 11, y: 7 });
      expect(at(s.remote, 'src/app.ts')).toBe('v2');
      expect(subjectsOf(s.remote).slice(0, 4)).toEqual(['chore(data): update data', 'feat: app v2', 'chore(data): update data', squashSubject(5)]);
    });

    test(`main moved without a squash, ${depth ? `clone of depth ${depth}` : 'full clone'}: same result`, () => {
      const s = rows(`plain-${depth}`, 5, depth);
      write(s.clone, 'api/f/index.json', xy(5, 7));
      commit(s.seed, 'api/f/index.json', xy(11, 0), 'chore(data): update data');
      commit(s.seed, 'src/app.ts', 'v2', 'feat: app v2');
      git(s.seed, 'push', '-q', 'origin', 'main');
      run(s.clone);
      expect(JSON.parse(at(s.remote, 'api/f/index.json'))).toMatchObject({ x: 11, y: 7 });
      expect(at(s.remote, 'src/app.ts')).toBe('v2');
      expect(subjectsOf(s.remote).length).toBe(10); // 2 code, 5 old, the other run, v2, ours
    });

    test(`two refused pushes in a row, main squashed before each, ${depth ? `clone of depth ${depth}` : 'full clone'}: the second rebase starts from the first one's tip`, () => {
      const s = rows(`twice-${depth}`, 5, depth);
      write(s.clone, 'api/f/index.json', xy(5, 7));
      const r = run(s.clone, {
        beforePush: (attempt) => {
          if (attempt === 1) squashAndMerge(s.seed, 5, 11, 'v2');
          // the tip we rebased onto is rewritten as well (the squash, the data and v2 become one commit)
          if (attempt === 2) squashAndMerge(s.seed, 3, 12, 'v3');
        },
      });
      expect(r.state).toBe('pushed');
      expect(r.lines.filter((l) => l.startsWith('push rejected')).length).toBe(2);
      expect(JSON.parse(at(s.remote, 'api/f/index.json'))).toMatchObject({ x: 12, y: 7 });
      expect(at(s.remote, 'src/app.ts')).toBe('v3');
      expect(subjectsOf(s.remote).slice(0, 4)).toEqual(['chore(data): update data', 'feat: app v3', 'chore(data): update data', squashSubject(3)]);
    });
  }

  test('the squash was already fetched in the background (an IDE) while the run worked: the old commits are still not replayed', () => {
    const s = rows('fetched', 5, 0);
    write(s.clone, 'api/f/index.json', xy(5, 7));
    squashAndMerge(s.seed, 5, 11, 'v2');
    git(s.clone, 'fetch', '-q', 'origin');
    run(s.clone);
    expect(JSON.parse(at(s.remote, 'api/f/index.json'))).toMatchObject({ x: 11, y: 7 });
    expect(subjectsOf(s.remote).length).toBe(6);
  });

  test('a data commit an earlier run left local is replayed too, not lost', () => {
    const s = rows('left-local', 5, 0);
    write(s.clone, 'api/f/other.json', '{"left":1}');
    expect(run(s.clone, { push: false }).state).toBe('committed');
    write(s.clone, 'api/f/index.json', xy(5, 7));
    squashAndMerge(s.seed, 5, 11, 'v2');
    run(s.clone);
    expect(JSON.parse(at(s.remote, 'api/f/index.json'))).toMatchObject({ x: 11, y: 7 });
    expect(at(s.remote, 'api/f/other.json')).toBe('{"left":1}');
    expect(subjectsOf(s.remote).length).toBe(7);
  });

  // ---- local code commits (SC-5) ----

  test('a local code commit that was never pushed stops the run before the commit; --no-push still commits', () => {
    const s = scene('local-code', ['feat: code', ...data(2)]);
    const tip = git(s.remote, 'rev-parse', 'main');
    git(s.clone, 'config', 'user.name', 'test');
    git(s.clone, 'config', 'user.email', 'test@example.com');
    commit(s.clone, 'src/wip.ts', 'x', 'feat: not reviewed');
    const head = git(s.clone, 'rev-parse', 'HEAD');
    write(s.clone, 'api/f/index.json', feed(99));
    expect(() => run(s.clone)).toThrow('feat: not reviewed');
    expect(git(s.clone, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(s.remote, 'rev-parse', 'main')).toBe(tip);
    expect(run(s.clone, { push: false }).state).toBe('committed');
    // the code commit below a data commit is found as well
    write(s.clone, 'api/f/index.json', feed(100));
    expect(() => run(s.clone)).toThrow('feat: not reviewed');
    expect(git(s.remote, 'rev-parse', 'main')).toBe(tip);
  });

  test('a code commit that was pushed and then rewritten away from main is not a local one', () => {
    const s = scene('pushed-code', ['feat: code', ...data(2), 'feat: pushed']);
    git(s.seed, 'reset', '-q', '--hard', 'HEAD~1');
    commit(s.seed, 'src/amended.ts', 'x', 'feat: pushed, amended');
    git(s.seed, 'push', '-q', '--force', 'origin', 'main');
    write(s.clone, 'api/f/index.json', feed(99));
    expect(run(s.clone).state).toBe('pushed');
    expect(subjectsOf(s.remote).slice(0, 3)).toEqual(['chore(data): update data', 'feat: pushed, amended', 'chore(data): old 2']);
  });

  // ---- the check after the rebase (SC-4) ----

  test('the caller checks again after a rebase: an error pushes nothing and keeps the data commit; no rebase, no second check', () => {
    const s = rows('recheck', 5, 0);
    write(s.clone, 'api/f/index.json', xy(5, 7));
    let asked = 0;
    expect(run(s.clone, { recheck: () => { asked++; return []; } }).state).toBe('pushed');
    expect(asked).toBe(0);
    git(s.seed, 'pull', '-q', '--ff-only', 'origin', 'main');
    commit(s.seed, 'api/f/index.json', xy(11, 7), 'chore(data): update data');
    git(s.seed, 'push', '-q', 'origin', 'main');
    const tip = git(s.remote, 'rev-parse', 'main');
    write(s.clone, 'api/f/index.json', xy(5, 8));
    // the two runs together give x = 11 and y = 8, a pair neither of them checked
    const recheck = () => {
      const now = JSON.parse(readFileSync(join(s.clone, 'api/f/index.json'), 'utf8'));
      return now.x === 11 && now.y === 8 ? ['x and y do not match'] : [];
    };
    expect(() => run(s.clone, { recheck })).toThrow('x and y do not match');
    expect(git(s.remote, 'rev-parse', 'main')).toBe(tip);
    expect(git(s.clone, 'status', '--porcelain')).toBe('');
    expect(JSON.parse(at(s.clone, 'api/f/index.json'))).toMatchObject({ x: 5, y: 8 });
  });

  test('a JSON file the line merge broke is never pushed', () => {
    const s = scene('broken', ['feat: code']);
    commit(s.seed, 'api/f/l.json', '{\n  "a": [\n    1\n  ],\n  "b": 1,\n  "c": 1,\n  "d": 1,\n  "e": [\n    1\n  ]\n}\n', 'chore(data): list');
    git(s.seed, 'push', '-q', 'origin', 'main');
    git(s.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
    // the other run wraps the object into a list, ours adds a field at its end: each file is valid, the merged one is not
    commit(s.seed, 'api/f/l.json', '[{\n  "a": [\n    1\n  ],\n  "b": 1,\n  "c": 1,\n  "d": 1,\n  "e": [\n    1\n  ]\n}]\n', 'chore(data): update data');
    git(s.seed, 'push', '-q', 'origin', 'main');
    const tip = git(s.remote, 'rev-parse', 'main');
    write(s.clone, 'api/f/l.json', '{\n  "a": [\n    1\n  ],\n  "b": 1,\n  "c": 1,\n  "d": 1,\n  "e": [\n    1\n  ],\n  "f": 2 }\n');
    expect(() => run(s.clone)).toThrow('api/f/l.json is not valid JSON');
    expect(git(s.remote, 'rev-parse', 'main')).toBe(tip);
  });
});

describe('tickers published from TradingView are held in GitHub Actions', () => {
  const index = (aaa: number, bbb: number) => `${JSON.stringify({ generatedAt: 'x', funds: [{ ticker: 'AAA', nav: aaa }, { ticker: 'BBB', nav: bbb }] }, null, 2)}\n`;
  const ranges = (aaa: number, bbb: number) => `{\n"generatedAt": "x",\n"ranges": {\n"AAA": {"close":${aaa}},\n"BBB": {"close":${bbb}}\n}\n}\n`;
  const stamps = (minutes: number) => `${JSON.stringify({ version: 1, tickers: { AAA: new Date(Date.now() - minutes * 60_000).toISOString() } }, null, 2)}\n`;
  const put = (dir: string, aaa: number, bbb: number) => {
    write(dir, 'api/f/index.json', index(aaa, bbb));
    write(dir, 'api/f/ranges.json', ranges(aaa, bbb));
    write(dir, 'api/f/funds/AAA/meta.json', `{"nav":${aaa}}\n`);
    write(dir, 'api/f/funds/BBB/meta.json', `{"nav":${bbb}}\n`);
  };
  /** a remote whose AAA was published `minutes` ago, and a clone whose run wrote new values for both */
  const published = (name: string, minutes: number) => {
    const made = scene(name, ['feat: code']);
    put(made.seed, 1, 1);
    write(made.seed, 'api/f/tradingview.json', stamps(minutes));
    git(made.seed, 'add', '-A');
    git(made.seed, 'commit', '-q', '-m', 'chore(data): update data');
    git(made.seed, 'push', '-q', 'origin', 'main');
    git(made.clone, 'pull', '-q');
    put(made.clone, 2, 2);
    return made;
  };
  const shown = (repo: string, file: string) => git(repo, 'show', `main:api/f/${file}`);

  test('a stamp 59 minutes old keeps the ticker of HEAD, the others take the run', () => {
    const { remote, clone } = published('held59', 59);
    run(clone, { hold: true });
    expect([shown(remote, 'index.json'), shown(remote, 'ranges.json')]).toEqual([index(1, 2).trim(), ranges(1, 2).trim()]);
    expect([shown(remote, 'funds/AAA/meta.json'), shown(remote, 'funds/BBB/meta.json')]).toEqual(['{"nav":1}', '{"nav":2}']);
  });

  test('a stamp 61 minutes old, or a run outside GitHub Actions, takes the data of the run', () => {
    const old = published('held61', 61);
    run(old.clone, { hold: true });
    expect(shown(old.remote, 'index.json')).toBe(index(2, 2).trim());
    const local = published('held-local', 1);
    run(local.clone);
    expect(shown(local.remote, 'funds/AAA/meta.json')).toBe('{"nav":2}');
  });

  test('a publish that lands while the run is working survives the rebase', () => {
    const { remote, seed, clone } = published('held-race', 61);
    run(clone, {
      hold: true,
      beforePush: (attempt) => {
        if (attempt !== 1) return;
        write(seed, 'api/f/funds/AAA/meta.json', '{"nav":7}\n');
        write(seed, 'api/f/tradingview.json', stamps(0));
        git(seed, 'add', '-A');
        git(seed, 'commit', '-q', '-m', 'chore(data): update data');
        git(seed, 'push', '-q', 'origin', 'main');
      },
    });
    expect([shown(remote, 'funds/AAA/meta.json'), shown(remote, 'funds/BBB/meta.json')]).toEqual(['{"nav":7}', '{"nav":2}']);
  });

  test('heldTickers reads young stamps only; parseArgs sets hold in GitHub Actions', () => {
    const { clone } = published('held-read', 30);
    git(clone, 'checkout', '-q', '--', '.');
    expect(heldTickers(clone, 'HEAD', 'api/f')).toEqual(['AAA']);
    expect(heldTickers(clone, 'HEAD', 'api/none')).toEqual([]);
    expect(parseArgs(['api/f'], { GITHUB_ACTIONS: 'true' }).hold).toBe(true);
    expect(parseArgs(['api/f'], {}).hold).toBeUndefined();
  });
});
