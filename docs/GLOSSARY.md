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

**Embedding cache.** A file that keeps every vector already made, so the same text is never
sent to the model twice. It is an SQLite database outside the project,
`~/.local/share/codesearch/cache/<collection>.db`, shared by every worktree. Before a chunk is
embedded, the indexer looks it up; only what's missing goes to the model. This is what makes a
branch switch, a rebase or a rebuild of a dropped collection cheap. Code:
[`src/embed-cache.ts`](../src/embed-cache.ts); used in `indexWith` in
[`src/indexer.ts`](../src/indexer.ts).

**Cache key.** How the embedding cache finds a vector: a SHA-256 fingerprint of the embedding
model's name, the document prefix and the chunk's text, joined with a zero byte. Because the
model and prefix are part of it, one model's vectors are never handed out for another.

**Cache hit / cache miss.** A hit is a chunk whose vector the cache already has; a miss is one
it doesn't, which is then embedded and added. The run summary reports both
(`chunksCached`, `chunksEmbedded`).

**LRU (least recently used) prune.** How the cache is kept under its size cap
(`embeddingCacheMaxMB`): each vector records when it was last stored or looked up, and the
ones untouched the longest are removed first. `codesearch cache prune` does it by hand.

**Watch branch.** The optional `watchBranch` setting. When set, the watcher indexes only while
git's `HEAD` names that branch, so the index always pictures that one branch.

**Rescan needed.** The watcher's one flag meaning "files changed since the last scan". Many
events set it once. A run in progress stops at its next batch when it is set. Code:
[`src/watcher.ts`](../src/watcher.ts).

**Settled (git).** The watcher's test that git has finished: no `index.lock` in the git dir,
and `HEAD`, `ORIG_HEAD` and `FETCH_HEAD` unchanged for 3 seconds (`GIT_SETTLE_MS`).

**Incremental run / full run.** An incremental run embeds only what changed since the
ledger. A full run (`codesearch index --full`) drops the collection and embeds everything.

**Embedding model.** The model in Ollama that turns text into vectors: `nomic-embed-text`
(the default) or `embeddinggemma`, for example. Vectors from different models can't be
compared, even when they're the same length. Set by `embeddingModel`.

**Prefix** (also *prompt*). Fixed text put in front of every chunk (`documentPrefix`) or
query (`queryPrefix`) before embedding, because the model was trained that way. The defaults
depend on the model (`MODEL_PREFIXES` in [`src/model.ts`](../src/model.ts)).

**Dimensions.** How many numbers are in each vector (768 for both models above). The
collection's vector field is created with this size.

**Recorded settings.** The model, prefixes and dimensions stored on a collection when it is
created. A collection with nothing recorded (built before 0.5.0) is *assumed* to be
`nomic-embed-text` with its old prefixes.

**Model mismatch.** The configured model, prefixes or dimensions differ from a collection's
recorded settings. Everything that reads or writes the collection refuses to run
(`ModelMismatchError` in [`src/model.ts`](../src/model.ts)).

**Bench.** A test that measures search quality: queries whose right answer is known, run
against an index, scored by where the right chunk ranks.

**MRR@10 (mean reciprocal rank at 10).** For each query, 1 divided by the rank of the right
chunk (1 if it's first, ½ if second, and so on; 0 if it isn't in the top 10), averaged over
all queries. 1.0 is perfect.

**R@k (recall at k).** The share of queries whose right chunk is in the top k results.

## Tools and systems

**Milvus.** The vector database that stores the chunks and finds the nearest ones to a
query. Runs locally in Docker on port 19530.

**Ollama.** A local server that runs embedding models (port 11434). The indexer calls its
`/api/embed` endpoint, which takes a list of texts (`input`) and returns one vector each.
`truncate: true` tells it to cut a text that is too long for the model instead of failing.

**SQLite.** A small database kept in a single file, with no server to run. The embedding
cache uses it.

**`node:sqlite`.** The SQLite module built into Node.js: available without a flag from Node
22.13 (and 23.4), behind `--experimental-sqlite` from 22.5. Using it means the cache adds no
package to install. On Node versions without it the cache is simply off.

**BLOB (binary large object).** A database column holding raw bytes rather than text or a
number. The cache stores each vector as one: its numbers written as *float32* values.

**float32.** A number stored in 4 bytes (about 7 significant digits). Milvus stores vectors
this way, so the cache does too: a cached vector is exactly what Milvus would hold.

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
