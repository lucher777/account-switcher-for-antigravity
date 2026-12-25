'use strict';
// Quota of the *currently signed-in* account, asked from this window's local agy backend.
const http = require('http');
const https = require('https');

const SERVICE = 'exa.language_server_pb.LanguageServerService';

function httpGet(mod, port, timeout = 2000) {
  return new Promise((resolve) => {
    const req = mod.request({ hostname: '127.0.0.1', port, path: '/', method: 'GET', rejectUnauthorized: false, agent: false, timeout },
      (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString('utf8') })); });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

function rpc(port, method, csrf, body = {}, timeout = 8000, signal) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({
      hostname: '127.0.0.1', port, path: `/${SERVICE}/${method}`, method: 'POST', rejectUnauthorized: false, agent: false, timeout, signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': csrf, 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      const c = []; res.on('data', (d) => c.push(d));
      res.on('end', () => {
        const txt = Buffer.concat(c).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`${method} HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(txt)); } catch { reject(new Error(`${method}: invalid JSON`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${method} timed out`)));
    req.on('error', reject);
    req.write(data); req.end();
  });
}

function toIso(t) {
  if (!t) return undefined;
  if (typeof t === 'string') { const d = new Date(t); return isNaN(d) ? undefined : d.toISOString(); }
  const sec = typeof t.seconds === 'string' ? Number(t.seconds) : t.seconds;
  return Number.isFinite(sec) ? new Date(sec * 1000).toISOString() : undefined;
}
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function bucket(b, group) {
  if (!b || typeof b !== 'object') return undefined;
  const id = str(b.bucketId) || '';
  return {
    name: str(b.displayName) || id || 'quota',
    // flat buckets may come without a group name; "3p-*" ids are the shared Claude / GPT limits
    group: group || str(b.groupDisplayName) || (/^3p-/i.test(id) ? 'Claude and GPT models' : /^(gemini|5h|weekly|default)/i.test(id) ? 'Gemini Models' : undefined),
    window: str(b.window),
    remaining: typeof b.remainingFraction === 'number' ? b.remainingFraction : undefined,
    resetTime: toIso(b.resetTime),
  };
}

// Locate this window's agy: hub port (HTTP, gives csrf) + its HTTPS language-server port.
async function locate(bridge, ppid) {
  const r = await bridge.call({ op: 'agyInfo', ppid }, 20000);
  const p = (r.agy || [])[0];
  if (!p) throw new Error('no agy process for this window');
  const cl = p.commandLine || '';
  const hub = Number((/--hub-port=(\d+)/.exec(cl) || [])[1]);
  const cmdCsrf = (/--csrf_token[= ]([a-f0-9-]+)/i.exec(cl) || [])[1];
  let csrf = cmdCsrf;
  if (hub) {
    const boot = await httpGet(http, hub);
    const m = boot && /csrfToken"?\s*[:=]\s*"([^"]+)"/i.exec(boot.body);
    if (m) csrf = m[1];
  }
  if (!csrf) throw new Error('csrf token not found');
  let ls;
  for (const port of (p.ports || []).filter((x) => x !== hub)) {
    if (await httpGet(https, port, 1500)) { ls = port; break; }
  }
  if (!ls) throw new Error('agy language-server port not found');
  return { pid: p.pid, hub, ls, csrf };
}

async function fetchQuota(ep) {
  // Two sources: the summary (account-level windows, may be refused for some accounts)
  // and GetUserStatus (every model incl. Claude / GPT-OSS). Use both.
  let windows = [], tier, summaryError;
  try {
    const res = (await rpc(ep.ls, 'RetrieveUserQuotaSummary', ep.csrf, { forceRefresh: true })).response;
    if (res) {
      const groups = Array.isArray(res.groups) ? res.groups : [];
      let bs = (Array.isArray(res.buckets) ? res.buckets : []).map((b) => bucket(b)).filter(Boolean);
      if (!bs.length) bs = groups.flatMap((g) => (g.buckets || []).map((b) => bucket(b, str(g.displayName)))).filter(Boolean);
      windows = bs.map((b) => ({ ...b, kind: 'window' }));
      // res.description is an explanatory sentence, not the plan name; the plan comes from GetUserStatus below
    }
  } catch (e) { summaryError = e.message; }

  let models = [], email, statusError;
  try {
    const us = (await rpc(ep.ls, 'GetUserStatus', ep.csrf, {})).userStatus;
    if (us) {
      const cfgs = (us.cascadeModelConfigData && us.cascadeModelConfigData.clientModelConfigs) || [];
      models = cfgs.filter((c) => c && c.quotaInfo).map((c) => ({
        name: str(c.label) || str(c.modelId) || 'model',
        group: 'Models',
        kind: 'model',
        remaining: typeof c.quotaInfo.remainingFraction === 'number' ? c.quotaInfo.remainingFraction : undefined,
        resetTime: toIso(c.quotaInfo.resetTime),
      }));
      tier = tier || cleanTier(us.userTier && (us.userTier.name || us.userTier.id));
      email = str(us.email);
    }
  } catch (e) { statusError = e.message; }

  if (!windows.length && !models.length) throw new Error(`no quota data (summary: ${summaryError || 'empty'}; status: ${statusError || 'empty'})`);
  return { buckets: [...windows, ...models], tier, email, summaryError: windows.length ? undefined : (summaryError || 'no 5h/7d data'), source: `summary=${windows.length}${summaryError ? '(' + summaryError.slice(0, 60) + ')' : ''} models=${models.length}`, windowNames: windows.map((w) => `${w.group || '-'}/${w.name}|${w.window || ''}|${w.remaining}|${w.resetTime || ''}`) };
}

// Interactive Google sign-in handled by agy itself (opens the browser, writes the credential).
async function login(ep, signal) {
  const r = await rpc(ep.ls, 'Login', ep.csrf, { isGcpTos: false, additionalScopes: [], enableBusinessLogin: false }, 5 * 60 * 1000, signal);
  return r && r.authResult;
}

// Parse a RetrieveUserQuotaSummary payload (from agy or straight from Code Assist).
function parseSummary(res) {
  if (!res) return { windows: [], tier: undefined };
  const groups = Array.isArray(res.groups) ? res.groups : [];
  let bs = (Array.isArray(res.buckets) ? res.buckets : []).map((b) => bucket(b)).filter(Boolean);
  if (!bs.length) bs = groups.flatMap((g) => (g.buckets || []).map((b) => bucket(b, str(g.displayName)))).filter(Boolean);
  return { windows: bs.map((b) => ({ ...b, kind: 'window' })), tier: undefined };   // description is prose, not the plan name
}

// Valid quota readings always include the Gemini Models group (1 window for Starter/Free,
// 2 windows for Pro Trial, 4 windows with Claude/GPT for paid Pro / Ultra).
const hasGroup = (bs, re) => (bs || []).some((b) => b.kind === 'window' && re.test(b.group || ''));
const complete = (bs) => hasGroup(bs, /^gemini models?$/i);
const shortGroup = (g) => (/claude|gpt/i.test(g || '') ? 'Claude' : /^gemini models?$/i.test((g || '').trim()) ? 'Gemini' : '');

/** Normalized Gemini / Claude window summary with reset-time expiry applied; headline strictly prioritizes Gemini 7d. */
function summarizeWindows(q, now = Date.now()) {
  const empty = { gemini: { h5: null, d7: null }, claude: { h5: null, d7: null }, rows: [], headline: null };
  if (!q || !Array.isArray(q.buckets)) return empty;
  const rank = (v, list) => { const i = list.indexOf(v); return i < 0 ? list.length : i; };
  const rows = q.buckets
    .filter((b) => b && b.kind === 'window' && typeof b.remaining === 'number')
    .map((b) => {
      const grp = shortGroup(b.group);
      const expired = !!(b.resetTime && new Date(b.resetTime).getTime() <= now);
      const remaining = expired ? 1 : b.remaining;
      return { grp, kind: b.window, remaining, usedPct: remaining <= 0 ? 100 : Math.min(99, Math.round((1 - remaining) * 100)), resetTime: b.resetTime, expired };
    })
    .filter((r) => r.grp)
    .sort((a, b) => rank(a.grp, ['Gemini', 'Claude']) - rank(b.grp, ['Gemini', 'Claude']) || rank(a.kind, ['5h', 'weekly']) - rank(b.kind, ['5h', 'weekly']));

  const pick = (grp, kind) => rows.find((r) => r.grp === grp && r.kind === kind) || null;
  const gemini = { h5: pick('Gemini', '5h'), d7: pick('Gemini', 'weekly') };
  const claude = { h5: pick('Claude', '5h'), d7: pick('Claude', 'weekly') };
  const headline = gemini.d7
    ? { ...gemini.d7, label: '7d', unit: '7d used' }
    : gemini.h5
      ? { ...gemini.h5, label: '5h', unit: '5h used' }
      : null;
  return { gemini, claude, rows, headline };
}

// A plan name is short ("Google AI Pro", "g1-pro-tier"); Google's explanatory prose is not.
function cleanTier(t) {
  t = str(t);
  return t && t.length <= 40 && !/[.,]/.test(t) ? t : undefined;
}

module.exports = { locate, fetchQuota, login, parseSummary, cleanTier, complete, shortGroup, summarizeWindows };
