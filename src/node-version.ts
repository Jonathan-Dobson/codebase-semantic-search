/**
 * The oldest Node.js major version codesearch runs on. Node 24 is the older of the two
 * supported LTS lines in December 2026 (26 is the newer); 20 is end of life and 22 ends in
 * April 2027. Node 24 also has `node:sqlite` (the embedding cache) without a flag or warning.
 * Keep in step with `engines` in package.json.
 */
export const MIN_NODE_MAJOR = 24;

/** True when `version` (as in `process.version`, e.g. "v24.18.0") is new enough. */
export function nodeSupported(version: string): boolean {
  const major = Number(/^v?(\d+)\./.exec(version)?.[1]);
  return Number.isFinite(major) && major >= MIN_NODE_MAJOR;
}

export function unsupportedNodeMessage(version: string, execPath: string): string {
  return (
    `codesearch needs Node.js ${MIN_NODE_MAJOR} or newer, but this is ${version} (${execPath}).\n`
    + `Install Node ${MIN_NODE_MAJOR} LTS or newer and run codesearch with it. If a service or cron job `
    + `starts codesearch, check which node binary it uses.`
  );
}
