/// <reference types="bun" />
/// <reference types="node" />
// The tests of the data commit entry (commit.ts): the check runs first, a repo that fails it commits nothing, a repo that passes
// hands its own root and the options to the data commit. The data commit itself is replaced by a recorder: no git, no network.
// Made-up rows, every file under a per-test folder that is removed in `finally`
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { README_SECTIONS } from './check';
import { caseRenames, commitMain } from './commit';
import type { DataCommitOptions } from './data-commit';
import type { DatasetInput } from './lib/dataset';
import { run, type Io, type Processor } from './update-data';

const input: DatasetInput = {
  dataset: 'demo-item', generatedAt: '2026-01-01T00:00:00Z', asOf: { feed: '2026-01-01T00:00:00Z' }, key: 'ticker',
  parts: [{ name: 'levels', fields: ['ticker', 'level'], rows: [['AAAA', 3], ['DEMO', -1]] }],
  meta: {},
};
const demo: Processor = { dataset: 'demo-item', build: async () => input };
const io: Io = { argv: [], env: {}, siblings: '/nowhere', inputs: 'local', fetch: async () => new Response('', { status: 404 }), log: () => undefined };
const tmp = (name: string): string => join(__dirname, `.tmp-test-${process.pid}-${name}`);
const readme = ['# demo-item', '', 'https://daggerok.github.io/demo-item/api/index.json', ''].concat(README_SECTIONS.map((h) => `${h}\n\nmade-up text\n`)).join('\n');

describe('commit', () => {
  test('the check runs first: a repo that fails it commits nothing and the exit code is 1', async () => {
    const root = tmp('commit-bad');
    try {
      expect(await run(demo, join(root, 'api'), io)).toBe('built');
      const calls: DataCommitOptions[] = [];
      // no README.md in the repo: the check fails
      expect(commitMain(root, 'demo-item', ['api'], {}, (o) => { calls.push(o); })).toBe(false);
      expect(calls.length).toBe(0);
      expect(process.exitCode).toBe(1);
    } finally { process.exitCode = 0; rmSync(root, { recursive: true, force: true }); }
  });

  test('a repo that passes the check hands its root, the paths and the options to the data commit', async () => {
    const root = tmp('commit-good');
    try {
      expect(await run(demo, join(root, 'api'), io)).toBe('built');
      writeFileSync(join(root, 'README.md'), readme);
      const calls: DataCommitOptions[] = [];
      expect(commitMain(root, 'demo-item', ['api', '--no-push'], { SQUASH_AFTER: '10' }, (o) => { calls.push(o); })).toBe(true);
      expect(calls.length).toBe(1);
      const got = calls[0]!;
      expect(got.cwd).toBe(root);
      expect(got.paths).toEqual(['api']);
      expect(got.push).toBe(false);
      expect(got.after).toBe(10);
      expect(got.branch).toBe('main');
      expect(got.remote).toBe('origin');
      expect(process.exitCode === 1).toBe(false);
      // asked again after a rebase: the same check on the files as they are then
      expect(got.recheck!()).toEqual([]);
      rmSync(join(root, 'README.md'));
      expect(got.recheck!().length).toBeGreaterThan(0);
      writeFileSync(join(root, 'README.md'), readme);
      expect(commitMain(root, 'demo-item', ['api'], {}, () => { throw new Error('made-up push failure'); })).toBe(false);
      expect(process.exitCode).toBe(1);
    } finally { process.exitCode = 0; rmSync(root, { recursive: true, force: true }); }
  });

  test('a detail file whose name changed only by case stops the commit on a case-blind disk, where git keeps the old name', async () => {
    const root = tmp('commit-case');
    const git = (...args: string[]): string => { const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: root, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout; };
    const named = (key: string): Processor => ({ dataset: 'demo-item', build: async () => ({ ...input, parts: [{ name: 'levels', fields: ['ticker', 'level'], rows: [['AAAA', 3], [key, -1]] }], details: { dir: 'tickers', docs: { AAAA: {}, [key]: {} } } }) });
    try {
      expect(await run(named('Demo'), join(root, 'api'), io)).toBe('built');
      writeFileSync(join(root, 'README.md'), readme);
      git('init', '-q');
      git('add', '-A');
      git('commit', '-q', '-m', 'test');
      expect(caseRenames(root)).toEqual([]);
      const caseBlind = existsSync(join(root, 'api', 'tickers', 'DEMO.json'));
      expect(await run(named('DEMO'), join(root, 'api'), io)).toBe('built');
      expect(caseRenames(root).map((e) => e.split(':')[0])).toEqual(caseBlind ? ['api/tickers/Demo.json'] : []);
      const calls: DataCommitOptions[] = [];
      expect(commitMain(root, 'demo-item', ['api'], {}, (o) => { calls.push(o); })).toBe(!caseBlind);
      expect(calls.length).toBe(caseBlind ? 0 : 1);
    } finally { process.exitCode = 0; rmSync(root, { recursive: true, force: true }); }
  });
});
