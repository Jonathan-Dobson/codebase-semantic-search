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

**Leading comment.** A comment written directly above a declaration, saying what it is for:
a doc comment (`/** … */`) or a run of `//` lines, with no blank line between it and the
declaration. The chunker puts it in the declaration's chunk and starts the chunk's line range at
it ([`src/chunker.ts`](../src/chunker.ts), `chunkStartPos`).

**Byte-order mark (BOM).** An invisible character (U+FEFF) some editors put at the very start of
a text file. TypeScript leaves it out when it parses the file, so positions it reports are one
character off from the file's own text unless the chunker reads the parser's copy.

**Collection.** The table in Milvus that holds one index: one row per chunk, with its vector
and text. Named by `collectionName` in `.codesearchrc.json`.

**Ledger** (also *index state*, *state file*). A JSON file at the project root,
`.search-index-state.<collectionName>.json`, recording which version of each file the
collection holds: its content hash, mtime and size. Saved after every batch. It speeds up
runs; the collection is the real record, and a lost ledger is rebuilt from the collection's
`file_hash` values. Code: `loadIndexState` / `saveIndexState` in
[`src/walker.ts`](../src/walker.ts).

**Legacy ledger.** The pre-0.5 `.search-index-state.json`, shared by every collection and
holding only mtimes. Read once as a migration when the per-collection ledger doesn't exist
yet, and trusted only for files the collection already holds; never written.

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

**`file_hash`.** A field on every chunk in the collection (from 0.8.0): the content hash of the
file the chunk came from. It lets the collection say which version of each file it holds, so
the ledger can be rebuilt from it and drift can be found. Older collections don't have it.

**Drift.** The collection and the ledger disagreeing about what is indexed. `codesearch status
--verify` reports four kinds:
- *missing*: the ledger lists a file, but the collection has no chunks for it.
- *orphaned*: the collection has chunks for a file the ledger doesn't list. Normal runs never
  remove these, because they take deletions from the ledger.
- *mismatched*: the chunks come from another version of the file than the ledger says.
- *mixed*: one file's chunks come from more than one version.

A file edited since the last run is *pending*, not drift: the next run takes it. `--fix`
repairs drift ([`src/verify.ts`](../src/verify.ts)).

**Cache seed.** Copying the vectors already stored in the collection into the embedding cache
(`codesearch cache seed`), so a full rebuild gets them from the cache instead of the model.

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

**Tracked branch.** The one git branch a collection reflects, chosen on purpose with
`codesearch track <branch>` (choosing builds a whole index, so it's never automatic). The
watcher reindexes only for it; with no tracked branch it doesn't reindex at all. The choice is
per machine, kept in a small file outside the project, not in `.codesearchrc.json`. Code:
[`src/track.ts`](../src/track.ts). (It replaces 0.6.0's `watchBranch` setting.)

**Indexed commit.** The commit `HEAD` pointed at when the collection was last fully brought up
to date with the tracked branch. Shown in `codesearch status` and the stats as `indexedCommit`.

**Paused (watcher).** The watcher's state while `HEAD` is off the tracked branch: on another
branch, detached, or in the middle of a rebase, merge, cherry-pick, revert or bisect. It
indexes nothing and deletes nothing, and a run in progress stops at its next batch.

**Catch-up run.** The one incremental run the watcher makes when `HEAD` comes back to the
tracked branch, or when a branch is newly tracked. It compares the tree with the ledger like
any run, so it only embeds what really changed (and the cache usually has even that).

**Cost estimate.** What `codesearch track` shows before asking: how many files would be
indexed or removed, how many chunks they make, how many of those the embedding cache already
has, and how many the model would have to embed (the slow part).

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

## Searching and serving

**Search page.** The web page `codesearch serve` shows at `http://127.0.0.1:7700/` for
searching by hand: a search box, the search filters, and a header saying which collection,
model and branch it is searching. It uses the server's own `/stats`, `/search` and `/read`
([`web/index.html`](../web/index.html)).

**Score band.** A rough reading of a hit's similarity score: *strong*, *check* (read it before
relying on it) or *noise*. Each embedding model scores on its own scale, so the cut-offs are per
model: 0.75 and 0.55 for `nomic-embed-text`, 0.65 and 0.50 for `embeddinggemma` (measured on
2026-12-15). `scoreBands` in the rc file overrides them. `/stats` reports them and the search page
colours each hit by its band.

**Loopback (127.0.0.1, `localhost`, `::1`).** The network address that only reaches the same
machine. A server listening there can't be reached from other computers.

**Bind address.** The network address a server listens on. The HTTP server binds to
127.0.0.1 unless `searchHost` (or `SEARCH_HOST`) says otherwise; `0.0.0.0` would mean every
network the machine is on.

**Published port.** A container's port that Docker makes reachable from the host
(`ports:` in a Compose file). Published with no address, it listens on every network the
machine is on, and Docker's own firewall rules let it through even when the host firewall
would block it. The bundled Compose file publishes Milvus's and MinIO's ports on 127.0.0.1
unless `CODESEARCH_BIND_IP` says otherwise ([`docker-compose.search.yml`](../docker-compose.search.yml)).

**Host header.** The part of an HTTP request naming the host name the client asked for. The
HTTP server refuses any request whose Host isn't a loopback name (or `searchHost`).

**DNS rebinding.** An attack where a web page on another site makes its own host name resolve
to 127.0.0.1, so the visitor's browser sends that page's requests to a server on the
visitor's machine. The requests still carry the attacker's host name in the Host header,
which is why checking it stops the attack.

**Origin header.** What a browser adds to a request a page sends, naming the site the page
came from. The HTTP server refuses a POST whose Origin is another site.

**CSP (Content Security Policy).** A response header telling the browser what a page may
load or run. The search page's policy lets it load nothing from other sites.

## Tools and systems

**Milvus.** The vector database that stores the chunks and finds the nearest ones to a
query. Runs locally in Docker on port 19530.

**Filter expression.** The condition a Milvus search, query or delete applies to stored
fields, written as text: `module == "core" && language == "typescript"`. A value pasted into
that text unescaped can change its meaning (a `module` of `x" || module != "` matches every row).

**Filter templating (`exprValues`).** Writing a filter expression with named placeholders
(`module == {module}`) and passing the values separately, in the request's `exprValues`. Milvus
fills them in as values, never as expression text, so quotes and backslashes in them are
harmless. Every filter value codesearch sends goes this way ([`src/milvus.ts`](../src/milvus.ts)).

**Docker Compose.** Docker's tool for running several containers together from one file. The
bundled [`docker-compose.search.yml`](../docker-compose.search.yml) runs Milvus with the two
services it needs, etcd and MinIO.

**etcd.** A small key-value store Milvus uses for its own metadata (which collections exist,
where their data is). Reachable only from the other containers.

**MinIO.** A storage server that speaks Amazon S3's protocol. Milvus keeps its data files in it.
The image is `milvusdb/minio`, published by Milvus's maintainers; `minio/minio` is gone from Docker Hub.
Its username and password default to `minioadmin`; `CODESEARCH_MINIO_USER` and
`CODESEARCH_MINIO_PASSWORD` change them for both MinIO and Milvus.

**Ollama.** A local server that runs embedding models (port 11434). The indexer calls its
`/api/embed` endpoint, which takes a list of texts (`input`) and returns one vector each.
`truncate: true` tells it to cut a text that is too long for the model instead of failing.

**SQLite.** A small database kept in a single file, with no server to run. The embedding
cache uses it.

**`node:sqlite`.** The SQLite module built into Node.js. Using it means the cache adds no
package to install. It is one reason codesearch requires Node 24+, where it loads without a
flag or a warning.

**LTS (long-term support).** A Node.js release line that gets fixes for about two and a half
years. Even-numbered lines become LTS each October; in December 2026 the supported LTS
lines are 24 and 26 (22 ends in April 2027, 20 ended in April 2026). codesearch requires 24
or newer (`MIN_NODE_MAJOR` in [`src/node-version.ts`](../src/node-version.ts)).

**ExperimentalWarning.** A notice Node writes to the error output when code uses a feature
Node still marks experimental. Node 22 prints one for `node:sqlite`; Node 24 doesn't.

**BLOB (binary large object).** A database column holding raw bytes rather than text or a
number. The cache stores each vector as one: its numbers written as *float32* values.

**float32.** A number stored in 4 bytes (about 7 significant digits). Milvus stores vectors
this way, so the cache does too: a cached vector is exactly what Milvus would hold.

**Query iterator.** A Milvus way of reading every row of a collection in batches. A single
query returns at most 16,384 rows, so reading all of them needs an iterator. Used to list each
file's hashes and for `cache seed`.

**chokidar.** The Node library the watcher uses to hear about file changes.

**MCP (Model Context Protocol).** The protocol agents such as Claude Code use to call this
package's search tools.

**Tool annotations.** Hints an MCP server gives about each tool, which clients may use to
decide whether to ask before calling it. `readOnlyHint: true` says the tool changes nothing;
`openWorldHint: false` says it reaches nothing outside the machine. Every codesearch tool sets
both ([`src/mcp-server.ts`](../src/mcp-server.ts)).

**Express.** The Node web framework both HTTP servers use: the search server
([`src/search-server.ts`](../src/search-server.ts)) and MCP over HTTP, which the MCP SDK builds on
it. codesearch uses Express 5, the version the MCP SDK itself depends on, so one copy is installed.

## Git

**Git dir.** The folder where git keeps its own data: `.git` in a normal checkout. In a
*worktree* (an extra checkout of the same repository), `.git` is a file pointing at that
worktree's own git dir, which has its own `HEAD` and `index.lock`.

**`index.lock`.** A file git creates in the git dir while it changes the working tree or
staging area (checkout, commit, merge) and removes when done.

**Detached `HEAD`.** `HEAD` naming a commit directly instead of a branch, as during a rebase
or after `git checkout <commit>`. The watcher pauses: no branch is checked out.

**Operation in progress.** A rebase, merge, cherry-pick, revert or bisect git has started but
not finished. Git leaves a marker in the git dir while it lasts (`rebase-merge/`,
`rebase-apply/`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `BISECT_LOG`). The watcher
pauses until it's gone.

**Blob.** Git's stored copy of one file's contents. `codesearch track` reads blobs to estimate
the cost of a branch that isn't checked out.

**`HEAD`, `ORIG_HEAD`, `FETCH_HEAD`.** Files in the git dir naming the current branch or
commit, the commit before a reset/merge/rebase, and what the last fetch brought in. When
they change, git has just done something.

## Process terms

**PID (process id).** The number the operating system gives a running process. Numbers are
reused after a process ends, so the lock also records the process start time.

**Atomic write.** Writing a file so readers see either the old version or the new one, never
half of each: write a temp file, then rename it over the old one.

## Contributing and releasing

**Fork.** A copy of a GitHub repository under another account. Changes are pushed to the fork
(`JonathanDobson/codebase-semantic-search`) and offered to the real repository
(`Jonathan-Dobson/codebase-semantic-search`) as pull requests. See [AGENTS.md](../AGENTS.md).

**Release tag.** A git tag named `vX.Y.Z` on the commit a release is built from (the merge
commit of the release pull request). Pushing it starts the publish workflow.

**Trusted publishing.** npm accepting a publish from a named GitHub Actions workflow on the
strength of that workflow's GitHub identity, so no npm password or token is stored anywhere.
Set up on npmjs.com for `publish.yml`.

**Provenance.** A signed, public record attached to a published npm version saying which
repository, commit and workflow built it, so anyone can check where the package came from.
