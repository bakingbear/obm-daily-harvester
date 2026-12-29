'use strict';
/**
 * lib/snapshot.js — Create pre-flush object storage snapshots with SHA-256 verification.
 * All bucket credentials must come from environment variables.
 */
const crypto = require('crypto');
const { Cos } = require('./cos');

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sanitizeId(raw) {
  const s = String(raw || '').trim();
  if (!s || !/^[A-Za-z0-9._-]{1,80}$/.test(s)) {
    throw new Error(`Invalid snapshot id: ${s}`);
  }
  return s;
}

function parseArgs(argv) {
  const out = { _: [] };
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) out[arg.slice(2, eq)] = arg.slice(eq + 1);
      else out[arg.slice(2)] = true;
    } else {
      out._.push(arg);
    }
  }
  return out;
}

function requireCosFromEnv() {
  const SecretId = String(process.env.COS_SECRET_ID || '').trim();
  const SecretKey = String(process.env.COS_SECRET_KEY || '').trim();
  const Bucket = String(process.env.COS_BUCKET || '').trim();
  const Region = String(process.env.COS_REGION || '').trim();
  if (!SecretId || !SecretKey || !Bucket || !Region) {
    throw new Error('Missing required env vars: COS_SECRET_ID, COS_SECRET_KEY, COS_BUCKET, COS_REGION');
  }
  return new Cos({
    SecretId,
    SecretKey,
    Bucket,
    Region,
    Accelerate: process.env.COS_ACCELERATE === '1' || process.env.COS_ACCELERATE === 'true'
  });
}

async function putAndVerify(cos, key, bodyBuf, contentType = 'application/json; charset=utf-8', extraHeaders = {}) {
  if (bodyBuf.length >= 1024 * 1024 && typeof cos.putMultipart === 'function') {
    await cos.putMultipart(key, bodyBuf, {
      contentType,
      cacheControl: 'public, max-age=300',
      extraHeaders,
      partSize: 1024 * 1024,
      partConc: 3,
      partTimeout: 75000
    });
  } else {
    const putRes = await cos.request({
      method: 'PUT',
      key,
      body: bodyBuf,
      headers: Object.assign({ 'Content-Type': contentType, 'Content-Length': bodyBuf.length, 'Cache-Control': 'public, max-age=300' }, extraHeaders),
      timeout: 60000
    });
    if (!putRes || putRes.status < 200 || putRes.status >= 300) {
      throw new Error(`PUT ${key} failed: HTTP ${putRes && putRes.status}`);
    }
  }
  const headRes = await cos.head(key);
  if (!headRes || headRes.status !== 200) {
    throw new Error(`HEAD ${key} failed: HTTP ${headRes && headRes.status}`);
  }
  const remoteLen = Number(headRes.headers && headRes.headers['content-length']);
  if (Number.isFinite(remoteLen) && remoteLen !== bodyBuf.length) {
    throw new Error(`Length mismatch ${key}: local=${bodyBuf.length} remote=${remoteLen}`);
  }
}

async function copyOrPutSnapshot(cos, srcKey, dstKey, buf, extraHeaders = {}) {
  if (typeof cos.copyObject === 'function') {
    try {
      const cp = await cos.copyObject(dstKey, srcKey, {
        contentType: 'application/json; charset=utf-8',
        cacheControl: 'public, max-age=300',
        extraHeaders,
        timeout: 30000
      });
      if (cp && cp.status >= 200 && cp.status < 300) {
        const hd = await cos.head(dstKey);
        if (hd && hd.status === 200 && Number(hd.headers && hd.headers['content-length']) === buf.length) {
          return 'copy';
        }
      }
    } catch { }
  }
  await putAndVerify(cos, dstKey, buf, 'application/json; charset=utf-8', extraHeaders);
  return 'put';
}

async function createSnapshot(cos, { snapshotId, dryRun = false } = {}) {
  const sid = sanitizeId(snapshotId);
  const baseKeys = ['data/manifest.json', 'data/i18n/index.json', 'data/catalog.json'];
  const prefix = `data/_snapshots/${sid}`;
  const items = [];
  const missing = [];
  for (const key of baseKeys) {
    const got = await cos.get(key, { rawBody: true });
    if (!got || got.status !== 200 || !got.body) {
      missing.push(key);
      continue;
    }
    const buf = Buffer.isBuffer(got.body) ? got.body : Buffer.from(got.body);
    const ce = String((got.headers && got.headers['content-encoding']) || '');
    const extraHeaders = /\bgzip\b/i.test(ce) ? { 'content-encoding': 'gzip', vary: 'Accept-Encoding' } : {};
    const snapshotKey = `${prefix}/${key}`;
    let method = 'dry-run';
    if (!dryRun) method = await copyOrPutSnapshot(cos, key, snapshotKey, buf, extraHeaders);
    items.push({ key, snapshotKey, sha256: sha256Hex(buf), bytes: buf.length, method, ...(extraHeaders['content-encoding'] ? { contentEncoding: 'gzip' } : {}) });
  }
  const meta = {
    schemaVersion: 1,
    snapshotId: sid,
    createdAt: new Date().toISOString(),
    dryRun: Boolean(dryRun),
    count: items.length,
    missing,
    items
  };
  if (!dryRun) {
    await putAndVerify(cos, `${prefix}/snapshot-meta.json`, Buffer.from(JSON.stringify(meta, null, 2), 'utf8'));
  }
  return meta;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const snapshotId = String(args.id || process.env.GITHUB_RUN_ID || '').trim();
  if (!snapshotId) {
    console.error('Usage: node lib/snapshot.js --id=<snapshotId> [--dry-run]');
    process.exit(1);
  }
  createSnapshot(requireCosFromEnv(), { snapshotId, dryRun: Boolean(args['dry-run']) })
    .then((res) => console.log(JSON.stringify({ action: 'snapshot', snapshotId: res.snapshotId, count: res.count, missing: res.missing }, null, 2)))
    .catch((e) => {
      console.error('SNAPSHOT_FAILED:', e.message);
      process.exit(1);
    });
}

module.exports = { createSnapshot, sha256Hex };
