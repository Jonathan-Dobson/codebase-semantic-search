import { ensureCollection, getCollectionStats, getRecordedModel } from '../milvus.js';
import { CONFIG, configuredModel } from '../config.js';
import { compareSettings, ModelMismatchError } from '../model.js';
import { describeTracking, readTrack, pauseReason, recordIndexedCommit } from '../track.js';
import { verifyIndex, formatReport, fixDrift } from '../verify.js';
import { headCommit } from '../git.js';
import { LockHeldError } from '../lock.js';

export async function statusCommand(opts: { verify?: boolean; fix?: boolean } = {}): Promise<void> {
  console.log('=== Codebase Semantic Search — status ===\n');

  console.log('Configuration:');
  console.log(`  Workspace root:   ${CONFIG.workspaceRoot}`);
  console.log(`  Index dirs:       ${CONFIG.indexDirs.join(', ')}`);
  console.log(`  Embedding model:  ${CONFIG.embeddingModel} (${CONFIG.embeddingDimensions}-dim)`);
  console.log(`  Document prefix:  ${JSON.stringify(CONFIG.documentPrefix)}`);
  console.log(`  Query prefix:     ${JSON.stringify(CONFIG.queryPrefix)}`);
  console.log(`  Ollama host:      ${CONFIG.ollamaHost}`);
  console.log(`  Milvus host:      ${CONFIG.milvusHost}:${CONFIG.milvusPort}`);
  console.log(`  Collection:       ${CONFIG.collectionName}`);
  console.log(`  Search server:    ${CONFIG.searchHost}:${CONFIG.searchPort}`);
  console.log(`  MCP HTTP port:    ${CONFIG.mcpPort} (codesearch mcp --http)`);
  console.log(`  MCP server name:  ${CONFIG.mcpServerName}`);
  console.log(
    `  Embedding cache:  ${CONFIG.embeddingCache ? CONFIG.cacheFile : 'off (embeddingCache: false)'}`
      + (CONFIG.embeddingCache ? ` (cap ${CONFIG.embeddingCacheMaxMB} MB; codesearch cache stats)` : ''),
  );
  console.log(`  Tracked branch:   ${describeTracking()}`);
  const t = readTrack();
  const pause = t ? pauseReason(t.branch) : null;
  if (pause) console.log(`                    (watcher paused: ${pause})`);
  if (CONFIG.legacyWatchBranch) console.log(`  watchBranch:      "${CONFIG.legacyWatchBranch}" is no longer used; run codesearch track ${CONFIG.legacyWatchBranch}`);
  console.log('');

  let mismatch = false;
  try {
    try {
      await ensureCollection();
    } catch (err) {
      // status still reports a mismatched collection; it just says so and exits non-zero.
      if (!(err instanceof ModelMismatchError)) throw err;
      mismatch = true;
    }
    const stats = await getCollectionStats();
    const recorded = await getRecordedModel();
    const r = recorded.settings;
    console.log(`Collection: ${stats.count.toLocaleString()} chunks indexed.`);
    console.log(
      `  Built with:       ${r.embeddingModel} (${r.embeddingDimensions}-dim)`
        + (recorded.source === 'assumed' ? '  [assumed: the collection records nothing, so it predates 0.5.0]' : ''),
    );
    console.log(`  Document prefix:  ${JSON.stringify(r.documentPrefix)}`);
    console.log(`  Query prefix:     ${JSON.stringify(r.queryPrefix)}`);
    const diffs = compareSettings(r, configuredModel());
    if (diffs.length > 0) {
      console.error('\nMISMATCH: the config does not match the collection. index, serve, mcp and search will refuse to run:');
      diffs.forEach((d) => console.error(`  - ${d}`));
      mismatch = true;
    }
  } catch (err: any) {
    console.error(`Milvus unreachable: ${err.message}`);
    console.error('  Start it with:  docker compose -f docker-compose.search.yml up -d');
    process.exit(1);
  }
  if (mismatch) process.exit(1);
  if (opts.verify || opts.fix) await verifySection(!!opts.fix);
}

async function verifySection(fix: boolean): Promise<void> {
  console.log('');
  const report = await verifyIndex();
  console.log(formatReport(report));
  if (!report.drift) return;
  if (!fix) process.exit(1);
  const t = readTrack();
  const pause = t ? pauseReason(t.branch) : null;
  if (t && pause) {
    console.error(`\nNot fixing: collection "${CONFIG.collectionName}" tracks ${t.branch}, but ${pause}. Check out ${t.branch} first.`);
    process.exit(1);
  }
  console.log('\nFixing: removing orphaned rows of deleted files, then re-indexing the drifted files...');
  try {
    const commit = headCommit(CONFIG.workspaceRoot);
    const result = await fixDrift(report);
    if (t && !result.stopped) recordIndexedCommit(commit);
  } catch (err) {
    if (err instanceof LockHeldError) {
      console.error(`codesearch status --fix: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  const after = await verifyIndex();
  console.log('\n' + formatReport(after));
  if (after.drift) process.exit(1);
}
