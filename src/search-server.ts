import type { CatchUpResult } from './watcher.js';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { ensureCollection, getCollectionStats, getRecordedModel } from './milvus.js';
import { trackingStats } from './track.js';
import { CONFIG } from './config.js';
import { getClip, clipStoreSize } from './clip-store.js';
import { readFileSlice, READ_MAX_RANGE, READ_MAX_FILE_SIZE } from './read-clip.js';
import { parseIgnore } from './ignore.js';
import { runSearch, presentSearch, parseScope, parseStatusFilter, parseDetail, ScopeError } from './search-run.js';
import { unknownFieldsError } from './search-params.js';
import { scoreBandsFor } from './model.js';

// Cap on batch ids per /clips request. Keeps response payloads bounded
// even if a caller dumps the entire store into one request.
const MAX_BATCH_IDS = 500;

// Default relative quality threshold applied to every /search when the
// caller doesn't provide one. Equivalent to "drop anything more than 0.1
// below the best match." Mutable here as a single source of truth — both
// the HTTP server and the MCP server read this constant.
const DEFAULT_MIN_SCORE_DIFF = 0.1;

// Optional metadata fields that callers can opt-in to via `include`.
// Default /search response omits these — chunkType / module / language are
// useful as filter inputs but largely redundant as response fields (they
// can be derived from filePath + content). Opt-in keeps the default lean.
const ALLOWED_INCLUDE_FIELDS = ['chunkType', 'module', 'language'] as const;
type IncludeField = (typeof ALLOWED_INCLUDE_FIELDS)[number];

function parseInclude(
  raw: unknown,
): { ok: true; fields: Set<IncludeField> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, fields: new Set() };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'include must be an array of strings' };
  }
  const fields = new Set<IncludeField>();
  for (const v of raw) {
    if (typeof v !== 'string') {
      return { ok: false, error: 'include items must be strings' };
    }
    if (!(ALLOWED_INCLUDE_FIELDS as readonly string[]).includes(v)) {
      return {
        ok: false,
        error: `include contains unknown field "${v}". Allowed values: ${ALLOWED_INCLUDE_FIELDS.join(', ')}`,
      };
    }
    fields.add(v as IncludeField);
  }
  return { ok: true, fields };
}

// Response format. Default is markdown — clean visual hierarchy for agents
// and humans (code first, metadata as caption below). JSON stays available
// via opt-in for programmatic extraction (`format: "json"`).
const ALLOWED_FORMATS = ['markdown', 'json'] as const;
type ResponseFormat = (typeof ALLOWED_FORMATS)[number];

function parseFormat(raw: unknown): { ok: true; format: ResponseFormat } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, format: 'markdown' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'format must be a string' };
  }
  if (!(ALLOWED_FORMATS as readonly string[]).includes(raw)) {
    return {
      ok: false,
      error: `unknown format "${raw}". Allowed values: ${ALLOWED_FORMATS.join(', ')}`,
    };
  }
  return { ok: true, format: raw as ResponseFormat };
}

// The search page (GET /) and its few static files. `web/` sits beside `src/` and `dist/`,
// so the same relative path works from the TypeScript source and from the built package.
const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const STATIC_FILES: Record<string, string> = {
  'favicon.svg': 'image/svg+xml',
};
// The page builds every result with textContent (nothing is parsed as HTML), so it needs no
// sanitiser; this policy stops it loading anything from elsewhere regardless.
const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Host names a request may be addressed to: loopback, plus `searchHost` when it is set to a
 * specific address. Anything else is refused, so a web page on another site can't reach this
 * server through DNS rebinding (a hostname of its own that resolves to 127.0.0.1).
 */
function allowedHost(hostname: string | undefined): boolean {
  if (!hostname) return false;
  const h = hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(h)) return true;
  const own = CONFIG.searchHost.toLowerCase();
  return own !== '0.0.0.0' && own !== '::' && (h === own || h === `[${own}]`);
}

function hostGuard(req: Request, res: Response, next: NextFunction): void {
  if (!allowedHost(req.hostname)) {
    res.status(403).json({ success: false, error: 'forbidden: requests must be addressed to localhost' });
    return;
  }
  // A page on another site may POST here from a visitor's browser; refuse its Origin.
  const origin = req.headers.origin;
  if (req.method !== 'GET' && req.method !== 'HEAD' && origin) {
    let originHost: string | undefined;
    try { originHost = new URL(origin).hostname; } catch { originHost = undefined; }
    if (!allowedHost(originHost)) {
      res.status(403).json({ success: false, error: 'forbidden: cross-origin request' });
      return;
    }
  }
  next();
}

function sendWebFile(res: Response, name: string, type: string): void {
  res.set({
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': PAGE_CSP,
  });
  res.send(fs.readFileSync(path.join(WEB_DIR, name)));
}

/** What a server started beside a file watcher (`serve:watch`) can ask of it. */
export interface ServerHooks {
  catchUp?: () => CatchUpResult;
}

export function createApp(hooks: ServerHooks = {}): Express {
  const app = express();
  app.use(hostGuard);
  app.use(express.json());

  // The search page, for searching by hand in a browser.
  app.get('/', (_req, res) => sendWebFile(res, 'index.html', 'text/html; charset=utf-8'));
  app.get('/favicon.ico', (_req, res) => sendWebFile(res, 'favicon.svg', STATIC_FILES['favicon.svg']));
  app.get('/static/:name', (req: Request<{ name: string }>, res: Response) => {
    const type = STATIC_FILES[req.params.name];
    if (!type) {
      res.status(404).json({ success: false, error: 'not found' });
      return;
    }
    sendWebFile(res, req.params.name, type);
  });

  // One incremental index run by the file watcher of this process, under the writer lock it
  // holds: the way to catch up while it runs, since a separate `codesearch index` is refused.
  app.post('/catch-up', (_req, res) => {
    if (!hooks.catchUp) {
      res.status(409).json({ success: false, error: 'no file watcher runs in this process: start it with `codesearch serve:watch`, or run `codesearch index`' });
      return;
    }
    const result = hooks.catchUp();
    res.status(result.queued ? 202 : 409).json(result.queued ? { success: true, data: result } : { success: false, error: result.reason, data: result });
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', collection: CONFIG.collectionName });
  });

  app.get('/stats', async (_req, res) => {
    try {
      const stats = await getCollectionStats();
      const recorded = await getRecordedModel();
      res.json({
        success: true,
        data: {
          ...stats,
          collection: CONFIG.collectionName,
          embeddingModel: recorded.settings.embeddingModel,
          embeddingDimensions: recorded.settings.embeddingDimensions,
          documentPrefix: recorded.settings.documentPrefix,
          queryPrefix: recorded.settings.queryPrefix,
          scoreBands: scoreBandsFor(recorded.settings.embeddingModel, CONFIG.scoreBands),
          modelRecordedBy: recorded.source === 'collection' ? 'collection' : 'assumed (built before 0.5.0)',
          ...trackingStats(),
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/search', async (req, res) => {
    try {
      // Express 5 leaves req.body undefined when no JSON body was sent.
      const body = req.body ?? {};
      const unknownFields = unknownFieldsError(body);
      if (unknownFields) {
        res.status(400).json({ success: false, error: unknownFields });
        return;
      }

      const {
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
      } = body;

      if (!query || typeof query !== 'string') {
        res
          .status(400)
          .json({ success: false, error: 'query is required and must be a string' });
        return;
      }

      const topK = Math.min(Math.max(1, Number(top_k) || 100), 100);

      // Parse response format. Default = markdown. JSON is opt-in for
      // programmatic extraction. Unknown value or wrong type = 400.
      const formatResult = parseFormat(format);
      if (!formatResult.ok) {
        res.status(400).json({ success: false, error: formatResult.error });
        return;
      }
      const responseFormat = formatResult.format;

      // Parse include opt-in. Default = empty set (lean response, omits
      // chunkType / module / language). Unknown value or wrong type = 400.
      const includeResult = parseInclude(include);
      if (!includeResult.ok) {
        res.status(400).json({ success: false, error: includeResult.error });
        return;
      }
      const includedFields = includeResult.fields;

      // Path patterns to leave out. Not given = the project default
      // (searchIgnore in .codesearchrc.json); [] = search everything.
      const ignoreResult = parseIgnore(ignore);
      if (!ignoreResult.ok) {
        res.status(400).json({ success: false, error: ignoreResult.error });
        return;
      }

      const scopeResult = parseScope(scope);
      if (!scopeResult.ok) {
        res.status(400).json({ success: false, error: scopeResult.error });
        return;
      }
      const statusResult = parseStatusFilter(status);
      if (!statusResult.ok) {
        res.status(400).json({ success: false, error: statusResult.error });
        return;
      }

      const detailResult = parseDetail(detail);
      if (!detailResult.ok) {
        res.status(400).json({ success: false, error: detailResult.error });
        return;
      }

      // Optional absolute threshold (min_score): drop hits below the
      // floor. Mutually exclusive with min_score_diff is checked below.
      const userProvidedMinScore = min_score !== undefined && min_score !== null;
      let minScore = 0;
      let minScoreApplied = false;
      if (userProvidedMinScore) {
        const parsed = Number(min_score);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          res.status(400).json({
            success: false,
            error: 'min_score must be a finite number between 0 and 1 (inclusive)',
          });
          return;
        }
        minScore = parsed;
        minScoreApplied = true;
      }

      // Relative threshold (min_score_diff): drop hits whose score is
      // more than this far below the best hit. Decimal 0..1. Mutually
      // exclusive with min_score (only when both are EXPLICITLY provided
      // — the default does not count as "provided" and is ignored if the
      // caller sets min_score instead).
      //
      // Default: DEFAULT_MIN_SCORE_DIFF, applied when the caller doesn't
      // supply either filter.
      const userProvidedMinScoreDiff =
        min_score_diff !== undefined && min_score_diff !== null;

      if (userProvidedMinScore && userProvidedMinScoreDiff) {
        res.status(400).json({
          success: false,
          error: 'min_score and min_score_diff are mutually exclusive — pick one',
        });
        return;
      }

      let minScoreDiff = DEFAULT_MIN_SCORE_DIFF;
      if (userProvidedMinScoreDiff) {
        const parsed = Number(min_score_diff);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          res.status(400).json({
            success: false,
            error: 'min_score_diff must be a finite number between 0 and 1 (inclusive)',
          });
          return;
        }
        minScoreDiff = parsed;
      }

      let out;
      try {
        out = await runSearch({
          query,
          topK,
          module: module ? String(module) : undefined,
          language: language ? String(language) : undefined,
          chunkType: chunk_type ? String(chunk_type) : undefined,
          minScore: minScoreApplied ? minScore : undefined,
          minScoreDiff: userProvidedMinScoreDiff ? minScoreDiff : undefined,
          ignore: ignoreResult.patterns,
          scope: scopeResult.scope,
          status: statusResult.status,
        });
      } catch (err) {
        if (err instanceof ScopeError) {
          res.status(400).json({ success: false, error: err.message });
          return;
        }
        throw err;
      }

      const shown = presentSearch(out, {
        query,
        topK,
        format: responseFormat,
        detail: detailResult.detail,
        include: includedFields,
        clipStoreSize: clipStoreSize(),
      });
      if ('markdown' in shown) {
        res.set('Content-Type', 'text/markdown; charset=utf-8');
        res.send(shown.markdown);
        return;
      }
      res.json({ success: true, data: shown.json });
    } catch (err: any) {
      console.error('Search error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // POST /read — fetch a slice of a file by 1-indexed inclusive line range.
  // Semantics match `sed -n '<start>,<end>p' <filePath>`. Companion to
  // /search: every search hit carries a startLine/endLine, and the agent can
  // pass those straight back here to expand the surrounding context without
  // re-loading the whole file. For the short-id shortcut workflow, see
  // GET /clip/:id and GET|POST /clips.
  app.post('/read', async (req, res) => {
    try {
      const { filePath, startLine, endLine } = req.body ?? {};
      const result = await readFileSlice(filePath, startLine, endLine);
      if (!result.ok) {
        res.status(result.error.statusCode).json({
          success: false,
          error: result.error.message,
        });
        return;
      }
      const { filePath: fp, startLine: s, endLine: e, totalLines, content } =
        result.clip;
      res.json({
        success: true,
        data: {
          filePath: fp,
          startLine: s,
          endLine: e,
          totalLines,
          rangeRequested: { startLine, endLine },
          content,
        },
      });
    } catch (err: any) {
      console.error('Read error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /clip/:id — fetch a single clip by its short numeric id.
  // Ids are assigned by /search; the underlying (filePath, startLine,
  // endLine) is stored in an in-memory table (FIFO eviction at 10K entries,
  // server restart clears the table — see clip-store.ts).
  app.get('/clip/:id', async (req: Request<{ id: string }>, res: Response) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        res.status(400).json({ success: false, error: 'id must be a positive integer' });
        return;
      }
      const ref = getClip(id);
      if (!ref) {
        res.status(404).json({
          success: false,
          error: `id ${id} not found or expired. Re-run /search to get a fresh id.`,
        });
        return;
      }
      const result = await readFileSlice(ref.filePath, ref.startLine, ref.endLine);
      if (!result.ok) {
        res.status(result.error.statusCode).json({
          success: false,
          error: `id ${id}: ${result.error.message}`,
        });
        return;
      }
      res.json({
        success: true,
        data: {
          id,
          ...result.clip,
        },
      });
    } catch (err: any) {
      console.error('Clip error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /clips?ids=1,2,3 — batch fetch with comma-separated ids in the
  // query string. Use this for small batches (curl-friendly, cacheable).
  // For larger batches, prefer POST /clips.
  app.get('/clips', async (req: Request, res: Response) => {
    try {
      const raw = req.query.ids;
      const idList = parseIdsParam(raw);
      if (idList === null) {
        res.status(400).json({
          success: false,
          error: 'ids query param is required (e.g. ?ids=1,2,3 or ?ids=1&ids=2&ids=3)',
        });
        return;
      }
      if (idList.length === 0) {
        res.status(400).json({ success: false, error: 'ids must contain at least one id' });
        return;
      }
      if (idList.length > MAX_BATCH_IDS) {
        res.status(400).json({
          success: false,
          error: `Too many ids: ${idList.length} (max ${MAX_BATCH_IDS}). Use POST /clips for larger batches, or split into multiple requests.`,
        });
        return;
      }
      res.json({
        success: true,
        data: await resolveBatch(idList),
      });
    } catch (err: any) {
      console.error('Clips (GET) error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // POST /clips { ids: [...] } — batch fetch with a JSON body. Use this for
  // larger batches where the query-string approach gets unwieldy.
  app.post('/clips', async (req: Request, res: Response) => {
    try {
      const { ids } = req.body ?? {};
      if (!Array.isArray(ids)) {
        res.status(400).json({
          success: false,
          error: 'ids is required and must be an array of positive integers',
        });
        return;
      }
      if (ids.length === 0) {
        res.status(400).json({ success: false, error: 'ids must contain at least one id' });
        return;
      }
      if (ids.length > MAX_BATCH_IDS) {
        res.status(400).json({
          success: false,
          error: `Too many ids: ${ids.length} (max ${MAX_BATCH_IDS}). Split into multiple requests.`,
        });
        return;
      }
      // Validate each id is a positive integer.
      const normalized: number[] = [];
      for (const v of ids) {
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
          res.status(400).json({
            success: false,
            error: `Invalid id: ${JSON.stringify(v)} — must be a positive integer`,
          });
          return;
        }
        normalized.push(v);
      }
      res.json({
        success: true,
        data: await resolveBatch(normalized),
      });
    } catch (err: any) {
      console.error('Clips (POST) error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  return app;
}

// ---------- helpers ----------

function parseId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return null;
  return n;
}

/**
 * Parse the `ids` query param for GET /clips. Accepts either a single
 * comma-separated string (`?ids=1,2,3`) or a repeated parameter
 * (`?ids=1&ids=2&ids=3`). Returns null if no ids param is present at all.
 */
function parseIdsParam(raw: unknown): number[] | null {
  if (raw === undefined) return null;
  const parts: string[] = [];
  if (typeof raw === 'string') {
    parts.push(...raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0));
  } else if (Array.isArray(raw)) {
    for (const v of raw) {
      if (typeof v !== 'string') return null;
      parts.push(...v.split(',').map((s) => s.trim()).filter((s) => s.length > 0));
    }
  } else {
    return null;
  }
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1) return null;
    out.push(n);
  }
  return out;
}

interface BatchItemOk {
  id: number;
  success: true;
  filePath: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  content: string;
}
interface BatchItemErr {
  id: number;
  success: false;
  error: string;
}
type BatchItem = BatchItemOk | BatchItemErr;

async function resolveBatch(ids: number[]): Promise<{
  results: BatchItem[];
  requested: number;
  succeeded: number;
  failed: number;
}> {
  const results: BatchItem[] = [];
  let succeeded = 0;
  let failed = 0;
  for (const id of ids) {
    const ref = getClip(id);
    if (!ref) {
      results.push({
        id,
        success: false,
        error: 'id not found or expired. Re-run /search to get a fresh id.',
      });
      failed++;
      continue;
    }
    const result = await readFileSlice(ref.filePath, ref.startLine, ref.endLine);
    if (!result.ok) {
      results.push({ id, success: false, error: result.error.message });
      failed++;
      continue;
    }
    results.push({ id, success: true, ...result.clip });
    succeeded++;
  }
  return { results, requested: ids.length, succeeded, failed };
}

/** Listen on `searchHost` (127.0.0.1 unless configured otherwise). Resolves once listening. */
export function listen(app: Express, port: number = CONFIG.searchPort, host: string = CONFIG.searchHost): Promise<Server> {
  return new Promise((resolve, reject) => {
    // Express 5 passes a listen error (EADDRINUSE, say) to this callback instead of throwing.
    const server = app.listen(port, host, (err?: Error) => (err ? reject(err) : resolve(server)));
  });
}

export async function startServer(hooks: ServerHooks = {}): Promise<void> {
  await ensureCollection();
  const stats = await getCollectionStats();
  console.log(`Collection has ${stats.count} chunks indexed.`);

  const app = createApp(hooks);
  await listen(app);
  const shownHost = CONFIG.searchHost.includes(':') ? `[${CONFIG.searchHost}]` : CONFIG.searchHost;
  console.log(
    `\nCodebase Semantic Search API running at http://${shownHost}:${CONFIG.searchPort}`,
  );
  console.log(`  GET  /                   — search page (open in a browser)`);
  console.log(`  POST /search             — semantic search (default: markdown; pass format:"json" for structured response)`);
  console.log(`  POST /read               — fetch a slice of a file by line range`);
  console.log(`  GET  /clip/:id           — fetch one clip by its short id (from /search results)`);
  console.log(`  GET  /clips?ids=1,2,3    — batch fetch (small batches, curl-friendly)`);
  console.log(`  POST /clips  {ids:[..]}  — batch fetch (large batches)`);
  console.log(`  GET  /stats              — collection stats`);
  console.log(`  GET  /health             — health check`);
  console.log(`  POST /catch-up           — one incremental index by this process's file watcher (serve:watch)`);
  console.log(`\n  Clip store: in-memory, FIFO evict @ ${10000} entries, ${READ_MAX_FILE_SIZE / 1024 / 1024} MB file cap, ${READ_MAX_RANGE} line range cap per call`);
  if (!['127.0.0.1', 'localhost', '::1'].includes(CONFIG.searchHost)) {
    console.log(`\n  Note: listening on ${CONFIG.searchHost}, not loopback only (searchHost / SEARCH_HOST).`);
  }
}
