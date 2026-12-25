'use strict';
// Google OAuth (installed-app, loopback) with an explicit account chooser, plus token refresh
// for saved accounts. No OAuth client credentials are hardcoded in source: at runtime the public
// desktop client is loaded from env (AGY_OAUTH_CLIENT_ID / AGY_OAUTH_CLIENT_SECRET) or discovered
// from the user's locally installed agy.exe and cached in %LOCALAPPDATA%\agy-accounts\.
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const vscode = require('vscode');

const STORE_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy-accounts');
const CLIENT_CACHE_FILE = path.join(STORE_DIR, 'oauth-client.json');
const PORTS = [9120, 9121, 9122, 9123, 9124];
const SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
];

let _memClient = null;
let _discoverPromise = null;

function agyExePath() {
  const candidates = [
    path.join('C:/Users', os.userInfo().username, '.gemini', 'bin', 'agy.exe'),
    path.join(os.homedir(), '.gemini', 'bin', 'agy.exe'),
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'),
  ];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return path.join(os.homedir(), '.gemini', 'bin', 'agy.exe');
}

function loadCachedClient() {
  if (process.env.AGY_OAUTH_CLIENT_ID && process.env.AGY_OAUTH_CLIENT_SECRET) {
    return { clientId: process.env.AGY_OAUTH_CLIENT_ID.trim(), clientSecret: process.env.AGY_OAUTH_CLIENT_SECRET.trim() };
  }
  if (_memClient) return _memClient;
  try {
    const j = JSON.parse(fs.readFileSync(CLIENT_CACHE_FILE, 'utf8'));
    if (j && j.clientId && j.clientSecret) {
      const exe = agyExePath();
      const mtime = fs.existsSync(exe) ? fs.statSync(exe).mtimeMs : 0;
      if (!mtime || !j.agyMtime || j.agyMtime === mtime) {
        _memClient = { clientId: j.clientId, clientSecret: j.clientSecret };
        return _memClient;
      }
    }
  } catch { /* no cache yet */ }
  return null;
}

function saveCachedClient(clientId, clientSecret) {
  _memClient = { clientId, clientSecret };
  const tmp = `${CLIENT_CACHE_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    const exe = agyExePath();
    const agyMtime = fs.existsSync(exe) ? fs.statSync(exe).mtimeMs : 0;
    fs.mkdirSync(STORE_DIR, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ clientId, clientSecret, agyMtime }, null, 2), 'utf8');
    try {
      fs.renameSync(tmp, CLIENT_CACHE_FILE);
    } catch (e) {
      if (e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES')) {
        fs.copyFileSync(tmp, CLIENT_CACHE_FILE);
      } else {
        throw e;
      }
    }
  } catch { /* non-fatal */ } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/** Stream-scan the local agy.exe binary for its embedded public Google desktop OAuth client candidates. */
function extractCandidatesFromAgy() {
  const exe = agyExePath();
  if (!fs.existsSync(exe)) throw new Error(`agy.exe not found at ${exe}`);
  const idRe = /[0-9]{10,15}-[a-z0-9]{20,40}\.apps\.googleusercontent\.com/g;
  const secRe = /GOCSPX-[A-Za-z0-9_-]{28}/g;
  const ids = new Set();
  const secs = new Set();
  const CHUNK = 8 * 1024 * 1024;
  const OVERLAP = 256;
  const buf = Buffer.allocUnsafe(CHUNK + OVERLAP);
  const fd = fs.openSync(exe, 'r');
  try {
    let pos = 0;
    let carry = 0;
    while (true) {
      const n = fs.readSync(fd, buf, carry, CHUNK, pos);
      if (n <= 0) break;
      pos += n;
      const total = carry + n;
      const str = buf.subarray(0, total).toString('latin1');
      let m;
      while ((m = idRe.exec(str))) ids.add(m[0]);
      while ((m = secRe.exec(str))) secs.add(m[0]);
      idRe.lastIndex = 0;
      secRe.lastIndex = 0;
      carry = Math.min(OVERLAP, total);
      buf.copy(buf, 0, total - carry, total);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { ids: [...ids], secs: [...secs] };
}

async function postRefresh(clientId, clientSecret, refreshToken, timeoutMs = 15000) {
  const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let r;
  try {
    r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: ac.signal,
    });
  } catch (e) {
    throw new Error(e && e.name === 'AbortError' ? 'token refresh timed out' : `token refresh failed: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { /* ignore */ }
  return { ok: r.ok, status: r.status, json, text };
}

async function discoverClient(refreshToken, timeoutMs = 15000) {
  if (_discoverPromise) return _discoverPromise;
  _discoverPromise = (async () => {
    const { ids, secs } = extractCandidatesFromAgy();
    if (!ids.length || !secs.length) throw new Error('Could not find OAuth client metadata in local agy.exe');
    const pairs = [];
    for (const clientId of ids) for (const clientSecret of secs) pairs.push({ clientId, clientSecret });
    let matched = null;
    let bestError = null;
    await Promise.all(pairs.map(async ({ clientId, clientSecret }) => {
      try {
        const res = await postRefresh(clientId, clientSecret, refreshToken, timeoutMs);
        if (res.ok && res.json && res.json.access_token && !matched) {
          matched = { clientId, clientSecret, token: res.json };
        } else if (!res.ok) {
          const code = res.json && res.json.error ? String(res.json.error) : '';
          const isClientErr = /invalid_client|unauthorized_client/i.test(code);
          const priority = !isClientErr && res.status === 400 ? 3 : !isClientErr ? 2 : 1;
          if (!bestError || priority > bestError.priority) {
            bestError = { priority, label: code ? `${res.status}: ${code}` : String(res.status) };
          }
        }
      } catch { /* ignore individual mismatch */ }
    }));
    if (!matched) throw new Error(`token refresh failed (${(bestError && bestError.label) || 'no matching OAuth client'})`);
    saveCachedClient(matched.clientId, matched.clientSecret);
    return { ...matched, forRefreshToken: refreshToken };
  })();
  try { return await _discoverPromise; } finally { _discoverPromise = null; }
}

function listen(server) {
  return new Promise((resolve, reject) => {
    let i = 0;
    const tryNext = () => {
      if (i >= PORTS.length) return reject(new Error('Ports 9120-9124 are all busy (another sign-in running?).'));
      const port = PORTS[i++];
      server.once('error', (e) => { if (e.code === 'EADDRINUSE') tryNext(); else reject(e); });
      server.listen(port, '127.0.0.1', () => resolve(port));
    };
    tryNext();
  });
}

const PAGE = (msg) => `<!doctype html><meta charset="utf-8"><title>Antigravity Accounts</title>
<body style="font-family:Segoe UI,sans-serif;background:#181818;color:#ddd;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="text-align:center"><h2 style="font-weight:500">${msg}</h2><p style="color:#888">You can close this tab and return to VS Code.</p></div></body>`;

function emailOfIdToken(idToken) {
  try { return String(JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')).email || '').trim().toLowerCase() || undefined; } catch { return undefined; }
}

/** Opens the browser, waits for the user to pick an account, returns tokens + email. */
async function signIn(cancelToken, timeoutMs = 180000) {
  let client = loadCachedClient();
  let discoveredUnverified = false;
  if (!client) {
    try {
      const { ids, secs } = extractCandidatesFromAgy();
      if (ids.length === 1 && secs.length === 1) {
        client = { clientId: ids[0], clientSecret: secs[0] };
        discoveredUnverified = true;
      }
    } catch { /* fall through to friendly error */ }
  }
  if (!client) throw new Error('OAuth client not cached yet. Use the default "terminal" loginMethod first (or refresh an existing account once).');
  const state = crypto.randomBytes(16).toString('hex');
  const server = http.createServer();
  const port = await listen(server);
  const redirect = `http://localhost:${port}/oauth-callback`;
  try {
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(reject, new Error('Timed out waiting for Google sign-in in the browser.')), timeoutMs);
      let sub;
      const done = (fn, v) => { clearTimeout(timer); sub && sub.dispose(); fn(v); };
      sub = cancelToken && cancelToken.onCancellationRequested(() => done(reject, new Error('Sign-in cancelled.')));
      server.on('request', (req, res) => {
        const u = new URL(req.url, redirect);
        if (u.pathname !== '/oauth-callback') { res.writeHead(404).end(); return; }
        const err = u.searchParams.get('error');
        if (err) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE('Sign-in was not completed')); return done(reject, new Error(`Google: ${err}`)); }
        if (u.searchParams.get('state') !== state) { res.writeHead(400).end('state mismatch'); return; }
        const c = u.searchParams.get('code');
        if (!c) { res.writeHead(400).end('no code'); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE('Signed in'));
        done(resolve, c);
      });
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.searchParams.set('client_id', client.clientId);
      url.searchParams.set('redirect_uri', redirect);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', SCOPES.join(' '));
      url.searchParams.set('access_type', 'offline');
      url.searchParams.set('prompt', 'select_account consent');
      url.searchParams.set('include_granted_scopes', 'true');
      url.searchParams.set('state', state);
      vscode.env.openExternal(vscode.Uri.parse(url.toString()));
    });

    const body = new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, code, redirect_uri: redirect, grant_type: 'authorization_code' });
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
    if (!r.ok) throw new Error(`Google token exchange failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
    const t = await r.json();
    if (!t.access_token) throw new Error('Google returned no access token.');
    if (!t.refresh_token) throw new Error('Google returned no refresh token. Remove this app from your Google account permissions and try again.');

    let email = t.id_token && emailOfIdToken(t.id_token);
    if (!email) {
      const ur = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers: { Authorization: `Bearer ${t.access_token}` } });
      email = ur.ok ? String((await ur.json()).email || '').trim().toLowerCase() : undefined;
    }
    if (!email) throw new Error('Could not determine the signed-in email.');
    if (discoveredUnverified) saveCachedClient(client.clientId, client.clientSecret);
    return { email, accessToken: t.access_token, refreshToken: t.refresh_token, idToken: t.id_token || '', expiresIn: typeof t.expires_in === 'number' ? t.expires_in : 3600 };
  } finally {
    try { server.close(); } catch { /* ignore */ }
  }
}

/** Exchange a refresh token for a fresh access token. */
async function refresh(refreshToken, timeoutMs = 15000) {
  let client = loadCachedClient();
  let t;
  if (client) {
    const res = await postRefresh(client.clientId, client.clientSecret, refreshToken, timeoutMs);
    if (res.ok && res.json && res.json.access_token) {
      t = res.json;
    } else if (res.json && /invalid_client|unauthorized_client/i.test(String(res.json.error || ''))) {
      _memClient = null;
      client = null; // agy OAuth client rotated -> re-discover below
    } else {
      throw new Error(`token refresh failed (${res.status})`);
    }
  }
  if (!t) {
    const d = await discoverClient(refreshToken, timeoutMs);
    if (d.forRefreshToken === refreshToken && d.token) {
      t = d.token;
    } else {
      const res = await postRefresh(d.clientId, d.clientSecret, refreshToken, timeoutMs);
      if (!res.ok || !res.json || !res.json.access_token) throw new Error(`token refresh failed (${res.status})`);
      t = res.json;
    }
  }
  if (!t || !t.access_token) throw new Error('refresh returned no access token');
  return { accessToken: t.access_token, refreshToken: t.refresh_token || refreshToken, idToken: t.id_token, expiresIn: typeof t.expires_in === 'number' ? t.expires_in : 3600 };
}

/** Blob in the exact shape agy keeps in Credential Manager (gemini:antigravity). */
function toBlobBase64(t) {
  const expiry = new Date(Date.now() + t.expiresIn * 1000).toISOString();
  const payload = {
    token: { access_token: t.accessToken, refresh_token: t.refreshToken, token_type: 'Bearer', expiry },
    auth_method: 'consumer',
    id_token: t.idToken || '',
  };
  if (t.email) payload.id_token_email = String(t.email).trim().toLowerCase();
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

module.exports = { signIn, refresh, toBlobBase64, emailOfIdToken, agyExePath };
