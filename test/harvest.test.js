'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeSyncDiff,
  extractImageRefs,
  resolvePluginReleaseAssets,
  shouldDeferMissingMainUpdate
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
