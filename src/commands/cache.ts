import { CONFIG } from '../config.js';
import { openEmbedCache, cacheSupported, type EmbedCache } from '../embed-cache.js';

const MB = 1024 * 1024;
const mb = (n: number) => `${(n / MB).toFixed(1)} MB`;

async function open(): Promise<EmbedCache> {
  if (!(await cacheSupported())) {
    console.error(`codesearch cache: this Node (${process.version}) has no node:sqlite; the embedding cache needs Node 22.13+.`);
    process.exit(1);
  }
  const cache = await openEmbedCache(CONFIG.cacheFile, (m) => console.error(m));
  if (!cache) process.exit(1);
  return cache;
}

export async function cacheStatsCommand(): Promise<void> {
  const cache = await open();
  try {
    const s = cache.stats();
    console.log(`Embedding cache for collection "${CONFIG.collectionName}":`);
    console.log(`  File:      ${s.file}${CONFIG.embeddingCache ? '' : '  (embeddingCache is false: not used when indexing)'}`);
    console.log(`  Vectors:   ${s.entries.toLocaleString()} (${mb(s.vectorBytes)} of vector data, ${mb(s.fileBytes)} on disk)`);
    console.log(`  Cap:       ${CONFIG.embeddingCacheMaxMB} MB (embeddingCacheMaxMB)`);
    for (const m of s.byModel) console.log(`  ${m.model}: ${m.entries.toLocaleString()}`);
  } finally {
    cache.close();
  }
}

export async function cachePruneCommand(opts: { maxMb?: number }): Promise<void> {
  const maxMb = opts.maxMb ?? CONFIG.embeddingCacheMaxMB;
  if (!Number.isFinite(maxMb) || maxMb < 0) {
    console.error('codesearch cache prune: --max-mb must be a number of MB, 0 or more.');
    process.exit(1);
  }
  const cache = await open();
  try {
    const before = cache.stats();
    const removed = cache.prune(maxMb * MB, { vacuum: true });
    const after = cache.stats();
    console.log(
      `Removed ${removed.toLocaleString()} least recently used vector(s); ${after.entries.toLocaleString()} left. `
        + `On disk: ${mb(before.fileBytes)} -> ${mb(after.fileBytes)}.`,
    );
  } finally {
    cache.close();
  }
}

export async function cacheClearCommand(): Promise<void> {
  const cache = await open();
  try {
    const n = cache.clear();
    console.log(`Removed all ${n.toLocaleString()} vector(s) from ${CONFIG.cacheFile}.`);
  } finally {
    cache.close();
  }
}
