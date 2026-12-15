/**
 * MCP (Model Context Protocol) server for the codebase semantic search.
 *
 * Exposes four tools to any MCP-compatible client (Claude Code, GitHub
 * Copilot Chat, OpenCode, Codex, etc.):
 *
 *   - codebase_semantic_search — query the index by meaning
 *   - codebase_read_file      — fetch a file slice by line range (sed -n 'A,Bp')
 *   - codebase_clip           — fetch a clip by short numeric id (from search)
 *   - codebase_stats          — chunk count, collection name, and the model + prefixes the collection was built with
 *
 * Transport: stdio. The agent runtime spawns this process on demand and
 * exchanges JSON-RPC over stdin/stdout. No port, no daemon.
 *
 * The clip store is per-process and ephemeral — each MCP server start
 * starts with an empty store. Callers who need an id must run a search in
 * the same process to receive it.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ensureCollection, getCollectionStats, getRecordedModel } from './milvus.js';
import { compareSettings, scoreBandsFor } from './model.js';
import { trackingStats } from './track.js';
import { CONFIG, configuredModel } from './config.js';
import { getClip, clipStoreSize } from './clip-store.js';
import { readFileSlice } from './read-clip.js';
import { version } from './version.js';
import { MAX_IGNORE_PATTERNS, MAX_IGNORE_PATTERN_LENGTH } from './ignore.js';
import { runSearch, presentSearch, SCOPES, STATUS_FILTERS } from './search-run.js';
import { DETAILS } from './render-search.js';

/**
 * Every tool only reads: the index, files under the workspace root, or clips. None reaches
 * outside this machine. Clients may use these hints to skip confirmation prompts.
 */
const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };

/**
 * One MCP server with every tool registered. A server serves one client, so
 * stdio builds one and the HTTP transport builds one per session.
 */
export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: CONFIG.mcpServerName,
    version,
  });

  server.registerTool(
    'codebase_semantic_search',
    {
      title: 'Semantic code search',
      description: 'Search the project codebase by meaning. Returns ranked code chunks with file paths, symbols, and content snippets. Use this before adding new files, components, hooks, utilities, types, routes, or models to find existing implementations.',
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe(
            'Natural language description of what you are looking for. ' +
              'Example: "how does tenant isolation work in mongoose queries"',
          ),
        top_k: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(100)
          .optional()
          .describe('Number of results to return. Default 100, max 100.'),
        module: z
          .string()
          .optional()
          .describe('Filter by module. Values depend on the project layout.'),
        language: z
          .string()
          .optional()
          .describe(
            'Filter by file language. Values: typescript, tsx, javascript, markdown, json, yaml, terraform, python, etc.',
          ),
        chunk_type: z
          .string()
          .optional()
          .describe(
            'Filter by chunk type. Values: function, class, interface, section, block, etc.',
          ),
        min_score: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe(
            'Drop hits below this cosine-similarity score (0..1). Absolute quality filter applied AFTER the vector search, so you may receive fewer than top_k results. Bump top_k if you need a guaranteed minimum count. Mutually exclusive with min_score_diff.',
          ),
        min_score_diff: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe(
            'Relative quality filter: drop hits whose score is more than this far below the best hit. Decimal in [0, 1]. Threshold = max_score - min_score_diff. Applied by default at 0.1 if neither this nor min_score is set. Mutually exclusive with min_score (only when both are explicitly provided).',
          ),
        include: z
          .array(z.enum(['chunkType', 'module', 'language']))
          .optional()
          .describe(
            'Opt-in to include these metadata fields on each result. Default response omits chunkType, module, language — they are useful as filter inputs (chunk_type, module, language above) but largely redundant as response fields (derivable from filePath and content).',
          ),
        ignore: z
          .array(z.string().min(1).max(MAX_IGNORE_PATTERN_LENGTH))
          .max(MAX_IGNORE_PATTERNS)
          .optional()
          .describe(
            'Path patterns to leave out, relative to the project root: "docs/" (a folder), "*.md" (wildcard; * matches anything, / included), "server/src/__tests__/". Not given = the project default (searchIgnore in .codesearchrc.json, shown in the response). Pass [] to search everything, including what the project ignores by default.',
          ),
        scope: z
          .enum(SCOPES)
          .optional()
          .describe(
            'What to search: "code", "docs" or "both". "both" returns two separately ranked sections, code (up to top_k) and docs (up to 10), so docs never crowd out code. Not given = the project default (defaultScope in .codesearchrc.json). Cannot be combined with ignore.',
          ),
        status: z
          .enum(STATUS_FILTERS)
          .optional()
          .describe(
            'Outdated material (archived, superseded or partly superseded files) is labelled on every hit and ranked a little lower, never hidden. "any" (default) keeps it; "current" leaves it out. Ask with "any" when you want to know how something used to work.',
          ),
        format: z
          .enum(['markdown', 'json'])
          .optional()
          .default('markdown')
          .describe(
            'Response format. Default "markdown" — single document with a "# Search: ..." title, per-hit code fence, and metadata caption. Pass "json" for the structured lean response with `include` opt-in fields.',
          ),
        detail: z
          .enum(DETAILS)
          .optional()
          .describe(
            'How much of each hit the markdown response shows. "hybrid" (default): in each section the first 3 current hits that are not noise, plus any other strong-band hit, in full (cut to 30 lines); every other hit, outdated and noise ones included, as one line with its id. "full": every hit\'s whole chunk. "brief": every hit as one line (path:lines, symbol, score, id), for when you only need to know where things are. Fetch any hit\'s text with codebase_clip. Ignored with format "json".',
          ),
      },
      annotations: READ_ONLY,
    },
    async ({
      query,
      top_k,
      module,
      language,
      chunk_type,
      min_score,
      min_score_diff,
      include,
      format,
      ignore,
      scope,
      status,
      detail,
    }) => {
      try {
        const userProvidedMinScore = min_score !== undefined;
        const userProvidedMinScoreDiff = min_score_diff !== undefined;

        if (userProvidedMinScore && userProvidedMinScoreDiff) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: 'codebase_semantic_search failed: min_score and min_score_diff are mutually exclusive — pick one',
              },
            ],
          };
        }

        const topK = top_k ?? 100;
        const out = await runSearch({
          query,
          topK,
          module,
          language,
          chunkType: chunk_type,
          minScore: min_score,
          minScoreDiff: min_score_diff,
          ignore,
          scope,
          status,
        });
        const shown = presentSearch(out, {
          query,
          topK,
          format: format === 'json' ? 'json' : 'markdown',
          include: new Set(include ?? []),
          clipStoreSize: clipStoreSize(),
          detail,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: 'markdown' in shown ? shown.markdown : JSON.stringify(shown.json, null, 2),
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `codebase_semantic_search failed: ${err.message}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    'codebase_read_file',
    {
      title: 'Read file lines',
      description: "Read a slice of a file between two 1-indexed inclusive line numbers — equivalent to `sed -n '<start>,<end>p' <filePath>`. Use this to expand the context around a chunk returned by codebase_semantic_search (each hit carries startLine/endLine), or to peek at any file relative to the workspace root without loading the whole file.",
      inputSchema: {
        filePath: z
          .string()
          .min(1)
          .describe(
            'Path to the file relative to the workspace root (e.g. "src/auth/login.ts"). ' +
              'Absolute paths and parent-directory escapes are rejected for safety.',
          ),
        startLine: z
          .number()
          .int()
          .min(1)
          .describe('First line to return (1-indexed, inclusive).'),
        endLine: z
          .number()
          .int()
          .min(1)
          .describe(
            'Last line to return (1-indexed, inclusive). Must be >= startLine. ' +
              'Hard cap: 500 lines per call — chain multiple reads to paginate larger ranges.',
          ),
      },
      annotations: READ_ONLY,
    },
    async ({ filePath, startLine, endLine }) => {
      try {
        const result = await readFileSlice(filePath, startLine, endLine);
        if (!result.ok) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: `codebase_read_file failed: ${result.error.message}`,
              },
            ],
          };
        }
        const { startLine: s, endLine: e, totalLines, content } = result.clip;
        const payload = {
          filePath,
          startLine: s,
          endLine: e,
          totalLines,
          rangeRequested: { startLine, endLine },
          content,
        };
        return {
          content: [
            { type: 'text' as const, text: JSON.stringify(payload, null, 2) },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `codebase_read_file failed: ${err.message}`,
            },
          ],
        };
      }
    },
  );

  // Mirror of the HTTP /clip/:id and /clips endpoints. Accepts either a single
  // `id` (number) or a batch `ids` (number[]). Ids are assigned by
  // codebase_semantic_search and are valid for the lifetime of this MCP
  // server process — restart clears the table.
  server.registerTool(
    'codebase_clip',
    {
      title: 'Fetch search clips',
      description: 'Fetch the full text clip for one or more short numeric ids returned by codebase_semantic_search. Provide EITHER `id` (single) OR `ids` (array), not both. Ids are per-process and ephemeral — a server restart invalidates them. Per-id errors are reported in the `results` array so a single bad id does not abort the batch.',
      inputSchema: {
        id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Single clip id to fetch.'),
        ids: z
          .array(z.number().int().positive())
          .optional()
          .describe('Array of clip ids to fetch as a batch. Per-item errors are reported in the response.'),
      },
      annotations: READ_ONLY,
    },
    async ({ id, ids }) => {
      try {
        if ((id === undefined) === (ids === undefined)) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: 'codebase_clip failed: provide EITHER `id` (single) OR `ids` (array), not both and not neither.',
              },
            ],
          };
        }

        // Normalize to a list and dedup while preserving order.
        const idList = id !== undefined ? [id] : Array.from(new Set(ids!));

        const results: any[] = [];
        let succeeded = 0;
        let failed = 0;
        for (const oneId of idList) {
          const ref = getClip(oneId);
          if (!ref) {
            results.push({
              id: oneId,
              success: false,
              error: 'id not found or expired. Re-run codebase_semantic_search to get a fresh id.',
            });
            failed++;
            continue;
          }
          const result = await readFileSlice(ref.filePath, ref.startLine, ref.endLine);
          if (!result.ok) {
            results.push({ id: oneId, success: false, error: result.error.message });
            failed++;
            continue;
          }
          results.push({ id: oneId, success: true, ...result.clip });
          succeeded++;
        }

        const payload = {
          results,
          requested: idList.length,
          succeeded,
          failed,
          clipStoreSize: clipStoreSize(),
        };
        return {
          content: [
            { type: 'text' as const, text: JSON.stringify(payload, null, 2) },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `codebase_clip failed: ${err.message}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    'codebase_stats',
    {
      title: 'Index stats',
      description: 'Return stats about the semantic search index: total chunk count, collection name, the embedding model and prefixes the collection was built with, and the branch it tracks with the commit it reflects (trackedBranch, indexedCommit). Useful to confirm the indexer has caught up before searching.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const stats = await getCollectionStats();
        const recorded = await getRecordedModel();
        const configured = configuredModel();
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  collection: CONFIG.collectionName,
                  chunkCount: stats.count,
                  // What the collection was built with: the settings searches must use.
                  embeddingModel: recorded.settings.embeddingModel,
                  embeddingDimensions: recorded.settings.embeddingDimensions,
                  documentPrefix: recorded.settings.documentPrefix,
                  queryPrefix: recorded.settings.queryPrefix,
                  scoreBands: scoreBandsFor(recorded.settings.embeddingModel, CONFIG.scoreBands),
                  modelRecordedBy: recorded.source === 'collection' ? 'collection' : 'assumed (built before 0.5.0)',
                  configMatches: compareSettings(recorded.settings, configured).length === 0,
                  ...trackingStats(),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `codebase_stats failed: ${err.message}`,
            },
          ],
        };
      }
    },
  );

  return server;
}

export async function startMcpServer(): Promise<void> {
  await ensureCollection();

  const transport = new StdioServerTransport();
  await createMcpServer().connect(transport);

  // stderr only — never write to stdout, the MCP client owns it
  console.error(
    `[mcp] ${CONFIG.mcpServerName} ready (collection: ${CONFIG.collectionName}, transport: stdio)`,
  );
}
