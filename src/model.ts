/**
 * Embedding model settings: which model embeds the chunks and queries, and the prefixes
 * ("prompts") put in front of each text. They're recorded on the collection when it's
 * created. Anything that reads or writes a collection refuses to run when the configured
 * settings differ from the recorded ones: two 768-dim models accept each other's vectors
 * without complaint and just return junk.
 *
 * No imports from config.ts: config uses defaultPrefixes() while it is being built.
 */

export interface ModelSettings {
  embeddingModel: string;
  documentPrefix: string;
  queryPrefix: string;
  embeddingDimensions: number;
}

/**
 * Default prefixes by model (the model name without its tag). Each model was trained with its
 * own prompts:
 * - nomic-embed-text: `search_document: ` / `search_query: ` (unchanged since 0.1).
 * - embeddinggemma: `title: none | text: ` / `task: code retrieval | query: `.
 * Other models get no prefix unless the config sets one.
 */
export const MODEL_PREFIXES: Record<string, { documentPrefix: string; queryPrefix: string }> = {
  'nomic-embed-text': { documentPrefix: 'search_document: ', queryPrefix: 'search_query: ' },
  embeddinggemma: { documentPrefix: 'title: none | text: ', queryPrefix: 'task: code retrieval | query: ' },
};

/** `nomic-embed-text:latest` → `nomic-embed-text`; `library/embeddinggemma:300m` → `embeddinggemma`. */
export function modelFamily(model: string): string {
  return model.split('/').pop()!.split(':')[0];
}

export function defaultPrefixes(model: string): { documentPrefix: string; queryPrefix: string } {
  return MODEL_PREFIXES[modelFamily(model)] ?? { documentPrefix: '', queryPrefix: '' };
}

/** Ollama treats a name without a tag as `:latest`, so those two are the same model. */
function sameModel(a: string, b: string): boolean {
  const norm = (m: string) => (m.includes(':') ? m : `${m}:latest`);
  return norm(a) === norm(b);
}

/**
 * What a collection built before 0.5.0 (which records nothing) was built with: nomic and its
 * prefixes. Its dimensions are read from the vector field.
 */
export function legacySettings(dimensions: number): ModelSettings {
  return { embeddingModel: 'nomic-embed-text', ...MODEL_PREFIXES['nomic-embed-text'], embeddingDimensions: dimensions };
}

/** Human-readable differences between the recorded and configured settings; empty = they match. */
export function compareSettings(recorded: ModelSettings, configured: ModelSettings): string[] {
  const diffs: string[] = [];
  if (!sameModel(recorded.embeddingModel, configured.embeddingModel)) {
    diffs.push(`model: collection "${recorded.embeddingModel}", config "${configured.embeddingModel}"`);
  }
  if (recorded.documentPrefix !== configured.documentPrefix) {
    diffs.push(`documentPrefix: collection ${JSON.stringify(recorded.documentPrefix)}, config ${JSON.stringify(configured.documentPrefix)}`);
  }
  if (recorded.queryPrefix !== configured.queryPrefix) {
    diffs.push(`queryPrefix: collection ${JSON.stringify(recorded.queryPrefix)}, config ${JSON.stringify(configured.queryPrefix)}`);
  }
  if (recorded.embeddingDimensions !== configured.embeddingDimensions) {
    diffs.push(`dimensions: collection ${recorded.embeddingDimensions}, config ${configured.embeddingDimensions}`);
  }
  return diffs;
}

const PROP = {
  model: 'codesearch.embeddingModel',
  documentPrefix: 'codesearch.documentPrefix',
  queryPrefix: 'codesearch.queryPrefix',
  dimensions: 'codesearch.embeddingDimensions',
};

/** Collection properties recording the settings. */
export function settingsToProperties(s: ModelSettings): Record<string, string> {
  return {
    [PROP.model]: s.embeddingModel,
    [PROP.documentPrefix]: s.documentPrefix,
    [PROP.queryPrefix]: s.queryPrefix,
    [PROP.dimensions]: String(s.embeddingDimensions),
  };
}

/** The collection description: the same settings as JSON, for anyone looking in Attu or the SDK. */
export function settingsToDescription(s: ModelSettings): string {
  return JSON.stringify({ codesearch: s });
}

/**
 * Read recorded settings from a collection's properties, else its description. Returns null
 * when the collection records nothing (built before 0.5.0).
 */
export function settingsFromCollection(
  properties: { key: string; value: string }[] | undefined,
  description: string | undefined,
): ModelSettings | null {
  const props = new Map((properties ?? []).map((p) => [p.key, p.value]));
  if (props.has(PROP.model)) {
    return {
      embeddingModel: props.get(PROP.model)!,
      documentPrefix: props.get(PROP.documentPrefix) ?? '',
      queryPrefix: props.get(PROP.queryPrefix) ?? '',
      embeddingDimensions: Number(props.get(PROP.dimensions)),
    };
  }
  try {
    const parsed = JSON.parse(description ?? '')?.codesearch;
    if (parsed && typeof parsed.embeddingModel === 'string') {
      return {
        embeddingModel: parsed.embeddingModel,
        documentPrefix: String(parsed.documentPrefix ?? ''),
        queryPrefix: String(parsed.queryPrefix ?? ''),
        embeddingDimensions: Number(parsed.embeddingDimensions),
      };
    }
  } catch {
    /* not ours */
  }
  return null;
}

export class ModelMismatchError extends Error {
  constructor(
    public readonly collectionName: string,
    public readonly recorded: ModelSettings,
    public readonly configured: ModelSettings,
    public readonly assumed: boolean,
  ) {
    const diffs = compareSettings(recorded, configured);
    super(
      `Collection "${collectionName}" was built with different embedding settings than the config asks for:\n`
        + diffs.map((d) => `  - ${d}`).join('\n')
        + (assumed ? '\n  (The collection records no settings, so it was built before 0.5.0 and is taken to be nomic-embed-text with its old prefixes.)' : '')
        + '\nVectors from different settings are not comparable, so searching or indexing would give wrong results. Either:\n'
        + `  - set embeddingModel / documentPrefix / queryPrefix back to what the collection records,\n`
        + `  - point collectionName at a collection built with these settings, or\n`
        + `  - rebuild this collection with \`codesearch index --full\`.`,
    );
    this.name = 'ModelMismatchError';
  }
}
