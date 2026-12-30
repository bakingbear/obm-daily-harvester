'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const {
  computeSyncDiff,
  extractImageRefs,
  resolvePluginReleaseAssets,
  shouldDeferMissingMainUpdate,
  buildCardPreservingLocalized,
  classifyHarvestQueueEntry,
  mergeAuditQueue,
  decodeJsonBody,
  cosPutVerified,
  KNOWN_NATIVE_ZH_IDS
} = require('../harvest-daily');

function makeMockFetch(routes) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const handler = routes[url];
    if (handler === undefined) return { ok: false, status: 404, buf: null };
    if (typeof handler === 'function') return handler(url);
    if (handler === null) return { ok: false, status: 404, buf: null };
    const buf = Buffer.isBuffer(handler) ? handler : Buffer.from(typeof handler === 'string' ? handler : JSON.stringify(handler), 'utf8');
    return { ok: true, status: 200, buf };
  };
  return { fetchFn, calls };
}

test('resolvePluginReleaseAssets: happy path uses releases/latest and skips GitHub API', async () => {
  const repo = 'acme/happy-plugin';
  const { fetchFn, calls } = makeMockFetch({
    [`https://github.com/${repo}/releases/latest/download/manifest.json`]: { id: 'happy', version: '2.1.0' },
    [`https://github.com/${repo}/releases/latest/download/main.js`]: 'console.log("ok");',
    [`https://github.com/${repo}/releases/latest/download/styles.css`]: '.happy { color: red; }'
  });
  const res = await resolvePluginReleaseAssets(repo, { kind: 'updated', oldCard: { v: '2.0.0' }, fetchFn });
  assert.equal(res.source, 'releases-latest');
  assert.equal(res.version, '2.1.0');
  assert.equal(res.resolvedTag, '');
  assert.ok(res.mainBuf && res.mainBuf.length > 0);
  assert.ok(res.cssBuf && res.cssBuf.length > 0);
  assert.equal(calls.some((u) => u.includes('api.github.com')), false);
});

test('resolvePluginReleaseAssets: broken releases/latest falls back to HEAD manifest version tag', async () => {
  const repo = 'jackcipher/obsidian-lightbox';
  const { fetchFn } = makeMockFetch({
    [`https://github.com/${repo}/releases/latest/download/manifest.json`]: { id: 'lightbox', version: '1.1.2' },
    [`https://github.com/${repo}/releases/latest/download/main.js`]: null,
    [`https://raw.githubusercontent.com/${repo}/HEAD/manifest.json`]: { id: 'lightbox', version: '1.1.1' },
    [`https://github.com/${repo}/releases/download/1.1.1/main.js`]: '/* lightbox 1.1.1 */',
    [`https://github.com/${repo}/releases/download/1.1.1/manifest.json`]: { id: 'lightbox', version: '1.1.1' },
    [`https://github.com/${repo}/releases/download/1.1.1/styles.css`]: null
  });
  const res = await resolvePluginReleaseAssets(repo, { kind: 'repair-missing-main', oldCard: { v: '1.1.1', L: 0 }, fetchFn });
  assert.equal(res.source, 'release-tag');
  assert.equal(res.version, '1.1.1');
  assert.equal(res.resolvedTag, '1.1.1');
  assert.equal(res.mainBuf.toString('utf8'), '/* lightbox 1.1.1 */');
});

test('resolvePluginReleaseAssets: empty latest and bumped HEAD manifest fall back to Releases API', async () => {
  const repo = 'gaetanmuck/obsidian-flashcard-learning';
  const { fetchFn } = makeMockFetch({
    [`https://github.com/${repo}/releases/latest/download/manifest.json`]: null,
    [`https://raw.githubusercontent.com/${repo}/HEAD/manifest.json`]: { id: 'flashcard-learning', version: '2.0.1' },
    [`https://github.com/${repo}/releases/download/2.0.1/main.js`]: null,
    [`https://github.com/${repo}/releases/download/v2.0.1/main.js`]: null,
    [`https://api.github.com/repos/${repo}/releases?per_page=8`]: [
      { tag_name: '2.0.2-draft', draft: true, prerelease: false, assets: [{ name: 'main.js', browser_download_url: 'https://example.invalid/draft/main.js' }] },
      { tag_name: '2.0.1', draft: false, prerelease: false, assets: [] },
      {
        tag_name: '2.0.0',
        draft: false,
        prerelease: false,
        body: 'Fixed spaced repetition timer',
        assets: [
          { name: 'main.js', browser_download_url: 'https://example.invalid/2.0.0/main.js' },
          { name: 'manifest.json', browser_download_url: 'https://example.invalid/2.0.0/manifest.json' },
          { name: 'styles.css', browser_download_url: 'https://example.invalid/2.0.0/styles.css' }
        ]
      }
    ],
    'https://example.invalid/2.0.0/main.js': '/* flashcard 2.0.0 */',
    'https://example.invalid/2.0.0/manifest.json': { id: 'flashcard-learning', version: '2.0.0' },
    'https://example.invalid/2.0.0/styles.css': '.fc {}'
  });
  const res = await resolvePluginReleaseAssets(repo, { kind: 'repair-missing-main', oldCard: { v: '2.0.0', L: 0 }, fetchFn });
  assert.equal(res.source, 'releases-api');
  assert.equal(res.version, '2.0.0');
  assert.equal(res.resolvedTag, '2.0.0');
  assert.equal(res.inlineReleaseNotes, 'Fixed spaced repetition timer');
  assert.equal(res.mainBuf.toString('utf8'), '/* flashcard 2.0.0 */');
  assert.equal(res.cssBuf.toString('utf8'), '.fc {}');
});

test('resolvePluginReleaseAssets: stalled releases/latest falls back to v-prefixed release tag', async () => {
  const repo = 'acme/stalled-plugin';
  const { fetchFn } = makeMockFetch({
    [`https://github.com/${repo}/releases/latest/download/manifest.json`]: { id: 'stalled', version: '1.2.0' },
    [`https://raw.githubusercontent.com/${repo}/HEAD/manifest.json`]: { id: 'stalled', version: '1.3.0' },
    [`https://github.com/${repo}/releases/download/1.3.0/main.js`]: null,
    [`https://github.com/${repo}/releases/download/v1.3.0/main.js`]: '/* v1.3.0 */',
    [`https://github.com/${repo}/releases/download/v1.3.0/manifest.json`]: { id: 'stalled', version: '1.3.0' }
  });
  const res = await resolvePluginReleaseAssets(repo, { kind: 'updated', oldCard: { v: '1.2.0', L: 1 }, fetchFn });
  assert.equal(res.source, 'release-tag');
  assert.equal(res.version, '1.3.0');
  assert.equal(res.resolvedTag, 'v1.3.0');
  assert.equal(res.mainBuf.toString('utf8'), '/* v1.3.0 */');
});

test('shouldDeferMissingMainUpdate only defers updated plugins that previously had main.js', () => {
  assert.equal(shouldDeferMissingMainUpdate({ kind: 'updated', oldCard: { L: 1 }, hasMain: false }), true);
  assert.equal(shouldDeferMissingMainUpdate({ kind: 'updated', oldCard: { L: 0 }, hasMain: false }), false);
  assert.equal(shouldDeferMissingMainUpdate({ kind: 'added', oldCard: null, hasMain: false }), false);
  assert.equal(shouldDeferMissingMainUpdate({ kind: 'updated', oldCard: { L: 1 }, hasMain: true }), false);
});

test('extractImageRefs covers all 5 syntaxes and skips code blocks and footnotes', () => {
  const md = [
    '![inline](assets/foo_(1).png)',
    '![][cov-badge]',
    '<img src=\'img/single.webp\'>',
    '<picture><source srcset="img/dark.png 1x, img/dark@2x.png 2x"></picture>',
    '![[vault/demo.png|300]]',
    '![[notes/readme.md]]',
    '```md',
    '![ignored](code/block.png)',
    '```',
    'Inline `![ignored-inline](code/inline.png)` text.',
    '',
    '[cov-badge]: ./badges/coverage.svg',
    '[^1]: https://example.invalid/footnote.png',
    '![^1]'
  ].join('\n');
  const refs = [...extractImageRefs(md)];
  assert.ok(refs.includes('assets/foo_(1).png'));
  assert.ok(refs.includes('./badges/coverage.svg'));
  assert.ok(refs.includes('img/single.webp'));
  assert.ok(refs.includes('img/dark.png'));
  assert.ok(refs.includes('img/dark@2x.png'));
  assert.ok(refs.includes('vault/demo.png'));
  assert.equal(refs.includes('notes/readme.md'), false);
  assert.equal(refs.includes('code/block.png'), false);
  assert.equal(refs.includes('code/inline.png'), false);
  assert.equal(refs.includes('https://example.invalid/footnote.png'), false);
});

test('computeSyncDiff classifies added, updated, statsOnly (including name/author drift), missingMain, and removed', () => {
  const officialList = [
    { id: 'brand-new', name: 'New', author: 'A', repo: 'u/new' },
    { id: 'ver-bump', name: 'Bump', author: 'B', repo: 'u/bump' },
    { id: 'meta-drift', name: 'Renamed Plugin', author: 'New Author', repo: 'u/meta' },
    { id: 'no-main', name: 'NoMain', author: 'C', repo: 'u/nomain' }
  ];
  const officialStats = {
    'brand-new': { downloads: 10, updated: 100 },
    'ver-bump': { downloads: 50, updated: 200 },
    'meta-drift': { downloads: 30, updated: 150 },
    'no-main': { downloads: 40, updated: 120 }
  };
  const existingCatalog = [
    { i: 'ver-bump', n: 'Bump', a: 'B', dl: 50, up: 100, L: 1, r: 'u/bump' },
    { i: 'meta-drift', n: 'Old Name', a: 'Old Author', dl: 30, up: 150, L: 1, r: 'u/meta' },
    { i: 'no-main', n: 'NoMain', a: 'C', dl: 40, up: 120, L: 0, r: 'u/nomain' },
    { i: 'gone', n: 'Gone', a: 'D', dl: 5, up: 10, L: 1, r: 'u/gone' }
  ];
  const diff = computeSyncDiff(officialList, officialStats, existingCatalog);
  assert.deepEqual(diff.added.map((x) => x.p.id), ['brand-new']);
  assert.deepEqual(diff.updated.map((x) => x.p.id), ['ver-bump']);
  assert.deepEqual(diff.statsOnly.map((x) => x.p.id), ['meta-drift']);
  assert.deepEqual(diff.missingMain.map((x) => x.p.id), ['no-main']);
  assert.deepEqual(diff.removed, ['gone']);
});

test('classifyHarvestQueueEntry: brand-new low-dl plugin always gets needsI18n=true and needsDocs=true', () => {
  const q = classifyHarvestQueueEntry({
    id: 'tiny-new',
    name: 'Tiny New',
    repo: 'acme/tiny-new',
    kind: 'added',
    dl: 15,
    rank: 9500,
    oldCard: null,
    version: '1.0.0',
    hasMain: true,
    mainSha: 'abc1234567890000',
    vaultSize: 1200,
    hasExistingPack: false,
    needsDocs: true,
    docChangeTypes: ['desc', 'readme'],
    bootstrapMinDl: 5000,
    bootstrapNewPlugins: true
  });
  assert.ok(q);
  assert.equal(q.needsI18n, true);
  assert.equal(q.needsDocs, true);
  assert.equal(q.priority, 'P1');
  assert.equal(q.needsRealAudit, false);
  assert.equal(q.isTop300, false);
  assert.ok(q.changeTypes.includes('newPlugin'));
  assert.ok(q.changeTypes.includes('code'));
  assert.ok(q.reasons.includes('server_i18n_new_plugin'));
});

test('classifyHarvestQueueEntry: Top 300 code change elevates to P0 + needsRealAudit=true', () => {
  const q = classifyHarvestQueueEntry({
    id: 'hot-plugin',
    name: 'Hot Plugin',
    repo: 'acme/hot',
    kind: 'updated',
    dl: 80000,
    rank: 18,
    oldCard: { v: '1.0.0', mainSha: 'oldsha0000000001', z: 5000 },
    version: '1.1.0',
    hasMain: true,
    mainSha: 'newsha0000000002',
    vaultSize: 5200,
    hasExistingPack: true,
    needsDocs: true,
    docChangeTypes: ['releaseNote']
  });
  assert.ok(q);
  assert.equal(q.isTop300, true);
  assert.equal(q.priority, 'P0');
  assert.equal(q.codeChanged, true);
  assert.equal(q.needsI18n, true);
  assert.equal(q.needsRealAudit, true);
  assert.equal(q.prevVersion, '1.0.0');
  assert.ok(q.reasons.includes('top300_code_changed'));
});

test('classifyHarvestQueueEntry: Top 300 readme-only update skips needsI18n and real audit', () => {
  const q = classifyHarvestQueueEntry({
    id: 'readme-only',
    name: 'Readme Only',
    repo: 'acme/readme',
    kind: 'updated',
    dl: 80000,
    rank: 18,
    oldCard: { v: '1.0.0', mainSha: 'samesha000000001', z: 5000 },
    version: '1.0.0',
    hasMain: true,
    mainSha: 'samesha000000001',
    vaultSize: 5000,
    hasExistingPack: true,
    needsDocs: true,
    docChangeTypes: ['readme']
  });
  assert.ok(q);
  assert.equal(q.codeChanged, false);
  assert.equal(q.needsI18n, false);
  assert.equal(q.needsDocs, true);
  assert.equal(q.needsRealAudit, false);
  assert.equal(q.priority, 'P2');
  assert.deepEqual(q.changeTypes, ['readme']);
});

test('classifyHarvestQueueEntry: default bootstrapMinDl=0 queues updated low-dl plugin on code change', () => {
  const updCode = classifyHarvestQueueEntry({
    id: 'tiny-updated',
    name: 'Tiny Updated',
    repo: 'acme/tiny-updated',
    kind: 'updated',
    dl: 12,
    rank: 9800,
    oldCard: { v: '1.0.0', mainSha: 'oldsha0000000001', z: 1200 },
    version: '1.0.1',
    hasMain: true,
    mainSha: 'newsha0000000002',
    vaultSize: 1300,
    hasExistingPack: false,
    needsDocs: true,
    docChangeTypes: ['releaseNote']
  });
  assert.ok(updCode);
  assert.equal(updCode.needsI18n, true);
  assert.equal(updCode.priority, 'P1');
  assert.ok(updCode.reasons.includes('server_i18n_bootstrap_deferred'));

  const updDocsOnly = classifyHarvestQueueEntry({
    id: 'tiny-docs-only',
    name: 'Tiny Docs Only',
    repo: 'acme/tiny-docs-only',
    kind: 'updated',
    dl: 12,
    rank: 9800,
    oldCard: { v: '1.0.0', mainSha: 'samesha000000001', z: 1200 },
    version: '1.0.0',
    hasMain: true,
    mainSha: 'samesha000000001',
    vaultSize: 1200,
    hasExistingPack: false,
    needsDocs: true,
    docChangeTypes: ['readme']
  });
  assert.ok(updDocsOnly);
  assert.equal(updDocsOnly.needsI18n, false);
  assert.equal(updDocsOnly.priority, 'P2');

  const disabled = classifyHarvestQueueEntry({
    id: 'tiny-disabled',
    name: 'Tiny Disabled',
    repo: 'acme/tiny-disabled',
    kind: 'updated',
    dl: 12,
    rank: 9800,
    oldCard: { v: '1.0.0', mainSha: 'oldsha0000000001', z: 1200 },
    version: '1.0.1',
    hasMain: true,
    mainSha: 'newsha0000000002',
    vaultSize: 1300,
    hasExistingPack: false,
    needsDocs: true,
    docChangeTypes: ['releaseNote'],
    bootstrapMinDl: -1
  });
  assert.ok(disabled);
  assert.equal(disabled.needsI18n, false);
  assert.equal(disabled.priority, 'P2');

  const highGate = classifyHarvestQueueEntry({
    id: 'tiny-high-gate',
    name: 'Tiny High Gate',
    repo: 'acme/tiny-high-gate',
    kind: 'updated',
    dl: 12,
    rank: 9800,
    oldCard: { v: '1.0.0', mainSha: 'oldsha0000000001', z: 1200 },
    version: '1.0.1',
    hasMain: true,
    mainSha: 'newsha0000000002',
    vaultSize: 1300,
    hasExistingPack: false,
    needsDocs: true,
    docChangeTypes: ['releaseNote'],
    bootstrapMinDl: 5000
  });
  assert.ok(highGate);
  assert.equal(highGate.needsI18n, false);
  assert.equal(highGate.priority, 'P2');
});

test('classifyHarvestQueueEntry fallback without mainSha + mergeAuditQueue unions changeTypes', () => {
  const built = buildCardPreservingLocalized({
    p: { id: 'legacy', name: 'Legacy', author: 'A', description: 'desc', repo: 'u/legacy' },
    oldCard: { v: '1.0.0', z: 4000 },
    manifestJson: { version: '1.1.0' },
    dl: 1000,
    up: 200,
    vaultRes: { hasMain: true, size: 4200 },
    readme: '# hi',
    imgs: undefined,
    vers: [],
    mainSha: 'sha1111222233334'
  });
  assert.equal(built.card.mainSha, 'sha1111222233334');
  assert.ok(built.docChangeTypes.includes('readme'));

  const qLegacy = classifyHarvestQueueEntry({
    id: 'legacy',
    name: 'Legacy',
    kind: 'updated',
    dl: 1000,
    rank: 500,
    oldCard: { v: '1.0.0', z: 4000 },
    version: '1.1.0',
    hasMain: true,
    mainSha: 'sha1111222233334',
    vaultSize: 4200,
    hasExistingPack: true,
    needsDocs: true,
    docChangeTypes: ['readme']
  });
  assert.equal(qLegacy.codeChanged, true);
  assert.equal(qLegacy.needsI18n, true);

  const merged = mergeAuditQueue(
    [{ id: 'legacy', priority: 'P2', dl: 1000, changeTypes: ['readme'], isTop300: false, needsDocs: true, needsI18n: false, updatedAt: '2026-12-28T00:00:00Z' }],
    [{ id: 'legacy', priority: 'P0', dl: 1500, rank: 120, changeTypes: ['code'], isTop300: true, needsDocs: false, needsI18n: true, needsRealAudit: true, updatedAt: '2026-12-28T01:00:00Z' }],
    { nowMs: Date.parse('2026-12-28T02:00:00Z') }
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].priority, 'P0');
  assert.equal(merged[0].isTop300, true);
  assert.equal(merged[0].rank, 120);
  assert.equal(merged[0].needsRealAudit, true);
  assert.deepEqual(merged[0].changeTypes.sort(), ['code', 'readme']);
});

test('decodeJsonBody & cosPutVerified({ gzip: true }) round-trip gzip payload and headers', async () => {
  const sample = [{ i: 'demo', n: 'Demo', dl: 100 }];
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(sample), 'utf8'));
  assert.deepEqual(decodeJsonBody(gz), sample);
  assert.deepEqual(decodeJsonBody(Buffer.from(JSON.stringify(sample), 'utf8')), sample);

  const stored = new Map();
  const storedHeaders = new Map();
  const mockCos = {
    async head(k) {
      if (!stored.has(k)) return { status: 404, headers: {} };
      const h = storedHeaders.get(k) || {};
      return { status: 200, headers: { 'content-length': String(stored.get(k).length), ...(h['content-encoding'] ? { 'content-encoding': h['content-encoding'] } : {}) } };
    },
    async request({ method, key, body, headers }) {
      if (method === 'PUT') {
        stored.set(key, Buffer.from(body));
        storedHeaders.set(key, { ...(headers || {}) });
        return { status: 200 };
      }
      return { status: 404 };
    }
  };
  await cosPutVerified(mockCos, 'data/catalog.json', Buffer.from(JSON.stringify(sample), 'utf8'), 'application/json; charset=utf-8', 'public, max-age=300', {}, { gzip: true });
  const wire = stored.get('data/catalog.json');
  assert.equal(wire[0], 0x1f);
  assert.equal(wire[1], 0x8b);
  assert.equal(storedHeaders.get('data/catalog.json')['content-encoding'], 'gzip');
  assert.deepEqual(decodeJsonBody(wire), sample);
});

test('classifyHarvestQueueEntry exempts known native-zh Top 300 plugins from P0/needsRealAudit', () => {
  assert.ok(KNOWN_NATIVE_ZH_IDS.has('obsidian-excalidraw-plugin'));
  assert.ok(KNOWN_NATIVE_ZH_IDS.has('obsidian-kanban'));
  const q = classifyHarvestQueueEntry({
    id: 'obsidian-excalidraw-plugin',
    name: 'Excalidraw',
    kind: 'updated',
    dl: 9500000,
    rank: 1,
    oldCard: { v: '2.0.0', mainSha: 'old1' },
    version: '2.1.0',
    hasMain: true,
    mainSha: 'new2',
    vaultSize: 9000000,
    hasExistingPack: false,
    needsDocs: true,
    docChangeTypes: ['releaseNote']
  });
  assert.ok(q);
  assert.equal(q.needsI18n, false);
  assert.equal(q.needsRealAudit, false);
  assert.equal(q.priority, 'P2');
  assert.equal(q.needsDocs, true);
});

test('classifyHarvestQueueEntry skips needsI18n on unpacked high-dl plugin when only readme changed', () => {
  const q = classifyHarvestQueueEntry({
    id: 'unpacked-high-dl',
    name: 'Unpacked High DL',
    kind: 'updated',
    dl: 25000,
    rank: 250,
    oldCard: { v: '1.0.0', mainSha: 'same123456789012', z: 2000 },
    version: '1.0.0',
    hasMain: true,
    mainSha: 'same123456789012',
    vaultSize: 2000,
    hasExistingPack: false,
    needsDocs: true,
    docChangeTypes: ['readme']
  });
  assert.ok(q);
  assert.equal(q.codeChanged, false);
  assert.equal(q.needsI18n, false);
  assert.equal(q.needsRealAudit, false);
  assert.equal(q.needsDocs, true);
  assert.equal(q.priority, 'P2');
});

test('mergeAuditQueue default maxItems accommodates 500 items without truncating at 400', () => {
  const nowIso = '2026-12-29T00:00:00Z';
  const items = Array.from({ length: 500 }, (_, i) => ({
    id: `plugin-${i}`,
    priority: 'P2',
    dl: 1000 - i,
    needsI18n: false,
    needsDocs: true,
    updatedAt: nowIso
  }));
  const merged = mergeAuditQueue([], items, { nowMs: Date.parse(nowIso) });
  assert.equal(merged.length, 500);
});
