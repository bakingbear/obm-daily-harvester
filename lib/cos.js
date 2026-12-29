// 极简腾讯云 COS 客户端（只用 Node 内置 crypto/https，不装 SDK）
const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const zlib = require('zlib');

const sha1hex = (s) => crypto.createHash('sha1').update(s).digest('hex');
const hmac = (key, s) => crypto.createHmac('sha1', key).update(s).digest('hex');
const md5Base64 = (buf) => crypto.createHash('md5').update(buf).digest('base64');
const cosEncode = (s) => encodeURIComponent(String(s))
  .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

function encodeCosKey(key) {
  return String(key || '').split('/').map(encodeURIComponent).join('/');
}

function buildQueryString(query) {
  if (!query || typeof query !== 'object') return '';
  const entries = Object.entries(query).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) return '';
  return entries
    .map(([k, v]) => (v === '' ? encodeURIComponent(k) : `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`))
    .join('&');
}

class Cos {
  constructor({ SecretId, SecretKey, Bucket, Region, Host, Accelerate }) {
    this.SecretId = SecretId;
    this.SecretKey = SecretKey;
    this.Bucket = Bucket;
    this.Region = Region;
    this.regionHost = `${Bucket}.cos.${Region}.myqcloud.com`;
    const envHost = String(Host || process.env.COS_HOST || process.env.COS_ENDPOINT || '')
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '');
    const useAccel = Boolean(Accelerate || process.env.COS_ACCELERATE === '1' || process.env.COS_ACCELERATE === 'true');
    this.host = envHost || (useAccel ? `${Bucket}.cos.accelerate.myqcloud.com` : this.regionHost);
    this.isAccelerated = this.host !== this.regionHost;
  }

  sign(method, pathname, headers, query) {
    const now = Math.floor(Date.now() / 1000);
    const keyTime = `${now - 60};${now + 3600}`;
    const signKey = hmac(this.SecretKey, keyTime);

    const lowerHeaders = Object.create(null);
    for (const [k, v] of Object.entries(headers || {})) {
      if (v === undefined || v === null) continue;
      lowerHeaders[k.toLowerCase()] = String(v);
    }
    const headerList = Object.keys(lowerHeaders).sort();
    const headerString = headerList
      .map((k) => `${cosEncode(k)}=${cosEncode(lowerHeaders[k])}`)
      .join('&');

    const lowerQuery = Object.create(null);
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null) continue;
      lowerQuery[k.toLowerCase()] = String(v);
    }
    const paramList = Object.keys(lowerQuery).sort();
    const paramString = paramList
      .map((k) => `${cosEncode(k)}=${cosEncode(lowerQuery[k])}`)
      .join('&');

    const httpString = `${method.toLowerCase()}\n${pathname}\n${paramString}\n${headerString}\n`;
    const stringToSign = `sha1\n${keyTime}\n${sha1hex(httpString)}\n`;
    const signature = hmac(signKey, stringToSign);

    return `q-sign-algorithm=sha1&q-ak=${this.SecretId}&q-sign-time=${keyTime}&q-key-time=${keyTime}` +
      `&q-header-list=${headerList.join(';')}&q-url-param-list=${paramList.join(';')}&q-signature=${signature}`;
  }

  request({ method, key, body, headers = {}, query, timeout = 60000, rawBody = false }) {
    const pathname = '/' + encodeCosKey(key);
    const normHeaders = Object.create(null);
    for (const [k, v] of Object.entries(headers || {})) {
      if (v === undefined || v === null) continue;
      normHeaders[k.toLowerCase()] = String(v);
    }
    normHeaders.host = this.host;
    const auth = this.sign(method, pathname, normHeaders, query);
    const qs = buildQueryString(query);
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: this.host,
        path: pathname + (qs ? '?' + qs : ''),
        method,
        headers: Object.assign({}, normHeaders, { Authorization: auth })
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          const wireLength = buf.length;
          const ce = String((res.headers && res.headers['content-encoding']) || '');
          const isOk = res.statusCode >= 200 && res.statusCode < 300;
          if (method !== 'HEAD' && !rawBody && isOk && /\bgzip\b/i.test(ce) && buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
            try {
              buf = zlib.gunzipSync(buf);
            } catch (err) {
              reject(new Error(`COS gzip inflate failed ${key}: ${err && err.message ? err.message : err}`));
              return;
            }
          }
          resolve({ status: res.statusCode, headers: res.headers, body: buf, wireLength });
        });
      });
      req.on('error', reject);
      req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
      if (body && body.length > 0) req.write(body);
      req.end();
    });
  }

  async putFile(key, filePath, contentType) {
    const buf = fs.readFileSync(filePath);
    const headers = { 'content-type': contentType || 'application/octet-stream', 'content-length': buf.length };
    return this.request({ method: 'PUT', key, body: buf, headers });
  }

  async putBuffer(key, buf, contentType) {
    const headers = { 'content-type': contentType || 'application/octet-stream', 'content-length': buf.length };
    return this.request({ method: 'PUT', key, body: buf, headers });
  }

  async copyObject(dstKey, srcKey, { contentType, cacheControl, extraHeaders = {}, timeout = 30000 } = {}) {
    // 腾讯云 COS x-cos-copy-source 必须使用地域源域名（开启全球加速时同样适用）
    const copySource = `${this.regionHost}/${encodeCosKey(srcKey)}`;
    const headers = Object.assign({
      'x-cos-copy-source': copySource,
      'x-cos-metadata-directive': 'Replaced',
      'content-length': 0
    }, contentType ? { 'content-type': contentType } : {}, cacheControl ? { 'cache-control': cacheControl } : {}, extraHeaders);
    return this.request({ method: 'PUT', key: dstKey, headers, timeout });
  }

  async putMultipart(key, buf, {
    contentType = 'application/octet-stream',
    cacheControl,
    extraHeaders = {},
    partSize = 1024 * 1024,
    partConc = 3,
    partTimeout = 75000,
    partRetries = 4,
    deadlineMs = 0
  } = {}) {
    const checkDeadline = () => {
      if (deadlineMs > 0 && Date.now() >= deadlineMs) {
        throw new Error('已达收尾截止时间，中止本次分片上传');
      }
    };
    const initHeaders = Object.assign({
      'content-type': contentType,
      'content-length': 0
    }, cacheControl ? { 'cache-control': cacheControl } : {}, extraHeaders);

    checkDeadline();
    const initRes = await this.request({ method: 'POST', key, query: { uploads: '' }, headers: initHeaders, timeout: 30000 });
    if (initRes.status !== 200) {
      throw new Error(`COS 分片初始化失败 ${key}: HTTP ${initRes.status} ${initRes.body.toString('utf8').slice(0, 160)}`);
    }
    const uploadId = (initRes.body.toString('utf8').match(/<UploadId>([^<]+)<\/UploadId>/i) || [])[1];
    if (!uploadId) {
      throw new Error(`COS 分片初始化未返回 UploadId: ${key}`);
    }

    const totalParts = Math.ceil(buf.length / partSize);
    const parts = new Array(totalParts);
    let nextPart = 1;
    let firstErr = null;
    const workers = Math.min(Math.max(1, Number(partConc) || 3), totalParts);

    try {
      await Promise.all(Array.from({ length: workers }, async () => {
        while (!firstErr) {
          const partNumber = nextPart++;
          if (partNumber > totalParts) break;
          const start = (partNumber - 1) * partSize;
          const end = Math.min(buf.length, start + partSize);
          const chunk = buf.subarray(start, end);
          const chunkHeaders = {
            'content-length': chunk.length,
            'content-md5': md5Base64(chunk)
          };
          let etag = '';
          let lastErr = null;
          for (let attempt = 0; attempt < partRetries; attempt++) {
            if (firstErr) return;
            try {
              checkDeadline();
              const pRes = await this.request({
                method: 'PUT',
                key,
                query: { partNumber: String(partNumber), uploadId },
                body: chunk,
                headers: chunkHeaders,
                timeout: partTimeout
              });
              if (pRes.status === 200 && pRes.headers && pRes.headers.etag) {
                etag = pRes.headers.etag;
                lastErr = null;
                break;
              }
              lastErr = new Error(`HTTP ${pRes.status} ${pRes.body.toString('utf8').slice(0, 140)}`);
            } catch (e) {
              lastErr = e;
              if (String(e.message || '').includes('收尾截止时间')) break;
            }
            if (attempt < partRetries - 1 && !firstErr) {
              await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
            }
          }
          if (lastErr || !etag) {
            firstErr = new Error(`COS 分片 ${partNumber}/${totalParts} 上传失败 ${key}: ${lastErr ? lastErr.message : 'missing ETag'}`);
            return;
          }
          parts[partNumber - 1] = { partNumber, etag };
        }
      }));
      if (firstErr) throw firstErr;

      checkDeadline();
      const xml = '<CompleteMultipartUpload>' +
        parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`).join('') +
        '</CompleteMultipartUpload>';
      const xmlBuf = Buffer.from(xml, 'utf8');
      const compRes = await this.request({
        method: 'POST',
        key,
        query: { uploadId },
        body: xmlBuf,
        headers: { 'content-type': 'application/xml', 'content-length': xmlBuf.length },
        timeout: 45000
      });
      const compTxt = compRes.body.toString('utf8');
      if (compRes.status !== 200 || !compTxt.includes('<CompleteMultipartUploadResult')) {
        throw new Error(`COS 分片合并失败 ${key}: HTTP ${compRes.status} ${compTxt.slice(0, 180)}`);
      }
      return compRes;
    } catch (e) {
      // 清理未完成的分片碎片，避免桶内残留孤儿分片
      try {
        await this.request({ method: 'DELETE', key, query: { uploadId }, timeout: 15000 });
      } catch { }
      throw e;
    }
  }

  async head(key) {
    return this.request({ method: 'HEAD', key, timeout: 25000 });
  }

  async get(key, opts = {}) {
    return this.request({ method: 'GET', key, timeout: 60000, rawBody: Boolean(opts && opts.rawBody) });
  }

  async del(key) {
    return this.request({ method: 'DELETE', key, timeout: 25000 });
  }
}

function loadCreds(file) {
  const txt = fs.readFileSync(file, 'utf8');
  const o = {};
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z]+)\s*=\s*(.+?)\s*$/);
    if (m) o[m[1]] = m[2];
  }
  return o;
}

module.exports = { Cos, loadCreds };
