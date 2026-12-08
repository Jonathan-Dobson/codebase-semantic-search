import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  statusFromText,
  replacementsFromIndex,
  resolveStatusRules,
  StatusResolver,
  statusLabel,
} from '../src/status.js';

const H = 20;

test('a bold Status line saying superseded, with a date and a link', () => {
  const text = '# Old\n\n> **Status (2026-11-17):** superseded by [the landscape](ETL_LANDSCAPE.md#top).\n';
  assert.deepEqual(statusFromText(text, 'docs/etl/OLD.md', H), {
    status: 'superseded',
    statusDate: '2026-11-17',
    supersededBy: 'docs/etl/ETL_LANDSCAPE.md',
  });
});

test('the keyword may wrap onto the next line of the same blockquote', () => {
  const text = '# Map\n\n> **Status (2026-11-17):** a record of 2026-10-13 to 10-15,\n> superseded. See [now](../NOW.md).\n';
  const s = statusFromText(text, 'docs/superset/MAP.md', H);
  assert.equal(s?.status, 'superseded');
  assert.equal(s?.supersededBy, 'docs/NOW.md');
});

test('partly superseded is its own status', () => {
  const text = '> **Status (2026-11-17):** partly superseded. The model below was reverted.\n';
  assert.equal(statusFromText(text, 'docs/etl/X.md', H)?.status, 'partly-superseded');
  const text2 = '> **Status (2026-11-17):** done, and partly superseded.\n';
  assert.equal(statusFromText(text2, 'docs/x/Y.md', H)?.status, 'partly-superseded');
});

test('a bold Superseded opener and a Superseded heading both count', () => {
  assert.equal(
    statusFromText("> **Superseded as a description of today's pipeline** (marked 2026-12-03).\n", 'a.md', H)?.status,
    'superseded',
  );
  assert.equal(statusFromText('> ## SUPERSEDED AS A DECISION, KEPT AS A VERIFIED FACT\n', 'a.md', H)?.status, 'superseded');
});

test('a warning sign before the bold or the heading text still counts', () => {
  const s = statusFromText('> ⚠️ **Superseded** by [`INV.md`](../../infrastructure/INV.md).\n', 'docs/archive/infrastructure/MAP.md', H);
  assert.deepEqual(s, { status: 'superseded', supersededBy: 'docs/infrastructure/INV.md' });
  assert.equal(statusFromText('> ## ⚠ Superseded for the current audience\n', 'a.md', H)?.status, 'superseded');
  assert.equal(statusFromText('**Status:** SUPERSEDED IN PART (2026-10-22). Kept as the design record.\n', 'a.md', H)?.status, 'partly-superseded');
});

test('an issue number names the replacement when there is no link', () => {
  const s = statusFromText('> **Status (2026-12-01):** superseded by #2017.\n', 'a.md', H);
  assert.equal(s?.supersededBy, '#2017');
});

test('a status line that is not about superseding is current', () => {
  assert.equal(statusFromText('> **Status (2026-12-08):** proposed, waiting for review.\n', 'a.md', H), undefined);
});

test('the word superseded in body text, a list item or a table is not a status line', () => {
  assert.equal(statusFromText('These plans are superseded.\n', 'a.md', H), undefined);
  assert.equal(statusFromText('> - **Item 1, email dispatch: superseded.** Now sent by the API.\n', 'a.md', H), undefined);
  assert.equal(statusFromText('| id | supersedes / superseded-by |\n', 'a.md', H), undefined);
  // A rule about superseded feed files, not a status line (ultravisit-etl gotchas.md).
  assert.equal(statusFromText('- **Superseded files go in `_superseded/`** (#926). Each phase imports every file.\n', 'a.md', H), undefined);
});

test('a list under a status line describes parts, not the file', () => {
  const text =
    '> **Status 2026-10-23** (index: [README](README.md)):\n' +
    '> - **Task 3:** obsolete. That role is now a deletion candidate.\n' +
    '> - **Task 4:** superseded by the D9 permissions boundary.\n';
  assert.equal(statusFromText(text, 'docs/iam/H.md', H), undefined);
});

test('superseded words only count in the first sentence of the status line', () => {
  const text =
    '> **Status (2026-11-17):** the first slice is merged and on master (#647). Superseded statements in the\n' +
    '> dated sections: federation is on for dev-ai.\n';
  assert.equal(statusFromText(text, 'docs/m/SPEC.md', H), undefined);
});

test('a link to code is evidence, not the replacement', () => {
  const text =
    '> **Status (2026-11-17):** partly superseded. The model below was reverted: see\n' +
    '> [`importEligibility.ts:1233`](../../server/src/importEligibility.ts). Re-runs resumed (see [`CHANGELOG.md`](CHANGELOG.md)).\n';
  assert.deepEqual(statusFromText(text, 'docs/etl/M.md', H), { status: 'partly-superseded', statusDate: '2026-11-17' });
});

test('the replacement in the second sentence is found', () => {
  const text = "> **Superseded as a description of today's pipeline** (marked 2026-12-03). The current pipeline is in\n> [CI_CD_GUIDE.md](CI_CD_GUIDE.md).\n";
  assert.equal(statusFromText(text, 'docs/infrastructure/P.md', H)?.supersededBy, 'docs/infrastructure/CI_CD_GUIDE.md');
});

test('"Current state:" names the replacement over an issue mentioned in passing', () => {
  const text =
    '> **Status (2026-11-17):** a record of 2026-10-13 to 10-15, superseded. It predates the release button (#1411).\n' +
    '> Current state: [`HOW.md`](HOW.md).\n';
  assert.equal(statusFromText(text, 'docs/superset/MAP.md', H)?.supersededBy, 'docs/superset/HOW.md');
});

test('"Current state:" wins over a document cited as evidence', () => {
  const text =
    '> **Status (2026-11-17):** superseded. The rollout finished on 2026-11-09\n' +
    '> ([`RELEASE_PLAN.md`](../../superset/RELEASE_PLAN.md)). Current state: [`HOW.md`](../../superset/HOW.md).\n';
  assert.equal(statusFromText(text, 'docs/archive/superset/H.md', H)?.supersededBy, 'docs/superset/HOW.md');
});

test('only the first headerLines lines are read', () => {
  const text = 'x\n'.repeat(25) + '> **Status (2026-01-01):** superseded.\n';
  assert.equal(statusFromText(text, 'a.md', H), undefined);
});

test('an index line maps an archived file to its replacement', () => {
  const idx =
    '- [UV Data Dictionary](archive/application/UV_DD.md): vendor export; superseded by the generated [`DATA_DICTIONARY.csv`](DATA_DICTIONARY.csv)\n' +
    '- [Mock plan](archive/rpm/MOCK.md): superseded in part; the mock that shipped is [x](../tools/x/README.md)\n';
  const m = replacementsFromIndex(idx, 'docs/README.md');
  assert.equal(m.get('docs/archive/application/UV_DD.md'), 'docs/DATA_DICTIONARY.csv');
  assert.equal(m.has('docs/archive/rpm/MOCK.md'), false);
});

test('rules from a hand-edited config are normalised', () => {
  const r = resolveStatusRules({ archivePaths: ['./docs/archive/', 3, ''], penalty: 5, headerLines: -1 });
  assert.deepEqual(r.archivePaths, ['docs/archive/']);
  assert.equal(r.penalty, 0.9);
  assert.equal(r.headerLines, 20);
});

test('the resolver: archive path, own status line, index fallback, cache refresh', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'status-'));
  const w = (p: string, t: string) => {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), t);
  };
  w('docs/README.md', '- [Old](archive/OLD.md): superseded by [New](NEW.md)\n');
  w('docs/archive/OLD.md', '# Old\n');
  w('docs/archive/OWN.md', '> **Status (2026-10-01):** superseded by [B](../B.md).\n');
  w('docs/A.md', '# A\n');
  w('src/a.ts', 'export {}\n');
  const r = new StatusResolver(root, resolveStatusRules({ archivePaths: ['docs/archive/'], indexFiles: ['docs/README.md'] }));
  assert.deepEqual(r.get('docs/archive/OLD.md'), { status: 'archived', supersededBy: 'docs/NEW.md' });
  assert.deepEqual(r.get('docs/archive/OWN.md'), { status: 'archived', statusDate: '2026-10-01', supersededBy: 'docs/B.md' });
  assert.deepEqual(r.get('docs/A.md'), { status: 'current' });
  assert.deepEqual(r.get('src/a.ts'), { status: 'current' });
  assert.deepEqual(r.get('missing.md'), { status: 'current' });
  w('docs/A.md', '# A\n\n> **Status (2026-12-08):** superseded by [C](C.md), longer now.\n');
  assert.equal(r.get('docs/A.md').status, 'superseded');
  fs.rmSync(root, { recursive: true, force: true });
});

test('labels', () => {
  assert.equal(statusLabel({ status: 'current' }), undefined);
  assert.equal(statusLabel({ status: 'superseded', supersededBy: 'docs/B.md', statusDate: '2026-11-17' }), '[SUPERSEDED by docs/B.md, 2026-11-17]');
  assert.equal(statusLabel({ status: 'partly-superseded' }), '[PARTLY SUPERSEDED]');
  assert.equal(statusLabel({ status: 'archived', supersededBy: 'docs/B.md' }), '[ARCHIVED, superseded by docs/B.md]');
  assert.equal(statusLabel({ status: 'archived' }), '[ARCHIVED]');
});
