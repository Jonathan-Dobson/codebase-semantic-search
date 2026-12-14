# codebase-semantic-search

## What this is
`codesearch`: a local semantic code search engine for any codebase, published to npm as
`codebase-semantic-search` (bin `codesearch`). It chunks source files, embeds them with an
Ollama model, stores the vectors in Milvus, keeps them current with a file watcher, and serves
search over MCP (for agents) and HTTP (for humans and curl). The current version is in
`package.json`; what changed when is in `CHANGELOG.md`.

Terms are defined in [docs/GLOSSARY.md](docs/GLOSSARY.md). A term used anywhere in the
project that isn't there is a bug: add it in the same change.

## Remotes and pull requests
- `origin` is `Jonathan-Dobson/codebase-semantic-search`, the real repository. The
  `JonathanDobson` account (the default `gh` and SSH identity here) can **read** it but not
  push to it.
- `fork` is `JonathanDobson/codebase-semantic-search`. Push branches there and open pull
  requests from it into `origin`'s `main`:
  `gh pr create -R Jonathan-Dobson/codebase-semantic-search --head JonathanDobson:<branch>`.
- Work in a git worktree cut from `origin/main`, and leave the main checkout's branch alone.
- Never merge, tag or publish, and never force-push a branch someone else may have. The
  owner (Jonathan) merges and releases.

## Layout
```
src/            TypeScript source
  cli.ts          entry point; refuses Node < 24 (node-version.ts)
  commands/       one file per CLI command
  walker.ts       finds files; the ledger (per-collection state file); content-hash diff
  chunker.ts      AST chunks for TS/JS and C++, headings for Markdown, line windows otherwise
  indexer.ts      a run: scan, embed in batches, replace one file at a time, save per batch
  embedder.ts     Ollama /api/embed, batched; document and query prefixes
  embed-cache.ts  SQLite cache of vectors (node:sqlite), shared by worktrees
  model.ts        embedding settings recorded on a collection; mismatch refusal
  milvus.ts       collection create/check, upsert, delete, search
  lock.ts         one writer per collection
  watcher.ts      chokidar watcher; waits for git; one "rescan needed" flag
  track.ts        the one branch a collection follows (`codesearch track`)
  verify.ts       `status --verify`: ledger vs collection drift
  search-*.ts, mcp-*.ts, render-search.ts   the HTTP and MCP surfaces
test/           node:test suites (`*.test.ts`), fakes in test/helpers/
templates/      what `codesearch init` writes into a target project
web/            the search page `codesearch serve` shows at GET / (one HTML file, no libraries)
docs/GLOSSARY.md
```

## Build and test
Node.js 24 or newer (`engines`). Then:

```sh
npm ci
npm run typecheck
npm test                    # unit tests; Milvus and Ollama are faked
CODESEARCH_IT=1 npm test    # also the live tests, against a real Milvus + Ollama
npm run build               # tsc → dist/
```

- `CONFIG` is read from `process.cwd()` when `src/config.ts` is first imported, so a test
  sets up a temp project, `chdir`s into it, and only then imports from `src/`. Each test file
  runs in its own process.
- Tests point the lock, cache and tracking folders at temp dirs (`CODESEARCH_LOCK_DIR`,
  `CODESEARCH_CACHE_DIR`, `CODESEARCH_TRACK_DIR`), so they never touch the real ones under
  `~/.local/`.
- **Live tests only ever use a throwaway collection** they create and drop
  (named `csearch_it_…`), and refuse to run unless `CONFIG` really points at it. Never
  write to, drop or reindex a real collection such as `ultravisit_chunks`, and never touch a
  project's `.search-index-state*.json`. A shared install of codesearch may be serving that
  collection on this machine (ports 7700 and 7701); leave it and its processes alone.
- Ollama shares one GPU with that install, so keep live embedding tests to a few chunks.

## Releasing
Done by the owner; an agent may prepare the release PR.

1. A release PR bumps `version` in `package.json` and `package-lock.json`
   (`npm version X.Y.Z --no-git-tag-version`) and turns `## [Unreleased]` in `CHANGELOG.md`
   into `## [X.Y.Z] - YYYY-MM-DD`. See the `release: vX.Y.Z` commits for the shape.
2. After it merges, the owner tags **the merge commit** and pushes the tag as
   `Jonathan-Dobson`: `git fetch origin && git tag vX.Y.Z origin/main`, then push the tag.
3. `.github/workflows/publish.yml` runs on the tag: it checks the tag matches
   `package.json`, publishes to npm with provenance (trusted publishing, no token), and opens
   the GitHub Release.

## Agent notes
- Edit `CHANGELOG.md`, don't rewrite it: add bullets under `## [Unreleased]`.
- Every change that adds or changes behaviour updates the README, the CHANGELOG and, for new
  terms, the glossary.
- `.codesearchrc.json`, `.github/agents/`, `.github/copilot-instructions.md` and
  `.search-index-state*.json` in this repo's root are leftovers from running
  `codesearch init` on the engine itself. They are gitignored and aren't the product; the
  templates in `templates/` are.
