#!/usr/bin/env node
'use strict';
/**
 * lib/obsidian-mirror.js — Mirror the latest stable Linux Obsidian AppImage into object storage.
 * Requires COS_SECRET_ID, COS_SECRET_KEY, COS_BUCKET, COS_REGION from environment variables.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { Cos } = require('./cos');

const RELEASE_API = 'https://api.github.com/repos/obsidianmd/obsidian-releases/releases/latest';
const COS_PREFIX = 'tools/obsidian';
const COS_META_KEY = `${COS_PREFIX}/latest.json`;

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve(hash.digest('hex')));
    rs.on('error', reject);
  });
}

function httpsGetText(url, { headers = {}, timeoutMs = 20000, redirectsLeft = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'obm-daily-harvester/1.0', ...headers }, timeout: timeoutMs }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        resolve(httpsGetText(nextUrl, { headers, timeoutMs, redirectsLeft: redirectsLeft - 1 }));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`Timeout fetching ${url}`)));
  });
}

function downloadFile(url, destPath, { timeoutMs = 180000, redirectsLeft = 6 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'obm-daily-harvester/1.0' }, timeout: timeoutMs }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        resolve(downloadFile(nextUrl, destPath, { timeoutMs, redirectsLeft: redirectsLeft - 1 }));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
        return;
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const ws = fs.createWriteStream(destPath);
      res.pipe(ws);
      ws.on('finish', () => ws.close(() => resolve(destPath)));
      ws.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`Timeout downloading ${url}`)));
  });
}

function selectAsset(assets, arch) {
  const list = Array.isArray(assets) ? assets : [];
  if (arch === 'arm64') {
    return list.find((a) => a && typeof a.name === 'string' && /^Obsidian-[\d.]+-arm64\.AppImage$/i.test(a.name)) || null;
  }
  return list.find((a) => a && typeof a.name === 'string' && /^Obsidian-[\d.]+\.AppImage$/i.test(a.name) && !/-arm64\.AppImage$/i.test(a.name)) || null;
}

async function syncObsidianToCos({ cos, archList = ['x64'], force = false }) {
  const headers = { Accept: 'application/vnd.github+json' };
  const token = String(process.env.GITHUB_TOKEN || '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  const latestRaw = await httpsGetText(RELEASE_API, { headers });
  const latest = JSON.parse(latestRaw);
  const tagName = String(latest.tag_name || '').trim();
  const version = tagName.replace(/^v/i, '');
  if (!version) throw new Error('Unable to parse latest Obsidian release version');

  let oldMeta = null;
  try {
    const got = await cos.get(COS_META_KEY);
    if (got && got.status === 200 && got.body) oldMeta = JSON.parse(got.body.toString('utf8'));
  } catch { }

  if (!force && oldMeta && oldMeta.version === version && oldMeta.assets) {
    let allPresent = true;
    for (const arch of archList) {
      const a = oldMeta.assets[arch];
      if (!a || !a.key) { allPresent = false; break; }
      const hd = await cos.head(a.key).catch(() => null);
      if (!hd || hd.status !== 200 || (a.size && Number(hd.headers['content-length']) !== a.size)) {
        allPresent = false;
        break;
      }
    }
    if (allPresent) return { updated: false, version, tagName, skipped: 'up_to_date' };
  }

  const stageDir = path.join(os.tmpdir(), `ob-mirror-${Date.now()}`);
  fs.mkdirSync(stageDir, { recursive: true });
  const newAssets = (oldMeta && oldMeta.version === version && oldMeta.assets) ? { ...oldMeta.assets } : {};
  const newKeys = new Set(Object.values(newAssets).map((a) => a && a.key).filter(Boolean));
  try {
    for (const arch of archList) {
      const asset = selectAsset(latest.assets, arch);
      if (!asset || !asset.browser_download_url) {
        throw new Error(`No Linux AppImage asset found for arch=${arch} in ${tagName}`);
      }
      const tmpPath = path.join(stageDir, asset.name);
      await downloadFile(asset.browser_download_url, tmpPath);
      const size = fs.statSync(tmpPath).size;
      const sha256 = await sha256File(tmpPath);
      const key = `${COS_PREFIX}/${asset.name}`;
      const buf = fs.readFileSync(tmpPath);
      await cos.putMultipart(key, buf, {
        contentType: 'application/octet-stream',
        cacheControl: 'public, max-age=86400',
        partSize: 2 * 1024 * 1024,
        partConc: 3
      });
      const hd = await cos.head(key);
      if (!hd || hd.status !== 200 || Number(hd.headers['content-length']) !== size) {
        throw new Error(`COS upload verification failed for ${key}`);
      }
      newAssets[arch] = { name: asset.name, key, size, sha256 };
      newKeys.add(key);
      try { fs.rmSync(tmpPath, { force: true }); } catch { }
    }

    const nextMeta = {
      schemaVersion: 1,
      version,
      tagName,
      publishedAt: String(latest.published_at || ''),
      updatedAt: new Date().toISOString(),
      assets: newAssets
    };
    const metaBuf = Buffer.from(JSON.stringify(nextMeta, null, 2), 'utf8');
    await cos.putBuffer(COS_META_KEY, metaBuf, 'application/json; charset=utf-8');
    const deletedKeys = [];
    if (oldMeta && oldMeta.assets) {
      for (const prev of Object.values(oldMeta.assets)) {
        if (prev && prev.key && !newKeys.has(prev.key)) {
          try { await cos.del(prev.key); deletedKeys.push(prev.key); } catch { }
        }
      }
    }
    return { updated: true, ...nextMeta, deletedKeys };
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { }
  }
}

if (require.main === module) {
  const args = Object.fromEntries(process.argv.slice(2).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.replace(/^--/, ''), true] : [a.slice(2, i), a.slice(i + 1)];
  }));
  const SecretId = String(process.env.COS_SECRET_ID || '').trim();
  const SecretKey = String(process.env.COS_SECRET_KEY || '').trim();
  const Bucket = String(process.env.COS_BUCKET || '').trim();
  const Region = String(process.env.COS_REGION || '').trim();
  if (!SecretId || !SecretKey || !Bucket || !Region) {
    console.error('Missing required env vars: COS_SECRET_ID, COS_SECRET_KEY, COS_BUCKET, COS_REGION');
    process.exit(1);
  }
  const cos = new Cos({
    SecretId,
    SecretKey,
    Bucket,
    Region,
    Accelerate: process.env.COS_ACCELERATE === '1' || process.env.COS_ACCELERATE === 'true'
  });
  const archList = String(args.arch || 'x64').split(',').map((s) => s.trim()).filter(Boolean);
  syncObsidianToCos({ cos, archList, force: Boolean(args.force) })
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((e) => {
      console.error('OBSIDIAN_MIRROR_FAILED:', e.message);
      process.exit(1);
    });
}

module.exports = { syncObsidianToCos };
