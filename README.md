# scores-core

The shared code of the data repos (`stocks-scores`, later `etfs-scores`, `etfs-profiles` and others): each of them holds
one heavy data item as plain JSON files under `api/`, served by GitHub Pages. This repo holds what is the same in all
of them, once. It publishes no data and has no Pages site

## Use it

A data repo or an app pins this repo by commit in its `package.json` and imports the files it needs:

```json
"dependencies": { "scores-core": "github:daggerok/scores-core#<commit>" }
```

| I am | I import | For |
|---|---|---|
| a data repo, `scripts/update-data.ts` | `updateMain` of `scores-core/update-data` | build the item into `api/` |
| a data repo, `scripts/check.ts` | `checkMain` of `scores-core/check` | check `api/` and the README, offline |
| a data repo, `scripts/data-commit.ts` | `commitMain` of `scores-core/commit` | the check, then commit, squash and push the data |
| a data repo, `scripts/item.ts` | `readInput` of `scores-core/lib/inputs`, the types of `scores-core/lib/dataset` | read a feed of another repo, return the parts |
| an app that reads a data repo | `loadItem`, `joinParts`, `apiMode` of `scores-core/loader` | read an item: the local clone first, then the published site |
| a script that needs the dependency map | `bun node_modules/scores-core/data-deps.ts` | which repos read which data repos |

Each entry script of a data repo gives its own folder (`join(__dirname, '..')`), so it works from any folder and this
code never has to know where it is installed

## Files

| File | What |
|---|---|
| `lib/dataset.ts` | the writer: lays an item out as `index.json`, part files and detail files (one `<dir>/<key>.json` a key) of at most 1 048 576 bytes each, checks the budgets before anything is written, writes every new text to a `.tmp` file before the first published file is replaced; `readPublished` and `mergePublished` for a run for some keys |
| `lib/inputs.ts` | `readInput`: the clone next to the data repo first, then `https://daggerok.github.io/<repo>/<path>`. `undefined` only for a file that is not there (404); any other failure is tried three times, logged and thrown, so the run fails and the published files stay |
| `update-data.ts` | the runner: `run` and the entry `updateMain`. Exit code 1 when the run failed, and in CI also when it kept the published item because the inputs were not there |
| `check.ts` | the offline check of `api/` and of the one `README.md` of a data repo, entry `checkMain` |
| `commit.ts` | entry `commitMain`: the check, then `data-commit.ts`. A detail file whose name changed only by case stops it on a Mac disk, where git would keep the old name; the run on GitHub publishes it |
| `data-commit.ts` | the one way a data run commits: no change -> no commit, `chore(data): update data`, a row of 10 or more data commits squashed, push with rebase and retry. The same file as in the ETF brand repos, never edited here, with its tests `data-commit.test.ts` |
| `data-deps.ts` | the `dataDeps` map of `package.json`: `needs`, `consumers`, `order`, `reads`, `missing`, `clones`, `pins` |
| `loader.ts` | the reader for apps: `loadItem` and `loadDataset` for the parts (a source where no part holds any of the fields asked for is passed over), `loadDetail` and `detailUrl` for the detail file of one key; no DOM, no storage, no dependency |

## Detail files

Besides its parts an item may keep one detail document a key, each in its own file in one folder beside the parts:
`api/<dir>/<key>.json`, for example `api/tickers/DEMO.json`. The folder is named in `details` of `index.json` with the
count and the bytes of its files, every key is a key of the first part, and not every key needs a file. A file holds a
head line (`schemaVersion`, `dataset`, `detail`, `key`) and then the properties of the document one a line; there is no
run time in it, so a document that did not change keeps the same bytes and is not written again

## A run for some keys

An item that rebuilt only some keys (`bun scripts/update-data.ts DEMO`) returns them with `partial: true`. The runner
then reads the published dataset (`readPublished`) and merges it in (`mergePublished`): every part keeps the published
rows of the other keys and takes the input's rows for its own keys, the same for the detail documents, and a key the
input holds without a document has none afterwards. The run time, `meta` and the budget come from the input. `asOf`
stays the published one while rows of other keys stay: it is the date of all the rows, and a few fresh keys do not
make the others newer; only a run for every key moves it. `partial` is never written into the index. Such a run may not change the parts, their fields or the details folder:
it fails and the published files stay, run it for every key instead. The same when `index.json` is there but the
dataset cannot be read whole (a truncated, missing or extra file, a conflict marker): merging with nothing would drop
every other key. When nothing is published yet the dataset holds only the input's rows; an input without `partial`
replaces the whole dataset as before

## Change it

Every change goes through a pull request; `bun test` runs on it. A change reaches a data repo or an app only when that
repo bumps its pin (its `bun run bump-core`) in a pull request of its own, with its own tests

## Checks

`bun install --frozen-lockfile`, `bun test`, `git diff --check`
