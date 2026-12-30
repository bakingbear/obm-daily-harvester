#!/usr/bin/env node
'use strict';
/**
 * harvest-daily.js — Pure generic Obsidian community plugin harvester & object-storage archiver.
 *
 * Scope:
 *   - ZERO translation prompts, ZERO LLM calls, ZERO hardcoded bucket/IP/secrets.
 *   - Fetches public Obsidian plugin metadata, releases, README, and images from GitHub.
 *   - Uploads assets to S3/COS-compatible storage and preserves any existing localized card fields.
 *   - Writes a compact change queue (data/health/fui-audit-queue.json) for downstream processing.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const sharp = require('sharp');
const { Cos, loadCreds } = require('./lib/cos');
const { validateImage, urlHash, TYPES, parseArgs } = require('./lib/image-utils');

const UA = 'obm-daily-harvester/1.0 (+public-plugin-archiver)';
const DISPLAY_VERSION_LIMIT = 5;
const OFFICIAL_PLUGINS_URL = 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugins.json';
const OFFICIAL_STATS_URL = 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugin-stats.json';
const MULTIPART_THRESHOLD = 1024 * 1024;
const MULTIPART_PART_SIZE = 1024 * 1024;
const LARGE_UPLOAD_THRESHOLD = 512 * 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256Str = (s) => crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex');
const md5Hex = (buf) => crypto.createHash('md5').update(buf).digest('hex');
const hasZh = (s) => /[\u4e00-\u9fa5]/.test(String(s || ''));

const CRC64_POLY = 0xC96C5795D7870F42n;
const CRC64_TABLE = new BigUint64Array(256);
for (let i = 0; i < 256; i++) {
  let c = BigInt(i);
  for (let k = 0; k < 8; k++) c = (c & 1n) ? ((c >> 1n) ^ CRC64_POLY) : (c >> 1n);
  CRC64_TABLE[i] = c;
}
function crc64Ecma(buf) {
  let crc = 0xFFFFFFFFFFFFFFFFn;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC64_TABLE[Number((crc ^ BigInt(buf[i])) & 0xFFn)] ^ (crc >> 8n);
  }
  return (crc ^ 0xFFFFFFFFFFFFFFFFn).toString();
}

function createConcurrencyLimit(maxConc = 2) {
  let active = 0;
  const waiters = [];
  return async function runLimited(fn) {
    if (active >= maxConc) await new Promise((resolve) => waiters.push(resolve));
    active++;
    try { return await fn(); }
    finally {
      active--;
      if (waiters.length > 0) waiters.shift()();
    }
  };
}

const limitLargeUpload = createConcurrencyLimit(2);

function loadCosClient(keyFileArg = '') {
  let creds = {
    SecretId: String(process.env.COS_SECRET_ID || '').trim(),
    SecretKey: String(process.env.COS_SECRET_KEY || '').trim(),
    Bucket: String(process.env.COS_BUCKET || '').trim(),
    Region: String(process.env.COS_REGION || '').trim()
  };
  if ((!creds.SecretId || !creds.SecretKey || !creds.Bucket || !creds.Region) && keyFileArg && fs.existsSync(keyFileArg)) {
    creds = Object.assign(creds, loadCreds(keyFileArg));
  }
  if (!creds.SecretId || !creds.SecretKey || !creds.Bucket || !creds.Region) {
    throw new Error('Missing required env vars: COS_SECRET_ID, COS_SECRET_KEY, COS_BUCKET, COS_REGION');
  }
  return new Cos({
    ...creds,
    Accelerate: process.env.COS_ACCELERATE === '1' || process.env.COS_ACCELERATE === 'true'
  });
}

async function politeFetch(url, { maxBytes = 25 * 1048576, timeoutMs = 25000, accept = '*/*', retries = 3, githubAuth = false } = {}) {
  const isOfficialApi = /^https:\/\/api\.github\.com(?:\/|$)/i.test(url);
  const headers = { 'User-Agent': UA, Accept: accept };
  if (githubAuth && process.env.GITHUB_TOKEN && isOfficialApi) {
    headers.Authorization = 'Bearer ' + String(process.env.GITHUB_TOKEN).trim();
  }
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers, redirect: 'follow' });
      if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
        await res.body?.cancel();
        const retryAfter = Number(res.headers.get('retry-after')) || (5 * (attempt + 1));
        await sleep(Math.min(45000, Math.max(2000, retryAfter * 1000)));
        continue;
      }
      if (res.status === 404) { await res.body?.cancel(); return { ok: false, status: 404, buf: null }; }
      if (res.status >= 500 && attempt < retries) { await res.body?.cancel(); await sleep(1000 * (attempt + 1)); continue; }
      if (res.status !== 200) { await res.body?.cancel(); return { ok: false, status: res.status, buf: null }; }
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > maxBytes) throw new Error('exceeds byte limit');
          chunks.push(Buffer.from(value));
        }
      } catch (e) {
        await reader.cancel();
        throw e;
      }
      return { ok: true, status: 200, buf: Buffer.concat(chunks), finalUrl: res.url };
    } catch (e) {
      lastErr = e;
      if (/exceeds byte limit/i.test(e.message)) throw e;
      if (attempt < retries) await sleep(800 * (attempt + 1));
    }
  }
  throw lastErr || new Error(`fetch failed: ${url}`);
}

function isMatchingHead(headRes, buf, contentType) {
  if (!headRes || headRes.status !== 200) return false;
  const h = headRes.headers || {};
  if (Number(h['content-length']) !== buf.length) return false;
  if (contentType) {
    const want = String(contentType).split(';')[0].trim().toLowerCase();
    const got = String(h['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (want && got && want !== got) return false;
  }
  const remoteCrc = String(h['x-cos-hash-crc64ecma'] || '').trim();
  if (/^\d+$/.test(remoteCrc)) return remoteCrc === crc64Ecma(buf);
  const rawEtag = String(h.etag || '').replace(/^"+|"+$/g, '').trim().toLowerCase();
  if (/^[0-9a-f]{32}$/.test(rawEtag)) return rawEtag === md5Hex(buf);
  return null;
}

function decodeJsonBody(buf) {
  let raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    raw = zlib.gunzipSync(raw);
  }
  return JSON.parse(raw.toString('utf8'));
}

async function cosPutVerified(cos, key, buf, contentType, cacheControl, extraHeaders = {}, opts = {}) {
  const deadlineMs = Number(opts.deadlineMs) || 0;
  const checkDeadline = () => {
    if (deadlineMs > 0 && Date.now() >= deadlineMs) throw new Error('deadline reached');
  };
  const useGzip = Boolean(opts && opts.gzip);
  const wireBuf = useGzip ? zlib.gzipSync(buf, { level: 9 }) : buf;
  const mergedExtra = Object.assign(useGzip ? { 'content-encoding': 'gzip', vary: 'Accept-Encoding' } : {}, extraHeaders);
  const doUpload = async () => {
    try {
      const pre = await cos.head(key);
      const encOk = !useGzip || /\bgzip\b/i.test(String((pre && pre.headers && pre.headers['content-encoding']) || ''));
      if (encOk && isMatchingHead(pre, wireBuf, contentType) === true) return;
      if (mergedExtra && mergedExtra['x-cos-forbid-overwrite'] === 'true' && pre && pre.status === 200) {
        if (encOk && Number(pre.headers['content-length']) === wireBuf.length) return;
      }
    } catch { }
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      checkDeadline();
      try {
        if (wireBuf.length >= MULTIPART_THRESHOLD && typeof cos.putMultipart === 'function') {
          await cos.putMultipart(key, wireBuf, {
            contentType,
            cacheControl,
            extraHeaders: mergedExtra,
            partSize: MULTIPART_PART_SIZE,
            partConc: 3,
            partTimeout: 75000,
            deadlineMs
          });
        } else {
          const put = await cos.request({
            method: 'PUT',
            key,
            body: wireBuf,
            headers: Object.assign({
              'content-type': contentType,
              'content-length': wireBuf.length
            }, cacheControl ? { 'cache-control': cacheControl } : {}, mergedExtra),
            timeout: 60000
          });
          if (put.status === 409 && mergedExtra && mergedExtra['x-cos-forbid-overwrite'] === 'true') return;
          if (put.status !== 200) throw new Error(`PUT ${key} -> HTTP ${put.status}`);
        }
        const hd = await cos.head(key);
        const encOk = !useGzip || !hd.headers || !hd.headers['content-encoding'] || /\bgzip\b/i.test(String(hd.headers['content-encoding']));
        if (hd.status === 200 && Number(hd.headers['content-length']) === wireBuf.length && encOk) return;
        throw new Error(`HEAD verify failed for ${key}`);
      } catch (e) {
        if (attempt >= maxAttempts || /deadline reached/.test(e.message)) throw e;
        await sleep(1200 * attempt);
      }
    }
  };
  if (wireBuf.length >= LARGE_UPLOAD_THRESHOLD) return limitLargeUpload(doUpload);
  return doUpload();
}

async function cosCopyVerified(cos, dstKey, srcKey, buf, contentType, cacheControl, extraHeaders = {}) {
  try {
    const pre = await cos.head(dstKey);
    if (isMatchingHead(pre, buf, contentType) === true) return;
    if (extraHeaders && extraHeaders['x-cos-forbid-overwrite'] === 'true' && pre && pre.status === 200) {
      if (Number(pre.headers['content-length']) === buf.length) return;
    }
  } catch { }
  if (typeof cos.copyObject === 'function') {
    const cp = await cos.copyObject(dstKey, srcKey, { contentType, cacheControl, extraHeaders });
    if (cp && (cp.status === 200 || cp.status === 409)) return;
  }
  await cosPutVerified(cos, dstKey, buf, contentType, cacheControl, extraHeaders);
}

function sanitizeVersionSegment(v) {
  const s = String(v || '').trim().replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64);
  return s && s !== '.' && s !== '..' ? s : '';
}

function mergeVersionHistory(oldVers, newEntry) {
  const list = Array.isArray(oldVers) ? oldVers.filter((x) => x && x.v).map((x) => ({ ...x })) : [];
  if (!newEntry || !newEntry.v) return list;
  const idx = list.findIndex((x) => x.v === newEntry.v);
  if (idx >= 0) {
    const prev = list[idx];
    list[idx] = {
      ...prev,
      ...newEntry,
      ...(prev.note ? { note: prev.note } : {}),
      ...(prev.noteSha ? { noteSha: prev.noteSha } : {})
    };
    if (prev.note && list[idx].rawNote) delete list[idx].rawNote;
  } else {
    list.unshift(newEntry);
  }
  list.sort((a, b) => (Number(b.up) || 0) - (Number(a.up) || 0));
  return list;
}

function stripCode(md) {
  let s = String(md || '');
  s = s.replace(/```[\s\S]*?```/g, '');
  s = s.replace(/~~~[\s\S]*?~~~/g, '');
  s = s.replace(/(`+)([\s\S]*?)\1/g, (m, ticks, inner) => (inner.includes('\n') ? m : ''));
  return s;
}

function extractImageRefs(md) {
  const clean = stripCode(md);
  const refs = new Set();
  if (!clean) return refs;

  // 1. Markdown inline images: supports <url with space> and one-level parens foo_(bar).png
  const imgRe = /!\[[^\]]*\]\(\s*(?:<([^>\n]+)>|((?:[^\s()]+|\([^\s()]*\))+))(?:\s+["'][^"']*["'])?\s*\)/g;
  for (const m of clean.matchAll(imgRe)) {
    const u = (m[1] || m[2] || '').trim();
    if (u) refs.add(u);
  }

  // 2. Reference-style image definitions (exclude footnotes [^id]:)
  const defs = new Map();
  for (const m of clean.matchAll(/^[ ]{0,3}\[(?!\^)([^\]\n]+)\]:[ \t]*\n?[ \t]*(?:<([^>\n]+)>|([^\s\n]+))/gm)) {
    const u = (m[2] || m[3] || '').trim();
    if (u) defs.set(m[1].trim().toLowerCase(), u);
  }
  if (defs.size > 0) {
    for (const m of clean.matchAll(/!\[([^\]]*)\]\[([^\]]*)\]/g)) {
      const key = (m[2] || m[1]).trim().toLowerCase();
      if (defs.has(key)) refs.add(defs.get(key));
    }
    for (const m of clean.matchAll(/!\[([^\]]+)\](?!\s*[\[(])/g)) {
      const key = m[1].trim().toLowerCase();
      if (defs.has(key)) refs.add(defs.get(key));
    }
  }

  // 3. HTML <img src="..."> (double-quoted, single-quoted, unquoted)
  for (const m of clean.matchAll(/<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
    const u = (m[1] || m[2] || m[3] || '').trim();
    if (u) refs.add(u);
  }

  // 4. HTML <source srcset="..."> (dark/light <picture> themes, multi-candidate lists)
  for (const m of clean.matchAll(/<source\b[^>]*?\bsrcset\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
    const raw = (m[1] || m[2] || '').trim();
    for (const part of raw.split(',')) {
      const u = part.trim().split(/\s+/)[0];
      if (u) refs.add(u);
    }
  }

  // 5. Obsidian wikilink images ![[path/to/img.png|width]]
  for (const m of clean.matchAll(/!\[\[([^\]\n]+)\]\]/g)) {
    const target = m[1].split('|')[0].trim();
    if (/\.(?:png|jpe?g|gif|webp|svg|avif)(?:[?#].*)?$/i.test(target)) {
      refs.add(target);
    }
  }

  return refs;
}

function toRawGithub(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/(?:blob|raw)\//.test(u.pathname)) {
      u.hostname = 'raw.githubusercontent.com';
      u.pathname = u.pathname.replace(/^(\/[^/]+\/[^/]+)\/(?:blob|raw)\//, '$1/');
      u.searchParams.delete('raw');
      return u.href;
    }
  } catch { }
  return null;
}

function resolveImgDownloadUrl(ref, repo) {
  const trimmed = String(ref || '').trim();
  if (!trimmed || /^(?:data:|mailto:|#)/i.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const safe = trimmed.replace(/ /g, '%20');
      return toRawGithub(safe) || new URL(safe).href;
    } catch {
      return null;
    }
  }
  if (/^\/\//.test(trimmed)) {
    try {
      return new URL(`https:${trimmed.replace(/ /g, '%20')}`).href;
    } catch {
      return null;
    }
  }
  if (!repo) return null;
  try {
    return new URL(trimmed.replace(/ /g, '%20'), `https://raw.githubusercontent.com/${repo}/HEAD/`).href;
  } catch {
    return null;
  }
}

async function syncNewPluginImages(cos, repo, readmeMd, existingImgs, opts = {}) {
  const deadlineMs = Number(opts.deadlineMs) || 0;
  const nextImgs = { ...(existingImgs && typeof existingImgs === 'object' ? existingImgs : {}) };
  let newlyUploaded = 0;
  const refs = [...extractImageRefs(readmeMd)].slice(0, 25);
  for (const ref of refs) {
    if (nextImgs[ref]) continue;
    if (deadlineMs > 0 && Date.now() >= deadlineMs) break;
    const fetchUrl = resolveImgDownloadUrl(ref, repo);
    if (!fetchUrl) continue;
    try {
      const got = await politeFetch(fetchUrl, { maxBytes: 8 * 1048576, timeoutMs: 20000, accept: 'image/*', retries: 1 });
      if (!got.ok || !got.buf || !got.buf.length) continue;
      const meta = await validateImage(got.buf);
      let bytes = got.buf;
      let kind = meta.format;
      if (!['svg', 'gif'].includes(kind)) {
        const compressed = await sharp(got.buf, { failOn: 'warning', limitInputPixels: 16000000 })
          .resize({ width: 1600, withoutEnlargement: true })
          .webp({ quality: 80, effort: 4 })
          .toBuffer();
        if (compressed.length < got.buf.length * 0.98) { bytes = compressed; kind = 'webp'; }
      }
      const verified = await validateImage(bytes);
      const file = `${urlHash(fetchUrl)}-${verified.sha256.slice(0, 16)}.${kind}`;
      await cosPutVerified(cos, `assets/img/${file}`, bytes, TYPES[kind] || 'application/octet-stream', 'public, max-age=31536000, immutable', { 'x-cos-forbid-overwrite': 'true' }, { deadlineMs });
      nextImgs[ref] = file;
      newlyUploaded++;
    } catch { }
  }
  return { imgs: Object.keys(nextImgs).length ? nextImgs : undefined, newlyUploaded };
}

function safeJsonParse(buf) {
  if (!buf || !buf.length) return null;
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function buildTagCandidates(tag) {
  const raw = String(tag || '').trim();
  if (!raw) return [];
  const stripped = raw.replace(/^v/i, '');
  const list = [raw];
  if (stripped && stripped !== raw) list.push(stripped);
  if (stripped && `v${stripped}` !== raw) list.push(`v${stripped}`);
  return [...new Set(list)];
}

function buildTagAssetUrls(repo, tag, fn) {
  return buildTagCandidates(tag).map((cand) => ({
    tag: cand,
    url: `https://github.com/${repo}/releases/download/${encodeURIComponent(cand)}/${fn}`
  }));
}

function shouldDeferMissingMainUpdate({ kind, oldCard, hasMain }) {
  return Boolean(!hasMain && kind === 'updated' && oldCard && oldCard.L === 1);
}

async function resolvePluginReleaseAssets(repo, { oldCard = null, kind = 'updated', deadlineMs = 0, fetchFn = politeFetch } = {}) {
  const checkDeadline = () => {
    if (deadlineMs > 0 && Date.now() >= deadlineMs) throw new Error('deadline reached');
  };

  let latestManifestRaw = null;
  let latestManifest = null;
  let headManifestRaw = null;
  let headManifest = null;

  // Phase 1: Fast path — releases/latest
  checkDeadline();
  try {
    const r = await fetchFn(`https://github.com/${repo}/releases/latest/download/manifest.json`, {
      maxBytes: 1024 * 1024,
      timeoutMs: 15000,
      retries: 2
    });
    if (r && r.ok && r.buf) {
      const j = safeJsonParse(r.buf);
      if (j) {
        latestManifestRaw = r.buf;
        latestManifest = j;
      }
    }
  } catch (e) {
    if (/deadline reached/.test(e.message)) throw e;
  }

  const stalled = Boolean(
    kind === 'updated' &&
    oldCard &&
    oldCard.v &&
    latestManifest &&
    latestManifest.version &&
    String(latestManifest.version).trim() === String(oldCard.v).trim()
  );

  if (latestManifest && !stalled) {
    checkDeadline();
    try {
      const mainRes = await fetchFn(`https://github.com/${repo}/releases/latest/download/main.js`, {
        maxBytes: 25 * 1048576,
        timeoutMs: 30000,
        retries: 2
      });
      if (mainRes && mainRes.ok && mainRes.buf && mainRes.buf.length > 0) {
        let cssBuf = null;
        try {
          const cssRes = await fetchFn(`https://github.com/${repo}/releases/latest/download/styles.css`, {
            maxBytes: 25 * 1048576,
            timeoutMs: 30000,
            retries: 1
          });
          if (cssRes && cssRes.ok && cssRes.buf && cssRes.buf.length > 0) cssBuf = cssRes.buf;
        } catch (e) {
          if (/deadline reached/.test(e.message)) throw e;
        }
        return {
          manifestRaw: latestManifestRaw,
          manifestJson: latestManifest,
          mainBuf: mainRes.buf,
          cssBuf,
          version: String(latestManifest.version || '').trim(),
          resolvedTag: '',
          inlineReleaseNotes: '',
          source: 'releases-latest'
        };
      }
    } catch (e) {
      if (/deadline reached/.test(e.message)) throw e;
    }
  }

  // Phase 2: Obsidian-native tag path — HEAD/manifest.json -> releases/download/{tag}/
  checkDeadline();
  try {
    const r = await fetchFn(`https://raw.githubusercontent.com/${repo}/HEAD/manifest.json`, {
      maxBytes: 1024 * 1024,
      timeoutMs: 15000,
      retries: 2
    });
    if (r && r.ok && r.buf) {
      const j = safeJsonParse(r.buf);
      if (j) {
        headManifestRaw = r.buf;
        headManifest = j;
      }
    }
  } catch (e) {
    if (/deadline reached/.test(e.message)) throw e;
  }

  if (headManifest && headManifest.version) {
    const tagCandidates = buildTagAssetUrls(repo, String(headManifest.version).trim(), 'main.js');
    for (const cand of tagCandidates) {
      checkDeadline();
      try {
        const mainRes = await fetchFn(cand.url, {
          maxBytes: 25 * 1048576,
          timeoutMs: 30000,
          retries: 2
        });
        if (mainRes && mainRes.ok && mainRes.buf && mainRes.buf.length > 0) {
          let manifestRaw = headManifestRaw;
          let manifestJson = headManifest;
          try {
            const mRes = await fetchFn(`https://github.com/${repo}/releases/download/${encodeURIComponent(cand.tag)}/manifest.json`, {
              maxBytes: 1024 * 1024,
              timeoutMs: 15000,
              retries: 1
            });
            if (mRes && mRes.ok && mRes.buf) {
              const mj = safeJsonParse(mRes.buf);
              if (mj) { manifestRaw = mRes.buf; manifestJson = mj; }
            }
          } catch (e) {
            if (/deadline reached/.test(e.message)) throw e;
          }
          let cssBuf = null;
          try {
            const cssRes = await fetchFn(`https://github.com/${repo}/releases/download/${encodeURIComponent(cand.tag)}/styles.css`, {
              maxBytes: 25 * 1048576,
              timeoutMs: 30000,
              retries: 1
            });
            if (cssRes && cssRes.ok && cssRes.buf && cssRes.buf.length > 0) cssBuf = cssRes.buf;
          } catch (e) {
            if (/deadline reached/.test(e.message)) throw e;
          }
          return {
            manifestRaw,
            manifestJson,
            mainBuf: mainRes.buf,
            cssBuf,
            version: String((manifestJson && manifestJson.version) || headManifest.version).trim(),
            resolvedTag: cand.tag,
            inlineReleaseNotes: '',
            source: 'release-tag'
          };
        }
      } catch (e) {
        if (/deadline reached/.test(e.message)) throw e;
      }
    }
  }

  // Phase 3: GitHub Releases API smart fallback (catches empty/broken latest & custom tags)
  checkDeadline();
  try {
    const apiRes = await fetchFn(`https://api.github.com/repos/${repo}/releases?per_page=8`, {
      maxBytes: 1024 * 1024,
      timeoutMs: 15000,
      accept: 'application/vnd.github+json',
      retries: 1,
      githubAuth: true
    });
    if (apiRes && apiRes.ok && apiRes.buf) {
      const parsed = safeJsonParse(apiRes.buf);
      const releases = Array.isArray(parsed) ? parsed : [];
      const candidates = releases.filter((rel) =>
        rel &&
        !rel.draft &&
        Array.isArray(rel.assets) &&
        rel.assets.some((a) => a && a.name === 'main.js' && a.browser_download_url)
      );
      const chosen = candidates.find((rel) => !rel.prerelease) || candidates[0] || null;
      if (chosen) {
        const mainAsset = chosen.assets.find((a) => a && a.name === 'main.js' && a.browser_download_url);
        const manifestAsset = chosen.assets.find((a) => a && a.name === 'manifest.json' && a.browser_download_url);
        const cssAsset = chosen.assets.find((a) => a && a.name === 'styles.css' && a.browser_download_url);
        checkDeadline();
        const mainRes = await fetchFn(mainAsset.browser_download_url, {
          maxBytes: 25 * 1048576,
          timeoutMs: 30000,
          retries: 2
        });
        if (mainRes && mainRes.ok && mainRes.buf && mainRes.buf.length > 0) {
          let manifestRaw = headManifestRaw || latestManifestRaw;
          let manifestJson = headManifest || latestManifest;
          if (manifestAsset) {
            try {
              const mRes = await fetchFn(manifestAsset.browser_download_url, {
                maxBytes: 1024 * 1024,
                timeoutMs: 15000,
                retries: 1
              });
              if (mRes && mRes.ok && mRes.buf) {
                const mj = safeJsonParse(mRes.buf);
                if (mj) { manifestRaw = mRes.buf; manifestJson = mj; }
              }
            } catch (e) {
              if (/deadline reached/.test(e.message)) throw e;
            }
          }
          let cssBuf = null;
          if (cssAsset) {
            try {
              const cRes = await fetchFn(cssAsset.browser_download_url, {
                maxBytes: 25 * 1048576,
                timeoutMs: 30000,
                retries: 1
              });
              if (cRes && cRes.ok && cRes.buf && cRes.buf.length > 0) cssBuf = cRes.buf;
            } catch (e) {
              if (/deadline reached/.test(e.message)) throw e;
            }
          }
          const inlineReleaseNotes = String(chosen.body || '').replace(/\r\n/g, '\n').trim().slice(0, 3000);
          const tagRaw = String(chosen.tag_name || '').trim();
          const tagClean = tagRaw.replace(/^v/i, '');
          return {
            manifestRaw,
            manifestJson,
            mainBuf: mainRes.buf,
            cssBuf,
            version: String((manifestJson && manifestJson.version) || tagClean || '').trim(),
            resolvedTag: tagRaw,
            inlineReleaseNotes,
            source: 'releases-api'
          };
        }
      }
    }
  } catch (e) {
    if (/deadline reached/.test(e.message)) throw e;
  }

  // Phase 4: Last-resort repo root fallback
  const bestManifestRaw = latestManifestRaw || headManifestRaw;
  const bestManifestJson = latestManifest || headManifest;
  let headMainBuf = null;
  checkDeadline();
  try {
    const fb = await fetchFn(`https://raw.githubusercontent.com/${repo}/HEAD/main.js`, {
      maxBytes: 25 * 1048576,
      timeoutMs: 45000,
      retries: 1
    });
    if (fb && fb.ok && fb.buf && fb.buf.length > 0) headMainBuf = fb.buf;
  } catch (e) {
    if (/deadline reached/.test(e.message)) throw e;
  }
  return {
    manifestRaw: bestManifestRaw,
    manifestJson: bestManifestJson,
    mainBuf: headMainBuf,
    cssBuf: null,
    version: String((bestManifestJson && bestManifestJson.version) || (oldCard && oldCard.v) || '').trim(),
    resolvedTag: '',
    inlineReleaseNotes: '',
    source: headMainBuf ? 'repo-head' : 'none'
  };
}

async function fetchLatestReadme(repo) {
  for (const b of ['HEAD', 'main', 'master']) {
    for (const name of ['README.md', 'readme.md', 'Readme.md', 'README.MD']) {
      try {
        const r = await politeFetch(`https://raw.githubusercontent.com/${repo}/${b}/${name}`, { maxBytes: 4 * 1048576, timeoutMs: 15000, retries: 1 });
        if (r.ok && r.buf && r.buf.length > 0) return r.buf.toString('utf8');
      } catch { }
    }
  }
  return '';
}

async function fetchLatestReleaseNotes(repo, expectedVersion, resolvedTag = '') {
  if (!repo) return '';
  if (resolvedTag) {
    try {
      const r = await politeFetch(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(resolvedTag)}`, {
        maxBytes: 512 * 1024,
        timeoutMs: 12000,
        accept: 'application/vnd.github+json',
        retries: 1,
        githubAuth: true
      });
      if (r.ok && r.buf) {
        const j = safeJsonParse(r.buf);
        if (j) return String(j.body || '').replace(/\r\n/g, '\n').trim().slice(0, 3000);
      }
    } catch { }
  }
  try {
    const r = await politeFetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      maxBytes: 512 * 1024,
      timeoutMs: 12000,
      accept: 'application/vnd.github+json',
      retries: 1,
      githubAuth: true
    });
    if (!r.ok || !r.buf) return '';
    const j = safeJsonParse(r.buf);
    if (!j) return '';
    const tag = String(j.tag_name || '').trim().replace(/^v/i, '');
    const exp = String(expectedVersion || '').trim().replace(/^v/i, '');
    if (exp && tag && tag !== exp) return '';
    return String(j.body || '').replace(/\r\n/g, '\n').trim().slice(0, 3000);
  } catch {
    return '';
  }
}

async function uploadPluginVaultAssets(cos, id, assets, version, opts = {}) {
  const deadlineMs = Number(opts.deadlineMs) || 0;
  const specs = [
    ['main.js', assets && assets.mainBuf, 'application/javascript; charset=utf-8'],
    ['manifest.json', assets && assets.manifestRaw, 'application/json; charset=utf-8'],
    ['styles.css', assets && assets.cssBuf, 'text/css; charset=utf-8']
  ];
  const verKey = sanitizeVersionSegment(version);
  let totalBytes = 0;
  let hasStyles = false;
  let archivedOk = false;
  let hasMain = false;

  for (const [fn, buf, ctype] of specs) {
    if (deadlineMs > 0 && Date.now() >= deadlineMs) throw new Error('deadline reached');
    if (!buf || !buf.length) continue;
    const latestKey = `vault/${id}/${fn}`;
    await cosPutVerified(cos, latestKey, buf, ctype, 'public, max-age=300', {}, { deadlineMs });
    totalBytes += buf.length;
    if (fn === 'main.js') hasMain = true;
    if (fn === 'styles.css') hasStyles = true;
    if (verKey) {
      const verKeyPath = `vault/${id}/versions/${verKey}/${fn}`;
      try {
        await cosCopyVerified(cos, verKeyPath, latestKey, buf, ctype, 'public, max-age=31536000, immutable', { 'x-cos-forbid-overwrite': 'true' });
        if (fn === 'main.js') archivedOk = true;
      } catch { }
    }
  }
  return {
    hasMain,
    hasStyles: hasStyles ? 1 : 0,
    size: totalBytes,
    archivedVersion: archivedOk ? version : ''
  };
}

function computeSyncDiff(officialList, officialStats, existingCatalog) {
  const oldMap = new Map((existingCatalog || []).map((x) => [x.i, x]));
  const officialIds = new Set();
  const added = [];
  const updated = [];
  const statsOnly = [];
  const missingMain = [];
  for (const p of officialList) {
    if (!p || !p.id) continue;
    officialIds.add(p.id);
    const st = officialStats[p.id] || {};
    const dl = Number(st.downloads) || 0;
    const up = Number(st.updated) || 0;
    const old = oldMap.get(p.id);
    if (old && !old.L) missingMain.push({ p, dl, up, old });
    const metaChanged = Boolean(old && ((p.name && old.n && p.name !== old.n) || (p.author && old.a && p.author !== old.a)));
    if (!old) added.push({ p, dl, up });
    else if (up > (old.up || 0) || (p.repo && p.repo !== old.r)) updated.push({ p, dl, up, old });
    else if (dl !== (old.dl || 0) || metaChanged) statsOnly.push({ p, dl, up, old });
  }
  const removed = [];
  for (const old of existingCatalog || []) {
    if (!officialIds.has(old.i)) removed.push(old.i);
  }
  return { added, updated, statsOnly, removed, missingMain };
}

function sortTargetsByPriority(targets) {
  return [...targets].sort((a, b) => {
    const ra = a.kind === 'updated' ? 0 : 1;
    const rb = b.kind === 'updated' ? 0 : 1;
    if (ra !== rb) return ra - rb;
    const dd = (Number(b.dl) || 0) - (Number(a.dl) || 0);
    if (dd !== 0) return dd;
    return (Number(b.up) || 0) - (Number(a.up) || 0);
  });
}

function parseShardSpec(raw) {
  if (!raw) return null;
  const m = String(raw).trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) throw new Error(`Invalid --shard=${raw}`);
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 0 || index >= total) {
    throw new Error(`Shard out of range: ${raw}`);
  }
  return { index, total };
}

function sliceTargetsForShard(targets, shardSpec) {
  if (!shardSpec || shardSpec.total <= 1) return targets;
  return targets.filter((_, i) => (i % shardSpec.total) === shardSpec.index);
}

function buildCardPreservingLocalized({ p, oldCard, manifestJson, dl, up, vaultRes, readme, imgs, vers, mainSha = '' }) {
  const id = p.id;
  const version = String((manifestJson && manifestJson.version) || (oldCard && oldCard.v) || '').trim();
  const minV = String((manifestJson && manifestJson.minAppVersion) || (oldCard && oldCard.minV) || '').trim();
  const mobileOk = (manifestJson && manifestJson.isDesktopOnly === true) ? 0 : (manifestJson && manifestJson.isDesktopOnly === false ? 1 : (oldCard && oldCard.m !== undefined ? oldCard.m : 1));
  const newOSha = readme ? sha256Str(readme).slice(0, 16) : '';
  const newDSha = p.description ? sha256Str(p.description).slice(0, 12) : '';
  const prevDescZh = oldCard && hasZh(oldCard.d);
  const descChanged = Boolean(oldCard && oldCard.dSha && newDSha && oldCard.dSha !== newDSha);
  const needDesc = !prevDescZh || descChanged;
  const readmeChanged = Boolean(newOSha && (!oldCard || !oldCard.oSha || oldCard.oSha !== newOSha || !hasZh(oldCard.zh)));
  const hasRawNote = Array.isArray(vers) && vers[0] && Boolean(vers[0].rawNote) && !hasZh(vers[0].note);
  const fundingUrl = manifestJson && typeof manifestJson.fundingUrl === 'string' ? manifestJson.fundingUrl : (oldCard && oldCard.f);
  const authorUrl = manifestJson && typeof manifestJson.authorUrl === 'string' ? manifestJson.authorUrl : (oldCard && oldCard.au);
  const nextMainSha = mainSha || (oldCard && oldCard.mainSha) || '';
  const docChangeTypes = [];
  if (needDesc) docChangeTypes.push('desc');
  if (readmeChanged) docChangeTypes.push('readme');
  if (hasRawNote) docChangeTypes.push('releaseNote');

  const card = {
    i: id,
    n: p.name || (oldCard && oldCard.n) || id,
    a: p.author || (oldCard && oldCard.a) || '',
    d: prevDescZh ? oldCard.d : (p.description || (oldCard && oldCard.d) || ''),
    s: (oldCard && oldCard.s) || '',
    dl,
    up,
    v: version,
    minV,
    L: vaultRes.hasMain ? 1 : ((oldCard && oldCard.L) || 0),
    z: vaultRes.size || (oldCard && oldCard.z) || 0,
    m: mobileOk,
    r: p.repo || (oldCard && oldCard.r) || '',
    o: readme || (oldCard && oldCard.o) || '',
    zh: (oldCard && oldCard.zh) || '',
    ...(oldCard && oldCard.an ? { an: oldCard.an } : {}),
    ...(imgs ? { imgs } : (oldCard && oldCard.imgs ? { imgs: oldCard.imgs } : {})),
    oSha: newOSha || (oldCard && oldCard.oSha) || '',
    ...(nextMainSha ? { mainSha: nextMainSha } : {}),
    ...(oldCard && oldCard.zhSha ? { zhSha: oldCard.zhSha } : (oldCard && hasZh(oldCard.zh) && oldCard.oSha ? { zhSha: oldCard.oSha } : {})),
    ...(newDSha ? { dSha: newDSha } : (oldCard && oldCard.dSha ? { dSha: oldCard.dSha } : {})),
    ...(needDesc && p.description ? { enDesc: p.description, needsDesc: true } : {}),
    ...(fundingUrl ? { f: fundingUrl } : {}),
    ...(authorUrl ? { au: authorUrl } : {}),
    ...(Array.isArray(vers) && vers.length > 0 ? { vers } : {}),
    ...(oldCard && oldCard.uiSig ? { uiSig: oldCard.uiSig } : {})
  };
  return { card, needsDocs: Boolean(docChangeTypes.length > 0), docChangeTypes };
}

const KNOWN_NATIVE_ZH_IDS = new Set([
  'obsidian-excalidraw-plugin',
  'sheet-plus',
  'remotely-save',
  'project-manager',
  'chinese-plugin-market',
  'obsidian-kanban',
  'editing-toolbar',
  'notebook-navigator',
  'password-protection',
  'obsidian-quiet-outline',
  'obsidian-tagfolder',
  'obsidian-weread-plugin',
  'attachment-management',
  'obsidian-export-image',
  'typewriter-mode',
  'media-extended',
  'pretty-properties',
  'journals',
  'obsidian-leaflet-plugin',
  'vscode-editor',
  'smart-second-brain'
]);

function classifyHarvestQueueEntry({
  id,
  name = '',
  repo = '',
  kind = 'updated',
  dl = 0,
  rank = 0,
  oldCard = null,
  version = '',
  hasMain = false,
  mainSha = '',
  vaultSize = 0,
  hasExistingPack = false,
  needsDocs = false,
  docChangeTypes = [],
  bootstrapMinDl = 0,
  bootstrapNewPlugins = true,
  nowIso = new Date().toISOString()
} = {}) {
  const rankNum = Number(rank) || 0;
  const isTop300 = Number.isInteger(rankNum) && rankNum > 0 && rankNum <= 300;
  const prevVersion = String((oldCard && oldCard.v) || '').trim();
  const prevMainSha = String((oldCard && oldCard.mainSha) || '').trim();
  const curMainSha = String(mainSha || '').trim();

  let codeChanged = false;
  if (kind === 'added') {
    codeChanged = Boolean(hasMain);
  } else if (hasMain && prevMainSha && curMainSha) {
    codeChanged = prevMainSha !== curMainSha;
  } else {
    codeChanged = Boolean(
      hasMain && (
        !oldCard ||
        !prevVersion ||
        (version && version !== prevVersion) ||
        (vaultSize > 0 && Number(oldCard.z) > 0 && vaultSize !== Number(oldCard.z))
      )
    );
  }

  const changeSet = new Set();
  if (kind === 'added') changeSet.add('newPlugin');
  if (codeChanged) changeSet.add('code');
  for (const t of Array.isArray(docChangeTypes) ? docChangeTypes : []) {
    if (t) changeSet.add(String(t));
  }
  const changeTypes = [...changeSet];

  const isKnownNativeZh = !hasExistingPack && KNOWN_NATIVE_ZH_IDS.has(id);
  const needsI18n = Boolean(
    hasMain && !isKnownNativeZh && (
      (kind === 'added' && bootstrapNewPlugins) ||
      (hasExistingPack && codeChanged) ||
      (!hasExistingPack && codeChanged && Number.isFinite(bootstrapMinDl) && bootstrapMinDl >= 0 && dl >= bootstrapMinDl)
    )
  );
  if (!needsI18n && !needsDocs) return null;

  let priority = 'P2';
  if (needsI18n && (isTop300 || (hasExistingPack && dl >= 100000))) {
    priority = 'P0';
  } else if (needsI18n) {
    priority = 'P1';
  }
  const needsRealAudit = Boolean(needsI18n && (isTop300 || (hasExistingPack && dl >= 100000)));
  const reasons = [];
  if (needsI18n) {
    if (kind === 'added') reasons.push('server_i18n_new_plugin');
    else if (hasExistingPack) reasons.push('server_i18n_delta_deferred');
    else reasons.push('server_i18n_bootstrap_deferred');
  }
  if (needsDocs) reasons.push('server_docs_deferred');
  if (isTop300 && codeChanged) reasons.push('top300_code_changed');

  return {
    id,
    name: name || id,
    kind,
    rank: rankNum > 0 ? rankNum : 0,
    isTop300,
    priority,
    dl: Number(dl) || 0,
    repo: repo || '',
    catalogVersion: version || '',
    prevVersion,
    mainSha: curMainSha,
    codeChanged,
    changeTypes,
    cosMainKey: `vault/${id}/main.js`,
    needsI18n,
    needsDocs: Boolean(needsDocs),
    needsRealAudit,
    reasons,
    updatedAt: nowIso
  };
}

function mergeAuditQueue(existingItems, incomingItems, { maxItems = 800, maxAgeDays = 14, nowMs = Date.now() } = {}) {
  const prioRank = { P0: 0, P1: 1, P2: 2 };
  const maxAgeMs = Math.max(1, Number(maxAgeDays) || 14) * 86400000;
  const byId = new Map();
  const absorb = (raw) => {
    if (!raw || typeof raw !== 'object' || !raw.id) return;
    const id = String(raw.id).trim();
    if (!id) return;
    const ts = raw.updatedAt ? Date.parse(raw.updatedAt) : nowMs;
    if (Number.isFinite(ts) && nowMs - ts > maxAgeMs) return;
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, {
        ...raw,
        id,
        priority: prioRank[raw.priority] !== undefined ? raw.priority : 'P2',
        dl: Number(raw.dl) || 0,
        needsI18n: raw.needsI18n !== false,
        needsDocs: Boolean(raw.needsDocs),
        reasons: Array.isArray(raw.reasons) ? [...new Set(raw.reasons.map(String))] : [],
        updatedAt: raw.updatedAt || new Date(nowMs).toISOString()
      });
      return;
    }
    const nextRank = prioRank[raw.priority] !== undefined ? prioRank[raw.priority] : 2;
    const prevRank = prioRank[prev.priority] !== undefined ? prioRank[prev.priority] : 2;
    const newerTs = Number.isFinite(ts) ? ts : nowMs;
    const prevTs = prev.updatedAt ? Date.parse(prev.updatedAt) : 0;
    const versionChanged = Boolean(raw.catalogVersion && prev.catalogVersion && raw.catalogVersion !== prev.catalogVersion);
    const prevRankVal = Number(prev.rank) || 0;
    const rawRankVal = Number(raw.rank) || 0;
    const mergedRank = (prevRankVal > 0 && rawRankVal > 0) ? Math.min(prevRankVal, rawRankVal) : (rawRankVal || prevRankVal || 0);
    const merged = {
      ...prev,
      ...(newerTs >= prevTs ? raw : prev),
      id,
      kind: (prev.kind === 'added' || raw.kind === 'added') ? 'added' : (raw.kind || prev.kind || 'updated'),
      rank: mergedRank,
      isTop300: Boolean(prev.isTop300 || raw.isTop300),
      priority: nextRank <= prevRank ? (prioRank[raw.priority] !== undefined ? raw.priority : prev.priority) : prev.priority,
      dl: Math.max(Number(prev.dl) || 0, Number(raw.dl) || 0),
      prevVersion: (newerTs >= prevTs ? (raw.prevVersion || prev.prevVersion) : (prev.prevVersion || raw.prevVersion)) || '',
      mainSha: (newerTs >= prevTs ? (raw.mainSha || prev.mainSha) : (prev.mainSha || raw.mainSha)) || '',
      codeChanged: Boolean(prev.codeChanged || raw.codeChanged),
      changeTypes: [...new Set([
        ...(Array.isArray(prev.changeTypes) ? prev.changeTypes.map(String) : []),
        ...(Array.isArray(raw.changeTypes) ? raw.changeTypes.map(String) : [])
      ])],
      needsI18n: Boolean(prev.needsI18n || raw.needsI18n),
      needsDocs: Boolean(prev.needsDocs || raw.needsDocs),
      needsRealAudit: Boolean(prev.needsRealAudit || raw.needsRealAudit),
      reasons: [...new Set([...(prev.reasons || []), ...(Array.isArray(raw.reasons) ? raw.reasons.map(String) : [])])],
      updatedAt: newerTs >= prevTs ? (raw.updatedAt || new Date(nowMs).toISOString()) : prev.updatedAt
    };
    if (versionChanged) {
      delete merged.reviewHeld;
      delete merged.reviewHeldVersion;
      delete merged.attempts;
    }
    byId.set(id, merged);
  };
  for (const it of Array.isArray(existingItems) ? existingItems : []) absorb(it);
  for (const it of Array.isArray(incomingItems) ? incomingItems : []) absorb(it);
  return [...byId.values()]
    .sort((a, b) => {
      const rp = (prioRank[a.priority] !== undefined ? prioRank[a.priority] : 9) - (prioRank[b.priority] !== undefined ? prioRank[b.priority] : 9);
      if (rp !== 0) return rp;
      const topDiff = (b.isTop300 ? 1 : 0) - (a.isTop300 ? 1 : 0);
      if (topDiff !== 0) return topDiff;
      const dlDiff = (Number(b.dl) || 0) - (Number(a.dl) || 0);
      if (dlDiff !== 0) return dlDiff;
      return (Date.parse(b.updatedAt || 0) || 0) - (Date.parse(a.updatedAt || 0) || 0);
    })
    .slice(0, Math.max(1, Number(maxItems) || 800));
}

function collectDeltaFiles(dir) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && /^shard-delta-.*\.json$/i.test(ent.name)) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

async function flushAll(cos, { officialList, officialStats, existingCatalog, diff, catalogUpdates, queueUpdates }) {
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const snapObj = { date: today, ts: Date.now(), count: officialList.length, dl: {} };
  for (const p of officialList) {
    if (p && p.id && officialStats[p.id]) snapObj.dl[p.id] = Number(officialStats[p.id].downloads) || 0;
  }
  await cosPutVerified(cos, `data/snapshots/${today}.json`, Buffer.from(JSON.stringify(snapObj), 'utf8'), 'application/json; charset=utf-8', 'public, max-age=86400');

  const catalogById = new Map(existingCatalog.map((x) => [x.i, { ...x }]));
  for (const s of diff.statsOnly || []) {
    const e = catalogById.get(s.p.id);
    if (e) {
      e.dl = s.dl;
      if (s.p.name) e.n = s.p.name;
      if (s.p.author) e.a = s.p.author;
    }
  }
  for (const rid of diff.removed || []) catalogById.delete(rid);
  for (const upd of catalogUpdates || []) {
    if (upd && upd.i) catalogById.set(upd.i, upd);
  }
  const nextCatalog = [...catalogById.values()].sort((a, b) => (b.dl || 0) - (a.dl || 0));
  if (nextCatalog.length < 8000) {
    throw new Error(`Refusing to flush suspiciously small catalog (${nextCatalog.length})`);
  }
  const catalogJson = JSON.stringify(nextCatalog);
  const catalogSha = sha256Str(catalogJson).slice(0, 16);
  await cosPutVerified(cos, 'data/catalog.json', Buffer.from(catalogJson, 'utf8'), 'application/json; charset=utf-8', 'public, max-age=300', {}, { gzip: true });

  let queueCount = 0;
  if (Array.isArray(queueUpdates) && queueUpdates.length > 0) {
    let existingQueue = [];
    try {
      const qGot = await cos.get('data/health/fui-audit-queue.json');
      if (qGot && qGot.status === 200 && qGot.body) {
        const parsed = decodeJsonBody(qGot.body);
        if (Array.isArray(parsed && parsed.items)) existingQueue = parsed.items;
      }
    } catch { }
    const merged = mergeAuditQueue(existingQueue, queueUpdates);
    queueCount = merged.length;
    await cosPutVerified(cos, 'data/health/fui-audit-queue.json', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      count: merged.length,
      items: merged
    }, null, 2), 'utf8'), 'application/json; charset=utf-8', 'public, max-age=120');
  }

  let prevManifest = null;
  try {
    const mGot = await cos.get('data/manifest.json');
    if (mGot && mGot.status === 200 && mGot.body) prevManifest = decodeJsonBody(mGot.body);
  } catch { }
  if (!prevManifest || typeof prevManifest !== 'object') {
    throw new Error('Existing data/manifest.json missing; refusing to overwrite blindly');
  }
  const mobileCount = nextCatalog.filter((x) => x.m !== 0).length;
  const nextManifest = {
    ...prevManifest,
    schemaVersion: prevManifest.schemaVersion || 2,
    generatedAt: new Date().toISOString(),
    catalogVersion: catalogSha,
    pluginCount: nextCatalog.length,
    mobileCount,
    desktopOnlyCount: nextCatalog.length - mobileCount,
    displayVersionLimit: prevManifest.displayVersionLimit || DISPLAY_VERSION_LIMIT
  };
  await cosPutVerified(cos, 'data/manifest.json', Buffer.from(JSON.stringify(nextManifest, null, 2), 'utf8'), 'application/json; charset=utf-8', 'public, max-age=60');
  return { catalogSha, pluginCount: nextCatalog.length, mobileCount, queueCount };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apply = Boolean(args.apply);
  const noFlush = Boolean(args['no-flush']);
  const mergeDeltasDir = args['merge-deltas'] ? path.resolve(String(args['merge-deltas'])) : '';
  const deltaOutPath = args['delta-out'] ? path.resolve(String(args['delta-out'])) : '';
  const shardSpec = parseShardSpec(args.shard);
  const conc = Math.min(8, Math.max(1, Number(args.conc || 6)));
  const delayMs = Math.max(0, Number(args.delay || 80));
  const limit = Math.max(0, Number(args.limit || 0));
  const maxMinutes = Math.max(0, Number(args['max-minutes'] || 35));
  const onlyRaw = String(args.only || 'all').trim().toLowerCase();
  const scope = (onlyRaw === 'updated' || onlyRaw === 'added' || onlyRaw === 'repair-missing-main') ? onlyRaw : 'all';
  const bootstrapMinDl = args['bootstrap-min-dl'] !== undefined ? Number(args['bootstrap-min-dl']) : 0;
  const bootstrapNewPlugins = !args['no-bootstrap-new'];
  const keyFileArg = args['cos-key-file'] ? path.resolve(String(args['cos-key-file'])) : '';
  const startedAt = Date.now();
  const hardDeadlineMs = maxMinutes > 0 ? startedAt + maxMinutes * 60000 : 0;

  const cos = loadCosClient(keyFileArg);
  const [pluginsRes, statsRes] = await Promise.all([
    politeFetch(OFFICIAL_PLUGINS_URL, { maxBytes: 25 * 1048576, timeoutMs: 60000 }),
    politeFetch(OFFICIAL_STATS_URL, { maxBytes: 50 * 1048576, timeoutMs: 60000 })
  ]);
  if (!pluginsRes.ok || !statsRes.ok) throw new Error('Failed to fetch official Obsidian lists');
  const officialList = JSON.parse(pluginsRes.buf.toString('utf8'));
  const officialStats = JSON.parse(statsRes.buf.toString('utf8'));
  if (!Array.isArray(officialList) || officialList.length < 8000 || Object.keys(officialStats).length < 8000) {
    throw new Error('Official plugin lists look truncated; aborting');
  }

  const catGot = await cos.get('data/catalog.json');
  if (!catGot || catGot.status !== 200) throw new Error(`Failed reading data/catalog.json: HTTP ${catGot && catGot.status}`);
  const existingCatalog = decodeJsonBody(catGot.body);
  if (!Array.isArray(existingCatalog) || existingCatalog.length < 8000) {
    throw new Error('Existing catalog.json looks invalid; aborting');
  }

  const diff = computeSyncDiff(officialList, officialStats, existingCatalog);

  if (mergeDeltasDir) {
    const files = collectDeltaFiles(mergeDeltasDir);
    const catalogUpdates = [];
    const queueUpdates = [];
    let synced = 0;
    let failed = 0;
    for (const f of files) {
      const d = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (Array.isArray(d.catalogUpdates)) catalogUpdates.push(...d.catalogUpdates);
      if (Array.isArray(d.queueUpdates)) queueUpdates.push(...d.queueUpdates);
      synced += Number(d.synced) || 0;
      failed += Number(d.failed) || 0;
    }
    const flushed = await flushAll(cos, { officialList, officialStats, existingCatalog, diff, catalogUpdates, queueUpdates });
    console.log('[harvest-merge] DONE', JSON.stringify({ shards: files.length, synced, failed, catalogUpdates: catalogUpdates.length, queueUpdates: queueUpdates.length, ...flushed }));
    return;
  }

  let i18nPlugins = {};
  try {
    const iGot = await cos.get('data/i18n/index.json');
    if (iGot && iGot.status === 200 && iGot.body) {
      const idx = decodeJsonBody(iGot.body);
      if (idx && idx.plugins) i18nPlugins = idx.plugins;
    }
  } catch { }

  const rankById = new Map();
  const sortedByDl = [...officialList].sort((a, b) => {
    const da = Number((officialStats[a.id] && officialStats[a.id].downloads) || 0);
    const db = Number((officialStats[b.id] && officialStats[b.id].downloads) || 0);
    return db - da;
  });
  for (let i = 0; i < sortedByDl.length; i++) {
    if (sortedByDl[i] && sortedByDl[i].id) rankById.set(sortedByDl[i].id, i + 1);
  }

  const allTargets = sortTargetsByPriority([
    ...diff.updated.map((x) => ({ kind: 'updated', ...x })),
    ...diff.added.map((x) => ({ kind: 'added', ...x }))
  ]);
  const scoped = scope === 'repair-missing-main'
    ? [...(diff.missingMain || [])]
      .map((x) => ({ kind: 'repair-missing-main', ...x }))
      .sort((a, b) => (Number(b.dl) || 0) - (Number(a.dl) || 0))
    : (scope === 'all' ? allTargets : allTargets.filter((x) => x.kind === scope));
  const limited = limit > 0 ? scoped.slice(0, limit) : scoped;
  const targets = sliceTargetsForShard(limited, shardSpec);

  console.log(JSON.stringify({
    mode: apply ? 'APPLY' : 'DRY-RUN',
    scope,
    shard: shardSpec ? `${shardSpec.index}/${shardSpec.total}` : 'single',
    officialTotal: officialList.length,
    catalogTotal: existingCatalog.length,
    added: diff.added.length,
    updated: diff.updated.length,
    missingMain: (diff.missingMain || []).length,
    targetCount: targets.length,
    sample: targets.slice(0, 8).map((t) => `${t.p.id}(${t.kind})`)
  }, null, 2));

  if (!apply) return;

  const catalogUpdates = [];
  const queueUpdates = [];
  const failures = [];
  const sourceCounts = {};
  let cursor = 0;
  let synced = 0;
  let newImages = 0;
  let timeBudgetReached = false;
  const runWorker = createConcurrencyLimit(conc);

  await Promise.all(Array.from({ length: conc }, () => runWorker(async () => {
    while (cursor < targets.length) {
      if (hardDeadlineMs > 0 && Date.now() >= hardDeadlineMs) {
        timeBudgetReached = true;
        break;
      }
      const item = targets[cursor++];
      const { p, dl, up, kind } = item;
      const id = p.id;
      const repo = String(p.repo || '').trim();
      if (!repo) continue;
      try {
        let oldCard = null;
        if (kind === 'updated' || kind === 'repair-missing-main') {
          try {
            const cGot = await cos.get(`data/plugins/${id}.json`);
            if (cGot && cGot.status === 200 && cGot.body) oldCard = JSON.parse(cGot.body.toString('utf8'));
          } catch { }
        }
        const assets = await resolvePluginReleaseAssets(repo, { oldCard, kind, deadlineMs: hardDeadlineMs });
        const srcKey = assets.source || 'none';
        sourceCounts[srcKey] = (sourceCounts[srcKey] || 0) + 1;
        const manifestJson = assets.manifestJson || null;
        const version = String(assets.version || (manifestJson && manifestJson.version) || (oldCard && oldCard.v) || '').trim();
        const hasMain = Boolean(assets.mainBuf && assets.mainBuf.length > 0);
        if (kind === 'repair-missing-main' && !hasMain) {
          failures.push({ id, error: 'repair: main.js unavailable' });
          continue;
        }
        if (shouldDeferMissingMainUpdate({ kind, oldCard, hasMain })) {
          failures.push({ id, error: 'main.js unavailable; deferred for retry without advancing up' });
          continue;
        }
        const vaultRes = await uploadPluginVaultAssets(cos, id, assets, version, { deadlineMs: hardDeadlineMs });
        const readme = await fetchLatestReadme(repo);
        let imgs = oldCard && oldCard.imgs;
        if (readme && (!oldCard || !oldCard.oSha || oldCard.oSha !== sha256Str(readme).slice(0, 16))) {
          const ir = await syncNewPluginImages(cos, repo, readme, oldCard && oldCard.imgs, { deadlineMs: hardDeadlineMs });
          imgs = ir.imgs;
          newImages += ir.newlyUploaded;
        }
        let vers = Array.isArray(oldCard && oldCard.vers) ? oldCard.vers : [];
        if (vaultRes.archivedVersion) {
          const rawNote = assets.inlineReleaseNotes || await fetchLatestReleaseNotes(repo, vaultRes.archivedVersion, assets.resolvedTag);
          vers = mergeVersionHistory(vers, {
            v: vaultRes.archivedVersion,
            minV: String((manifestJson && manifestJson.minAppVersion) || ''),
            up,
            z: vaultRes.size,
            css: vaultRes.hasStyles,
            ...(rawNote ? { rawNote } : {})
          });
        }
        const mainSha = hasMain ? sha256Str(assets.mainBuf).slice(0, 16) : '';
        const { card, needsDocs, docChangeTypes } = buildCardPreservingLocalized({ p, oldCard, manifestJson, dl, up, vaultRes, readme, imgs, vers, mainSha });
        await cosPutVerified(cos, `data/plugins/${id}.json`, Buffer.from(JSON.stringify(card), 'utf8'), 'application/json; charset=utf-8', 'public, max-age=300', {}, { deadlineMs: hardDeadlineMs });
        catalogUpdates.push({ i: id, n: card.n, a: card.a, d: card.d, dl: card.dl, up: card.up, v: card.v, L: card.L, m: card.m, r: card.r });

        const hasExistingPack = Boolean(i18nPlugins[id]);
        const qEntry = classifyHarvestQueueEntry({
          id,
          name: card.n,
          repo,
          kind,
          dl,
          rank: rankById.get(id) || 0,
          oldCard,
          version,
          hasMain: Boolean(vaultRes.hasMain),
          mainSha,
          vaultSize: vaultRes.size || 0,
          hasExistingPack,
          needsDocs,
          docChangeTypes,
          bootstrapMinDl,
          bootstrapNewPlugins
        });
        if (qEntry) {
          queueUpdates.push(qEntry);
        }
        synced++;
        if (synced % 25 === 0 || synced === targets.length) {
          console.log(`[harvest] progress ${synced}/${targets.length} (failed=${failures.length}, imgs=${newImages})`);
        }
      } catch (e) {
        failures.push({ id, error: String((e && e.message) || e).slice(0, 160) });
      }
      if (delayMs > 0) await sleep(delayMs);
    }
  })));

  const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
  if (noFlush) {
    const outPath = deltaOutPath || path.resolve(`shard-delta-${shardSpec ? shardSpec.index : 0}.json`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify({
      shard: shardSpec ? `${shardSpec.index}/${shardSpec.total}` : 'single',
      generatedAt: new Date().toISOString(),
      elapsedSec,
      timeBudgetReached,
      synced,
      failed: failures.length,
      newImages,
      sources: sourceCounts,
      catalogUpdates,
      queueUpdates,
      failures: failures.slice(0, 20)
    }), 'utf8');
    console.log('[harvest-shard] DONE', JSON.stringify({ outPath, synced, failed: failures.length, queued: queueUpdates.length, newImages, sources: sourceCounts, elapsedSec, timeBudgetReached }));
    return;
  }

  const flushed = await flushAll(cos, { officialList, officialStats, existingCatalog, diff, catalogUpdates, queueUpdates });
  console.log('[harvest] DONE', JSON.stringify({ synced, failed: failures.length, newImages, sources: sourceCounts, elapsedSec, timeBudgetReached, ...flushed }));
}

if (require.main === module) {
  main().catch((e) => {
    console.error('HARVEST_FAILED:', e.message);
    process.exit(1);
  });
}

module.exports = {
  computeSyncDiff,
  sortTargetsByPriority,
  sliceTargetsForShard,
  buildCardPreservingLocalized,
  classifyHarvestQueueEntry,
  buildTagCandidates,
  buildTagAssetUrls,
  extractImageRefs,
  resolvePluginReleaseAssets,
  shouldDeferMissingMainUpdate,
  mergeVersionHistory,
  mergeAuditQueue,
  decodeJsonBody,
  cosPutVerified,
  KNOWN_NATIVE_ZH_IDS
};
