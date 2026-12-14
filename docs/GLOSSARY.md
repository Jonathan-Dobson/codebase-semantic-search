# Glossary

Plain-language meanings of the words used in this project. If a term is used in the docs,
code or commit messages and isn't here, that's a bug: add it in the same change.

## Indexing (this project's own vocabulary)

**Chunk.** A piece of a source file (a function, a class, a Markdown section, or a run of
lines) that is embedded and stored as one row. Search returns chunks. Made in
[`src/chunker.ts`](../src/chunker.ts).

**Chunk id.** A short hash of a chunk's file path and start line. If an edit moves a chunk's
start line, its id changes, which is why the old chunk has to be deleted separately (see
*replace one file at a time*).

**Collection.** The table in Milvus that holds one index: one row per chunk, with its vector
and text. Named by `collectionName` in `.codesearchrc.json`.

**Ledger** (also *index state*, *state file*). A JSON file at the project root,
`.search-index-state.<collectionName>.json`, recording which version of each file the
collection holds: its content hash, mtime and size. Saved after every batch. It speeds up
runs; the collection is the real record. Code: `loadIndexState` / `saveIndexState` in
[`src/walker.ts`](../src/walker.ts).

**Legacy ledger.** The pre-0.5 `.search-index-state.json`, shared by every collection and
holding only mtimes. Read once as a migration when the per-collection ledger doesn't exist
yet; never written.

**Content hash.** A SHA-256 fingerprint of a file's text. Two files with the same text have
the same hash, whatever their timestamps. It is how the indexer tells a real edit from a
file that git rewrote with the same contents.

**mtime + size pre-check.** Before hashing a file, the indexer compares its modification
time and size with the ledger. If both match, it skips the file without reading it. Only
files that fail this check are hashed.

**Touched file.** A file whose mtime or size moved but whose contents didn't, as after a
branch switch and back. Its ledger record is updated and nothing is embedded.

**Embed / embedding.** Turning text into a list of numbers (a *vector*) with a model running
in Ollama, so texts with similar meaning get nearby vectors. The slow part of indexing.

**Embed batch.** The group of chunks sent to be embedded together, about 20 (`EMBED_BATCH`
in [`src/indexer.ts`](../src/indexer.ts)). A batch holds whole files. The ledger is saved
after each one.

**Replace one file at a time.** How a changed file's chunks are swapped: write the new
chunks, then delete the old ones the new version didn't reuse. Search never sees the file
missing. Code: `replaceFile` in [`src/indexer.ts`](../src/indexer.ts).

**Writer lock** (also *single-writer lock*). A file that says one process is writing to a
collection. It holds that process's PID and start time. Others refuse to index until it's
gone. A lock whose process no longer exists is *stale* and is removed. Code:
[`src/lock.ts`](../src/lock.ts).

**Rescan needed.** The watcher's one flag meaning "files changed since the last scan". Many
events set it once. A run in progress stops at its next batch when it is set. Code:
[`src/watcher.ts`](../src/watcher.ts).

**Settled (git).** The watcher's test that git has finished: no `index.lock` in the git dir,
and `HEAD`, `ORIG_HEAD` and `FETCH_HEAD` unchanged for 3 seconds (`GIT_SETTLE_MS`).

**Incremental run / full run.** An incremental run embeds only what changed since the
ledger. A full run (`codesearch index --full`) drops the collection and embeds everything.

## Tools and systems

**Milvus.** The vector database that stores the chunks and finds the nearest ones to a
query. Runs locally in Docker on port 19530.

**Ollama.** A local server that runs embedding models (port 11434).

**chokidar.** The Node library the watcher uses to hear about file changes.

**MCP (Model Context Protocol).** The protocol agents such as Claude Code use to call this
package's search tools.

## Git

**Git dir.** The folder where git keeps its own data: `.git` in a normal checkout. In a
*worktree* (an extra checkout of the same repository), `.git` is a file pointing at that
worktree's own git dir, which has its own `HEAD` and `index.lock`.

**`index.lock`.** A file git creates in the git dir while it changes the working tree or
staging area (checkout, commit, merge) and removes when done.

**`HEAD`, `ORIG_HEAD`, `FETCH_HEAD`.** Files in the git dir naming the current branch or
commit, the commit before a reset/merge/rebase, and what the last fetch brought in. When
they change, git has just done something.

## Process terms

**PID (process id).** The number the operating system gives a running process. Numbers are
reused after a process ends, so the lock also records the process start time.

**Atomic write.** Writing a file so readers see either the old version or the new one, never
half of each: write a temp file, then rename it over the old one.
