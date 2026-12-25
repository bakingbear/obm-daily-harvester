#!/usr/bin/env node
'use strict';
/**
 * lib/webhook.js — Optional HMAC-SHA256 signed completion notification.
 * Non-fatal: skipped cleanly when URL/secret are absent or network hiccups occur.
 */
const crypto = require('crypto');

function signWebhookPayload(secret, timestamp, rawBody) {
  return crypto
    .createHmac('sha256', String(secret || ''))
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
}

async function sendWebhook({
  url = process.env.WEBHOOK_URL || '',
  secret = process.env.WEBHOOK_SECRET || '',
  payload = { event: 'daily-harvest-completed', source: 'github-actions' },
  timeoutMs = 15000
} = {}) {
  const cleanUrl = String(url || '').trim();
  const cleanSecret = String(secret || '').trim();
  if (!cleanUrl || !cleanSecret) {
    return { skipped: true, reason: 'missing_env' };
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const rawBody = JSON.stringify({ ...payload, sentAt: new Date().toISOString() });
  const sig = signWebhookPayload(cleanSecret, timestamp, rawBody);
  const res = await fetch(cleanUrl, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      'X-Obm-Timestamp': timestamp,
      'X-Obm-Signature': sig
    },
    body: rawBody
  });
  const text = await res.text().catch(() => '');
  return { skipped: false, ok: res.ok, status: res.status, body: text.slice(0, 300) };
}

if (require.main === module) {
  sendWebhook({
    payload: {
      event: 'daily-harvest-completed',
      source: 'github-actions',
      runId: process.env.GITHUB_RUN_ID || '',
      ref: process.env.GITHUB_REF_NAME || ''
    }
  }).then((r) => {
    console.log('[webhook]', JSON.stringify(r));
    if (!r.skipped && !r.ok) {
      console.warn('[webhook] receiver did not return 2xx; scheduled fallback will pick up the queue.');
    }
  }).catch((e) => {
    console.warn('[webhook] request failed (non-fatal):', e && e.message);
  });
}

module.exports = { signWebhookPayload, sendWebhook };
