const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const urlHash = u => crypto.createHash('sha1').update(u).digest('hex').slice(0, 16);
const TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', avif: 'image/avif' };
function filePath(dir, file) {
  if (!/^[a-f0-9]{16}(?:-[a-f0-9]{16})?\.(?:png|jpg|webp|gif|svg|avif|bin)$/.test(file)) throw Error('invalid image filename');
  return path.join(dir, file);
}
async function validateImage(buf) {
  const start = buf.subarray(0, 2048).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (/^(?:<!doctype\s+html|<html\b)/i.test(start)) throw Error('HTML is not an image');
  const svg = /^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg\b/i.test(start);
  const options = { failOn: 'warning', limitInputPixels: 16000000 };
  const meta = await sharp(buf, options).metadata();
  if (meta.format === 'svg' && /<script\b|<foreignObject\b|<!DOCTYPE|<!ENTITY|\bon\w+\s*=|(?:href|src)\s*=\s*["']\s*(?:https?:|\/\/|javascript:)/i.test(buf.toString('utf8'))) throw Error('unsupported active SVG');
  const pages = meta.pages || 1;
  if (!meta.width || !meta.height || pages > 1000 || meta.width * meta.height * pages > 512000000) throw Error('invalid dimensions or frame pixel budget exceeded');
  const format = svg ? 'svg' : meta.format === 'jpeg' ? 'jpg' : meta.format === 'heif' && meta.compression === 'av1' ? 'avif' : meta.format;
  if (!TYPES[format]) throw Error('unsupported image format');
  // metadata() only reads headers; force real decoding of pixels and GIF frames.
  // Decode animations frame-by-frame, avoiding one giant stacked RGBA allocation.
  for (let page = 0; page < pages; page++) await sharp(buf, { ...options, page, pages: 1 }).raw().toBuffer();
  return { format, width: meta.width, height: meta.height, pages: meta.pages || 1, sha256: sha256(buf), bytes: buf.length };
}
function readRecords(file, required = false) {
  if (!fs.existsSync(file)) { if (required) throw Error('mapping file missing'); return new Map(); }
  const map = new Map(); let n = 0;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    n++; if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { throw Error('invalid JSONL line ' + n); }
    if (typeof o.u !== 'string' || !/^https?:\/\//i.test(o.u) || typeof o.f !== 'string') throw Error('invalid mapping line ' + n);
    filePath('.', o.f); map.set(o.u, o);
  }
  return map;
}
function atomicWrite(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  fs.writeFileSync(tmp, bytes, { flag: 'wx' }); fs.renameSync(tmp, file);
}
function parseArgs(args) {
  return Object.fromEntries(args.map(a => { const i = a.indexOf('='); return i < 0 ? [a.replace(/^--/, ''), true] : [a.slice(0, i).replace(/^--/, ''), a.slice(i + 1)]; }));
}
module.exports = { validateImage, readRecords, atomicWrite, sha256, urlHash, filePath, TYPES, parseArgs };
