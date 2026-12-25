'use strict';
const vscode = require('vscode');
const cp = require('child_process');
const path = require('path');
const readline = require('readline');
const quota = require('./quota');
const oauth = require('./oauth');
const cloud = require('./cloud');

const QUOTA_KEY = 'agyAccounts.quota.v1';
function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}
function until(iso) {
  if (!iso) return '';
  const m = Math.round((new Date(iso).getTime() - Date.now()) / 60000);
  if (m <= 0) return 'resets now';
  return m < 60 ? `resets in ${m}m` : m < 1440 ? `resets in ${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}` : `resets in ${Math.floor(m / 1440)}d ${Math.round((m % 1440) / 60)}h`;
}

const INDEX_KEY = 'agyAccounts.index.v1';
const SECRET_PREFIX = 'agyAccounts.blob.';

let out;
const log = (m) => out.appendLine(`[${new Date().toISOString()}] ${m}`);

// ---------- persistent PowerShell bridge (Credential Manager) ----------
class Bridge {
  constructor(script) {
    this.script = script;
    this.proc = null;
    this.pending = new Map();
    this.nextId = 1;
    this.ready = null;
  }
  start() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const t0 = Date.now();
      let settled = false;
      const settleReject = (err) => {
        if (!settled) { settled = true; reject(err); }
      };
      const p = cp.spawn('powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.script],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      this.proc = p;
      const startupTimer = setTimeout(() => {
        const err = new Error('PowerShell bridge startup timed out');
        log(err.message);
        try { p.kill(); } catch { /* ignore */ }
        if (this.proc === p) { this.proc = null; this.ready = null; }
        this.fail(err);
        settleReject(err);
      }, 15000);
      p.stderr.on('data', (d) => log('bridge stderr: ' + String(d).trim()));
      p.on('error', (e) => {
        clearTimeout(startupTimer);
        if (this.proc === p) { this.proc = null; this.ready = null; }
        this.fail(e);
        settleReject(e);
      });
      p.on('exit', (code) => {
        clearTimeout(startupTimer);
        const err = new Error(`PowerShell bridge exited (${code})`);
        log(`bridge exited (${code})`);
        if (this.proc === p) { this.proc = null; this.ready = null; }
        this.fail(err);
        settleReject(err);
      });
      const rl = readline.createInterface({ input: p.stdout });
      rl.on('line', (line) => {
        let msg; try { msg = JSON.parse(line); } catch { return; }
        if (msg.ready) {
          clearTimeout(startupTimer);
          log(`bridge ready in ${Date.now() - t0}ms`);
          if (!settled) { settled = true; resolve(); }
          return;
        }
        const w = this.pending.get(msg.id);
        if (!w) return;
        this.pending.delete(msg.id);
        clearTimeout(w.timer);
        msg.ok ? w.resolve(msg) : w.reject(new Error(msg.error || 'bridge error'));
      });
    });
    return this.ready;
  }
  fail(err) {
    for (const w of this.pending.values()) { clearTimeout(w.timer); w.reject(err); }
    this.pending.clear();
  }
  async call(req, timeoutMs = 20000) {
    await this.start();
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error('PowerShell bridge not running');
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`bridge timeout (${req.op})`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify({ ...req, id }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }
  dispose() { try { this.proc && this.proc.kill(); } catch { /* ignore */ } }
}

// ---------- credential helpers ----------
function jwtEmail(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    return payload.email ? String(payload.email).trim().toLowerCase() : undefined;
  } catch { return undefined; }
}
function emailFromBlob(blobBase64) {
  try {
    const j = JSON.parse(Buffer.from(blobBase64, 'base64').toString('utf8'));
    // agy 2026-11 format: { token:{...}, auth_method, id_token_email, writer_id }; older: top-level id_token / email
    if (j.id_token_email) return String(j.id_token_email).trim().toLowerCase();
    const idt = j.id_token || (j.token && j.token.id_token);
    if (idt) { const e = jwtEmail(idt); if (e) return e; }
    if (j.email) return String(j.email).trim().toLowerCase();
  } catch { /* ignore */ }
  return undefined;
}

// ---------- extension ----------
// Shared account store: <LOCALAPPDATA>\agy-accounts\  (DPAPI-encrypted .cred files + plain index.json).
// The bundled agy-use.ps1 reads the very same files. Tokens never go to the status file.
const STORE_DIR = path.join(process.env.LOCALAPPDATA || path.join(require('os').homedir(), 'AppData', 'Local'), 'agy-accounts');
const INDEX_FILE = path.join(STORE_DIR, 'index.json');
const fsx = require('fs');

// Per-account agy environments: homes\<email>\ is used as USERPROFILE together with SSH_CONNECTION,
// which makes agy keep its token in homes\<email>\.gemini\antigravity-cli\antigravity-oauth-token.
const HOMES_DIR = path.join(STORE_DIR, 'homes');
const homeTokenFile = (email) => path.join(HOMES_DIR, email, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
/** agy rejects a credential without auth_method ("unknown auth method"). */
function normalizeJson(json) {
  const j = JSON.parse(json);
  if (!j.auth_method) j.auth_method = 'consumer';
  return JSON.stringify(j);
}
const expiryOf = (json) => { try { return Date.parse(JSON.parse(json).token.expiry) || 0; } catch { return 0; } };
/** The newest token we have for an account: saved record, its home, or an extra live JSON candidate. */
function freshestJson(email, rec, extraJson) {
  let best = null;
  let bestExp = -1;
  const consider = (raw) => {
    if (!raw) return;
    const exp = expiryOf(raw);
    if (best === null || exp > bestExp) { best = raw; bestExp = exp; }
  };
  if (rec && rec.blobBase64) consider(Buffer.from(rec.blobBase64, 'base64').toString('utf8'));
  try { consider(fsx.readFileSync(homeTokenFile(email), 'utf8').trim()); } catch { /* no home yet */ }
  if (extraJson) consider(extraJson);
  if (best === null) throw new Error(`no token available for ${email}`);
  return normalizeJson(best);
}
function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  if (!fsx.existsSync(dir)) fsx.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fsx.writeFileSync(tmp, content, 'utf8');
  try {
    try {
      fsx.renameSync(tmp, filePath);
    } catch (e) {
      if (e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES')) {
        fsx.copyFileSync(tmp, filePath);
      } else {
        throw e;
      }
    }
  } finally {
    try { if (fsx.existsSync(tmp)) fsx.unlinkSync(tmp); } catch { /* ignore */ }
  }
}
function syncHomeToken(email, rec, { force = false } = {}) {
  const f = homeTokenFile(email);
  const norm = normalizeJson(Buffer.from(rec.blobBase64, 'base64').toString('utf8'));
  if (!fsx.existsSync(f)) {
    fsx.mkdirSync(path.dirname(f), { recursive: true });
    atomicWriteFile(f, norm);
    return true;
  }
  if (force) {
    atomicWriteFile(f, norm);
    return true;
  }
  try {
    const existing = fsx.readFileSync(f, 'utf8').trim();
    if (expiryOf(norm) > expiryOf(existing)) {
      atomicWriteFile(f, norm);
      return true;
    }
  } catch {
    atomicWriteFile(f, norm);
    return true;
  }
  return false;
}

function syncHomeConfig(email) {
  try {
    const os = require('os');
    const candidates = [
      path.join('C:/Users', os.userInfo().username, '.gemini'),
      path.join(os.homedir(), '.gemini'),
    ];
    const srcDir = candidates.find((d) => fsx.existsSync(d));
    if (!srcDir) return;
    const dstDir = path.join(HOMES_DIR, email, '.gemini');
    fsx.mkdirSync(dstDir, { recursive: true });
    for (const f of ['settings.json', 'trustedFolders.json']) {
      const src = path.join(srcDir, f);
      const dst = path.join(dstDir, f);
      if (fsx.existsSync(src) && !fsx.existsSync(dst)) {
        fsx.copyFileSync(src, dst);
      }
    }
  } catch { /* non-fatal */ }
}

const HEALTH_KEY = 'agyAccounts.health.v1';
/** What the account's latest agy run said about eligibility (newest log in its home). */
function readHealthFromLog(email, sinceMs = 0) {
  try {
    const dir = path.join(HOMES_DIR, email, '.gemini', 'antigravity-cli', 'log');
    const files = fsx.readdirSync(dir).filter((f) => f.startsWith('cli-')).map((f) => path.join(dir, f))
      .filter((f) => fsx.statSync(f).mtimeMs >= sinceMs - 2000)
      .sort((a, b) => fsx.statSync(b).mtimeMs - fsx.statSync(a).mtimeMs);
    if (!files.length) return { reason: 'No run log' };
    const lg = fsx.readFileSync(files[0], 'utf8');
    const elig = /Eligibility check failed: ([^\n"]*)/.exec(lg);
    if (elig) {
      const m = /"validation_url":\s*"([^"]+)"/.exec(lg) || /(https:\/\/accounts\.google\.com\/(?:v3\/)?signin\/continue\S+)/.exec(lg);
      const url = m ? m[1].replace(/\\u0026/g, '&') : undefined;
      if (/location/i.test(elig[1])) return { reason: 'Region unavailable' };
      if (/verify/i.test(elig[1])) return { reason: 'Verification needed', verifyUrl: url };
      return { reason: elig[1].slice(0, 30) };
    }
    if (/Individual quota reached|RESOURCE_EXHAUSTED/i.test(lg)) return { reason: 'Quota exhausted' };
    if (/invalid model selection/i.test(lg)) return { reason: 'Model unavailable' };
    const runErr = /Print mode: run ended with error[^:]*:\s*([^\n]+)/.exec(lg);
    if (runErr) return { reason: runErr[1].trim().slice(0, 32) };
    return /applyAuthResult: email=/.test(lg) ? {} : { reason: 'Not signed in' };
  } catch { return { reason: 'No run log' }; }
}

class Store {
  constructor(ctx) {
    this.ctx = ctx;
    this.bridge = null; // set by App
    this._writeLocks = new Map();
    fsx.mkdirSync(STORE_DIR, { recursive: true });
    this.idx = this.loadIndex();
    this.dismissed = this.loadDismissed();
  }
  async withEmailLock(email, fn) {
    const prev = this._writeLocks.get(email) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    this._writeLocks.set(email, run);
    try { return await run; } finally {
      if (this._writeLocks.get(email) === run) this._writeLocks.delete(email);
    }
  }
  loadIndex() {
    try { const j = JSON.parse(fsx.readFileSync(INDEX_FILE, 'utf8')); if (Array.isArray(j.accounts)) return j.accounts; } catch { /* first run */ }
    // first run: adopt the account list of the previous (SecretStorage based) versions
    return this.ctx.globalState.get(INDEX_KEY, []);
  }
  loadDismissed() {
    try { const j = JSON.parse(fsx.readFileSync(INDEX_FILE, 'utf8')); if (Array.isArray(j.dismissed)) return j.dismissed; } catch { /* none */ }
    return [];
  }
  isDismissed(email) { return this.dismissed.includes(email); }
  writeIndex() {
    atomicWriteFile(INDEX_FILE, JSON.stringify({ version: 1, accounts: this.idx, dismissed: this.dismissed }, null, 2));
    try { this._mtime = fsx.statSync(INDEX_FILE).mtimeMs; } catch { /* ignore */ }
  }
  file(email) { return path.join(STORE_DIR, encodeURIComponent(email) + '.cred'); }
  /** Pick up changes made by other tools (agy-use.ps1 -Add) before reading or writing the list. */
  syncFromDisk() {
    try {
      const m = fsx.statSync(INDEX_FILE).mtimeMs;
      if (m !== this._mtime) { this._mtime = m; this.idx = this.loadIndex(); this.dismissed = this.loadDismissed(); }
    } catch { /* no file yet */ }
  }
  list() { this.syncFromDisk(); return this.idx; }
  async setList(l) { this.idx = l; this.writeIndex(); }
  async writeRecord(email, rec) {
    return this.withEmailLock(email, async () => {
      const r = await this.bridge.call({ op: 'protect', text: JSON.stringify(rec) });
      atomicWriteFile(this.file(email), r.data);
    });
  }
  async getRecord(email) {
    const f = this.file(email);
    if (fsx.existsSync(f)) {
      const r = await this.bridge.call({ op: 'unprotect', data: fsx.readFileSync(f, 'utf8').trim() });
      return JSON.parse(r.text);
    }
    // legacy: SecretStorage -> migrate on first use
    const raw = await this.ctx.secrets.get(SECRET_PREFIX + email);
    if (!raw) return null;
    const rec = JSON.parse(raw);
    await this.writeRecord(email, rec);
    log(`migrated ${email} to the shared DPAPI store`);
    return rec;
  }
  async save(email, rec) {
    this.syncFromDisk();
    await this.writeRecord(email, rec);
    try { if (syncHomeToken(email, rec, { force: true })) log(`synced agy environment for ${email}`); } catch (e) { log(`syncHomeToken ${email} failed: ${e.message}`); }
    const wasDismissed = this.isDismissed(email);
    if (wasDismissed) this.dismissed = this.dismissed.filter((e) => e !== email);
    if (!this.idx.find((a) => a.email === email)) { this.idx.push({ email, label: email, savedAt: Date.now() }); this.writeIndex(); }
    else if (wasDismissed) this.writeIndex();
  }
  /** Refresh the stored credential of an account that is already listed; never re-adds a removed one. */
  async update(email, rec) {
    if (!this.idx.find((a) => a.email === email)) return false;
    await this.writeRecord(email, rec);
    return true;
  }
  /** Refresh only credential fields of a saved account, preserving cached metadata (tier, tierAt, project). */
  async updateCredential(email, cred) {
    this.syncFromDisk();
    if (!this.idx.find((a) => a.email === email)) return false;
    return this.withEmailLock(email, async () => {
      const existing = await this.getRecord(email).catch(() => null);
      const merged = { ...(existing || {}), ...cred };
      const r = await this.bridge.call({ op: 'protect', text: JSON.stringify(merged) });
      atomicWriteFile(this.file(email), r.data);
      try { syncHomeToken(email, merged, { force: false }); } catch (e) { log(`syncHomeToken ${email} failed: ${e.message}`); }
      return true;
    });
  }
  async remove(email) {
    this.syncFromDisk();
    try { fsx.rmSync(this.file(email), { force: true }); } catch { /* ignore */ }
    await this.ctx.secrets.delete(SECRET_PREFIX + email);
    if (!this.isDismissed(email)) this.dismissed.push(email);
    await this.setList(this.idx.filter((a) => a.email !== email));
  }
  /** Whether external scripts may hand tasks to this account (the account stays listed either way). */
  async setDispatch(email, on) {
    this.syncFromDisk();
    await this.setList(this.idx.map((a) => (a.email === email ? { ...a, dispatch: !!on } : a)));
  }
  async rename(email, label) {
    this.syncFromDisk();
    await this.setList(this.idx.map((a) => (a.email === email ? { ...a, label } : a)));
  }
  /** Move every account that still lives only in SecretStorage into the shared store. */
  async migrateAll() {
    for (const a of this.idx.slice()) {
      if (!fsx.existsSync(this.file(a.email))) {
        try { await this.getRecord(a.email); } catch (e) { log(`migrate ${a.email} failed: ${e.message}`); }
      }
      try { const rec = await this.getRecord(a.email); if (rec && syncHomeToken(a.email, rec, { force: false })) log(`synced agy environment for ${a.email}`); } catch (e) { log(`syncHomeToken ${a.email} failed: ${e.message}`); }
    }
    this.writeIndex();
  }
}

class Panel {
  constructor(app) { this.app = app; this.view = null; }
  resolveWebviewView(view) {
    this.view = view;
    const wv = view.webview;
    wv.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.app.ctx.extensionUri, 'media')] };
    wv.html = this.html(wv);
    wv.onDidReceiveMessage((m) => this.onMessage(m));
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.refresh();
        if (!this.app.busy && !this.app.adding) {
          const autoSave = vscode.workspace.getConfiguration('agyAccounts').get('autoSaveLive', true);
          this.app.syncLive({ autoSave }).then(() => this.app.onFocusOrVisible('panel'));
        }
      }
    });
    this.refresh();
  }
  html(wv) {
    const nonce = require('crypto').randomBytes(16).toString('base64');
    const uri = (f) => wv.asWebviewUri(vscode.Uri.joinPath(this.app.ctx.extensionUri, 'media', f));
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${wv.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link href="${uri('panel.css')}" rel="stylesheet"><title>Account Switcher for Antigravity</title></head><body>
<div class="toolbar">
  <button class="primary" data-action="addAccount" title="Sign in to a Google account in an isolated environment"><span class="ico"><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg></span>Add</button>
  <button class="save icon-only" data-action="saveCurrent" title="Save the account currently signed in to the editor" aria-label="Save current account"><span class="ico"><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 2.5h7l2 2v9h-9z"/><path d="M5.5 2.5v3.5h4.5V2.5M5.5 13.5V9.5h5v4"/></svg></span></button>
  <div class="toolbar-right">
    <button class="wake-all" data-action="wakeAll" title="Wake all accounts: send a tiny 1-word message to every account so quota timers start running, then refresh"><span class="ico"><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 2L4.2 8.8H8L7 14l4.8-6.8H8z"/></svg></span>Wake</button>
    <button class="check-all" data-action="checkAll" title="Check every account: refresh quota, plan tier, and account status (uses no model quota)"><span class="ico"><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.3-3.35"/><path d="M13 2.5v2.7h-2.7"/></svg></span>Check</button>
  </div>
</div>
<div id="hint" class="hint" role="status" aria-live="polite" hidden></div>
<div id="summary" class="summary"></div>
<div id="accounts"></div>
<div id="empty" class="empty" hidden>No accounts yet. Click “＋ Add account” to add one.</div>
<footer id="foot"></footer>
<script nonce="${nonce}" src="${uri('panel.js')}"></script></body></html>`;
  }
  state() {
    const a = this.app;
    const list = a.store.list();
    const liveSaved = list.some((x) => x.email === a.liveEmail);
    const cfg = vscode.workspace.getConfiguration('agyAccounts');
    const { liveMinutes, allMinutes } = a.getRefreshConfig();
    return {
      liveEmail: a.liveEmail || null,
      unsaved: a.liveEmail && !liveSaved && !a.store.isDismissed(a.liveEmail) ? a.liveEmail : null,
      switching: a.switchingTo || null,
      quotaBusy: !!a.quotaBusy,
      othersBusy: !!a.othersBusy,
      checkingAll: !!(a.checkingAll || a._checkAllPromise),
      checkProgress: a.checkProgress || null,
      wakingAll: !!(a.wakingAll || a._wakeAllPromise),
      wakeProgress: a.wakeProgress || null,
      adding: !!a.adding,
      showDispatch: !!cfg.get('showDispatch', false),
      liveRefreshMinutes: liveMinutes,
      refreshMinutes: allMinutes,
      accounts: list.map((x) => ({ email: x.email, label: x.label, active: x.email === a.liveEmail, dispatch: x.dispatch !== false, quota: a.quotas[x.email] || null, health: a.health[x.email] || null })),
    };
  }
  refresh() {
    this.app.scheduleStatus();
    if (this.view) this.view.webview.postMessage({ type: 'state', state: this.state() });
  }
  async onMessage(m) {
    const run = (cmd, arg) => vscode.commands.executeCommand(cmd, arg);
    try {
      if (m.type === 'ready') return this.refresh();
      if (m.type === 'saveCurrent') return await run('agyAccounts.saveCurrent');
      if (m.type === 'cancelAdd') return await run('agyAccounts.cancelAdd');
      if (m.type === 'addAccount') return await run('agyAccounts.addAccount');
      if (m.type === 'refreshAll') return await run('agyAccounts.refresh');
      if (m.type === 'checkAll') return await this.app.checkAll();
      if (m.type === 'wakeAll') return await this.app.wakeAll();
      if (m.type === 'check') return await this.app.checkOne(m.email);
      if (m.type === 'refreshOne') return await this.app.refreshOne(m.email);
      if (m.type === 'switch') return await run('agyAccounts.use', { accountEmail: m.email });
      if (m.type === 'test') return await this.app.testAccount(m.email);
      if (m.type === 'testAll') return await this.app.testAll();
      if (m.type === 'verify') {
        const h = this.app.health[m.email];
        if (!h || !h.verifyUrl) return;
        // Google leaves authuser empty, which opens the browser's FIRST signed-in account. Pin it to this account.
        const u = new URL(h.verifyUrl);
        u.searchParams.set('authuser', m.email);
        log('verify: opening Google verification for ' + m.email);
        vscode.env.openExternal(vscode.Uri.parse(u.toString()));
        return;
      }
      if (m.type === 'toggleDispatch') { const x = this.app.store.list().find((a) => a.email === m.email); if (x) { await this.app.store.setDispatch(m.email, x.dispatch === false); this.app.scheduleStatus({ force: true }); this.refresh(); } return; }
      if (m.type === 'rename') return await run('agyAccounts.rename', { accountEmail: m.email });
      if (m.type === 'remove') return await run('agyAccounts.remove', { accountEmail: m.email });
    } catch (e) {
      log(`onMessage(${m && m.type}) failed: ${e && e.message}`);
      this.refresh();
    }
  }
}

class App {
  constructor(ctx) {
    this.ctx = ctx;
    this.store = new Store(ctx);
    this.bridge = new Bridge(path.join(ctx.extensionPath, 'bridge.ps1'));
    this.store.bridge = this.bridge;
    this.liveEmail = undefined;
    this.busy = false;
    this.quotas = ctx.globalState.get(QUOTA_KEY, {});
    for (const q of Object.values(this.quotas)) if (q) q.tier = quota.cleanTier(q.tier);   // drop prose saved by older versions
    this.health = ctx.globalState.get(HEALTH_KEY, {});
    for (const k of Object.keys(this.health)) { delete this.health[k].testing; delete this.health[k].waking; }
    this.quotaBusy = false;
    this.othersBusy = false;
    this.checkingAll = false;
    this._checkAllPromise = null;
    this.wakingAll = false;
    this._wakeAllPromise = null;
    this.wakeProgress = null;
    this._cloudInFlight = new Map();
    this._lastActiveAttemptAt = 0;
    this.checkProgress = null;
    this.lastOthersRefreshAt = 0;
    this._liveTimer = null;
    this._allTimer = null;
    this._resetTimer = null;
    this._resetAttempted = new Set();
    this._deletedEmails = new Set();
    this.tree = new Panel(this);
    this.switchingTo = null;
    this.adding = false;
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
    this.status.command = 'agyAccounts.switch';
  }

  getRefreshConfig() {
    const cfg = vscode.workspace.getConfiguration('agyAccounts');
    const pick = (key, def) => {
      const i = cfg.inspect(key) || {};
      const v = i.workspaceFolderValue ?? i.workspaceValue ?? i.globalValue;
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : def;
    };
    return { liveMinutes: pick('liveRefreshMinutes', 5), allMinutes: pick('refreshMinutes', 15) };
  }

  clearRefreshTimers() {
    if (this._liveTimer) { clearInterval(this._liveTimer); this._liveTimer = null; }
    if (this._allTimer) { clearInterval(this._allTimer); this._allTimer = null; }
    if (this._resetTimer) { clearTimeout(this._resetTimer); this._resetTimer = null; }
    if (this._statusTimer) { clearTimeout(this._statusTimer); this._statusTimer = null; }
  }

  /** Merge newer readings written by other VS Code windows into this window's in-memory cache. */
  mergeGlobalState() {
    const listed = new Set(this.store.list().map((a) => a.email));
    for (const e of [...this._deletedEmails]) {
      if (listed.has(e)) this._deletedEmails.delete(e);
    }
    const diskQuotas = this.ctx.globalState.get(QUOTA_KEY, {}) || {};
    for (const [email, dq] of Object.entries(diskQuotas)) {
      if (!dq || this._deletedEmails.has(email)) continue;
      const lq = this.quotas[email];
      const dAt = dq.fetchedAt || 0;
      const lAt = (lq && lq.fetchedAt) || 0;
      if (!lq || dAt > lAt || (dAt === lAt && lq.stale && !dq.stale)) {
        this.quotas[email] = { ...dq, tier: quota.cleanTier(dq.tier) };
      }
    }
    const diskHealth = this.ctx.globalState.get(HEALTH_KEY, {}) || {};
    for (const [email, dh] of Object.entries(diskHealth)) {
      if (!dh || this._deletedEmails.has(email)) continue;
      const clean = { ...dh };
      delete clean.testing;
      delete clean.waking;
      const lh = this.health[email];
      if (!lh || (clean.at || 0) > (lh.at || 0)) {
        const merged = { ...clean };
        if (lh && lh.testing) merged.testing = true;
        if (lh && lh.waking) merged.waking = true;
        this.health[email] = merged;
      }
    }
  }

  async persistQuotas() {
    this.mergeGlobalState();
    for (const e of this._deletedEmails) delete this.quotas[e];
    await this.ctx.globalState.update(QUOTA_KEY, this.quotas);
  }

  async persistHealth() {
    this.mergeGlobalState();
    const outObj = {};
    for (const [email, h] of Object.entries(this.health)) {
      if (!h || this._deletedEmails.has(email)) continue;
      const copy = { ...h };
      delete copy.testing;
      delete copy.waking;
      outObj[email] = copy;
    }
    await this.ctx.globalState.update(HEALTH_KEY, outObj);
  }

  async removeAccount(email) {
    if (!email) return;
    await this.store.remove(email);
    this._deletedEmails.add(email);
    delete this.quotas[email];
    delete this.health[email];
    for (const key of [...this._resetAttempted]) {
      if (key.startsWith(`${email}|`)) this._resetAttempted.delete(key);
    }
    await this.persistQuotas();
    await this.persistHealth();
    this.renderStatus();
    this.tree.refresh();
    this.scheduleResetRefresh();
    this.scheduleStatus({ force: true });
  }

  /** Set up focus-aware background refresh timers (safe to call again on settings change). */
  setupAutoRefresh() {
    if (this._liveTimer) { clearInterval(this._liveTimer); this._liveTimer = null; }
    if (this._allTimer) { clearInterval(this._allTimer); this._allTimer = null; }
    const { liveMinutes, allMinutes } = this.getRefreshConfig();
    log(`auto refresh: active=${liveMinutes}m all=${allMinutes}m (focused window only)`);
    if (liveMinutes > 0) {
      this._liveTimer = setInterval(() => {
        if (!vscode.window.state.focused || this.busy || this.adding || this.checkingAll || this._checkAllPromise || this.wakingAll || this._wakeAllPromise) return;
        this.syncLive().then(() => this.refreshActiveIfStale(30000));
      }, Math.max(1, liveMinutes) * 60000);
    }
    if (allMinutes > 0) {
      this._allTimer = setInterval(() => {
        if (!vscode.window.state.focused || this.busy || this.adding || this.checkingAll || this._checkAllPromise || this.wakingAll || this._wakeAllPromise) return;
        this.syncLive().then(() => this.refreshQuota()).then(() => this.refreshOthers({ force: true }));
      }, Math.max(1, allMinutes) * 60000);
    }
    this.scheduleResetRefresh();
  }

  /** Refresh the active account if its cached reading and last attempt are both older than minAgeMs. */
  async refreshActiveIfStale(minAgeMs = 60000) {
    if (!this.liveEmail || this.busy || this.adding || this.quotaBusy || this.checkingAll || this._checkAllPromise || this.wakingAll || this._wakeAllPromise) return;
    const q = this.quotas[this.liveEmail];
    const last = Math.max((q && q.fetchedAt) || 0, this._lastActiveAttemptAt || 0);
    if (Date.now() - last >= minAgeMs) {
      await this.refreshQuota();
    }
  }

  /** Refresh stale readings when the user returns to this window or opens the Accounts panel. */
  onFocusOrVisible(reason) {
    if (this.busy || this.adding || this.checkingAll || this._checkAllPromise || this.wakingAll || this._wakeAllPromise) return;
    this.mergeGlobalState();
    this.renderStatus();
    this.tree.refresh();
    const { liveMinutes, allMinutes } = this.getRefreshConfig();
    if (liveMinutes > 0) {
      this.refreshActiveIfStale(60000).catch((e) => log(`onFocusOrVisible(${reason}) active failed: ${e.message}`));
    }
    const panelVisible = !!(this.tree && this.tree.view && this.tree.view.visible);
    if (allMinutes > 0 && panelVisible) {
      const cooldownMs = Math.min(5, Math.max(1, allMinutes)) * 60000;
      if (Date.now() - this.lastOthersRefreshAt >= cooldownMs) {
        this.refreshOthers().catch((e) => log(`onFocusOrVisible(${reason}) others failed: ${e.message}`));
      }
    }
    this.scheduleResetRefresh();
  }

  /** Schedule a single-account refresh ~5s after the earliest quota window resetTime passes. */
  scheduleResetRefresh() {
    if (this._resetTimer) { clearTimeout(this._resetTimer); this._resetTimer = null; }
    const { liveMinutes, allMinutes } = this.getRefreshConfig();
    if (liveMinutes <= 0 && allMinutes <= 0) return;
    const now = Date.now();
    let best = null;
    for (const a of this.store.list()) {
      const q = this.quotas[a.email];
      if (!q || !Array.isArray(q.buckets)) continue;
      const fetchedAt = q.fetchedAt || 0;
      for (const b of q.buckets) {
        if (!b || b.kind !== 'window' || !b.resetTime || !quota.shortGroup(b.group)) continue;
        const ts = Date.parse(b.resetTime);
        if (!Number.isFinite(ts)) continue;
        const key = `${a.email}|${b.resetTime}`;
        // Skip already-refreshed past resets or already-attempted (email, resetTime) pairs to avoid retry loops
        if (ts <= now && (fetchedAt >= ts || this._resetAttempted.has(key))) continue;
        if (!best || ts < best.ts) best = { email: a.email, resetTime: b.resetTime, ts, key };
      }
    }
    if (!best) return;
    // Cap timeout to 6h (avoids 32-bit timer overflow on multi-day windows; re-evaluated on next tick/focus)
    const delayMs = Math.min(6 * 3600000, Math.max(5000, best.ts - now + 5000));
    this._resetTimer = setTimeout(async () => {
      this._resetTimer = null;
      if (!vscode.window.state.focused || this.busy || this.adding || this.checkingAll || this._checkAllPromise || this.wakingAll || this._wakeAllPromise) return;
      if ((best.email === this.liveEmail && this.quotaBusy) || (best.email !== this.liveEmail && this.othersBusy)) return;
      if (Date.now() < best.ts) { this.scheduleResetRefresh(); return; }
      if (this._resetAttempted.size > 200) this._resetAttempted.clear();
      this._resetAttempted.add(best.key);
      log(`reset-timer: refreshing ${best.email} after window reset (${best.resetTime})`);
      try { await this.refreshOne(best.email); } catch (e) { log(`reset-timer failed: ${e.message}`); }
      this.scheduleResetRefresh();
    }, delayMs);
  }

  /** Optional token-free snapshot for external scripts (setting agyAccounts.statusFile; empty = off). */
  scheduleStatus({ force = false } = {}) {
    clearTimeout(this._statusTimer);
    this._statusTimer = setTimeout(() => this.writeStatus({ force }), 800);
  }
  writeStatus({ force = false } = {}) {
    if (!force && !vscode.window.state.focused) return;
    // explicit setting wins ('' = off)
    const si = vscode.workspace.getConfiguration('agyAccounts').inspect('statusFile') || {};
    const file = si.workspaceFolderValue ?? si.workspaceValue ?? si.globalValue ?? '';
    if (!file) return;
    try {
      this.mergeGlobalState();
      const now = Date.now();
      const accounts = this.store.list().map((a) => {
        const q = this.quotas[a.email];
        const windows = q ? (q.buckets || []).filter((b) => b.kind === 'window').map((b) => ({ window: b.window, group: b.group, remaining: b.remaining, resetTime: b.resetTime })) : [];
        const sum = q ? quota.summarizeWindows(q, now) : null;
        const gemRem = sum ? [sum.gemini.d7, sum.gemini.h5].filter(Boolean).map((w) => w.remaining) : [];
        const fallbackRem = windows.map((w) => (w.resetTime && new Date(w.resetTime).getTime() <= now ? 1 : w.remaining)).filter((x) => typeof x === 'number');
        const rem = gemRem.length ? gemRem : fallbackRem;
        return {
          email: a.email, label: a.label, active: a.email === this.liveEmail, dispatch: a.dispatch !== false,
          home: fsx.existsSync(homeTokenFile(a.email)) ? path.join(HOMES_DIR, a.email) : null,
          tier: q && q.tier, windows,
          gemini: sum ? sum.gemini : null,
          claude: sum ? sum.claude : null,
          geminiWeeklyRemaining: sum && sum.gemini.d7 ? sum.gemini.d7.remaining : null,
          gemini5hRemaining: sum && sum.gemini.h5 ? sum.gemini.h5.remaining : null,
          health: this.health[a.email] ? { ok: !!this.health[a.email].ok, reason: this.health[a.email].reason || null, testedAt: this.health[a.email].at ? new Date(this.health[a.email].at).toISOString() : null } : null,
          minRemaining: rem.length ? Math.min(...rem) : null,
          fetchedAt: q && q.fetchedAt ? new Date(q.fetchedAt).toISOString() : null, via: q && q.via, error: q && q.summaryError,
        };
      });
      atomicWriteFile(file, JSON.stringify({ updatedAt: new Date().toISOString(), note: 'No tokens. Written by Account Switcher for Antigravity.', store: STORE_DIR, accounts }, null, 2));
    } catch (e) { log('writeStatus failed: ' + e.message); }
  }

  async readLive() {
    const r = await this.bridge.call({ op: 'read' });
    if (!r.data) return null;
    return { ...r.data, email: emailFromBlob(r.data.blobBase64) };
  }

  /**
   * Keep the live credential's access token fresh. A terminal agy that starts with an expired token
   * must refresh it within 10 s ("keyringAuth: timed out after 10s") or it reports "not logged in";
   * through a slow proxy that refresh often takes longer. Refreshing ahead of time avoids that.
   */
  async keepLiveFresh(minLeftMs = 15 * 60000, { jitter = false } = {}) {
    if (this.busy || this.switchingTo || this.adding) return;
    try {
      // Unfocused windows yield briefly so a focused window refreshes first and avoids duplicate OAuth calls.
      if (jitter && !vscode.window.state.focused) {
        await new Promise((r) => setTimeout(r, 1000 + Math.floor(Math.random() * 4000)));
        if (this.busy || this.switchingTo || this.adding) return;
      }
      const live = await this.readLive();
      if (!live || !live.email) return;
      const j = JSON.parse(Buffer.from(live.blobBase64, 'base64').toString('utf8'));
      const tok = j.token || {};
      const exp = Date.parse(tok.expiry) || 0;
      if (exp - Date.now() > minLeftMs) return;
      if (!tok.refresh_token) { log(`keepLiveFresh: ${live.email} has no refresh token`); return; }
      const t = await oauth.refresh(tok.refresh_token);
      j.token = { ...tok, access_token: t.accessToken, refresh_token: t.refreshToken, token_type: tok.token_type || 'Bearer', expiry: new Date(Date.now() + t.expiresIn * 1000).toISOString() };
      const newBlobBase64 = Buffer.from(JSON.stringify(j), 'utf8').toString('base64');
      const wr = await this.bridge.call({
        op: 'writeIfUnchanged',
        userName: live.userName || 'antigravity',
        expectedBlobBase64: live.blobBase64,
        blobBase64: newBlobBase64,
        persist: live.persist ?? 2,
      });
      if (wr && wr.skipped) { log('keepLiveFresh: credential changed meanwhile, skipped'); return; }
      await this.store.updateCredential(live.email, { userName: live.userName || 'antigravity', blobBase64: newBlobBase64, persist: live.persist ?? 2 }).catch(() => false);
      log(`keepLiveFresh: refreshed live token of ${live.email}, valid until ${j.token.expiry}`);
    } catch (e) { log('keepLiveFresh failed: ' + e.message); }
  }

  async syncLive({ autoSave = false } = {}) {
    const prevEmail = this.liveEmail;
    try {
      const live = await this.readLive();
      this.liveEmail = live && live.email;
      if (live && live.email && autoSave && !this.store.isDismissed(live.email) && !this.store.list().find((a) => a.email === live.email)) {
        await this.store.save(live.email, { userName: live.userName, blobBase64: live.blobBase64, persist: live.persist });
        log(`auto-saved live account ${live.email}`);
      }
    } catch (e) { log('syncLive failed: ' + e.message); this.liveEmail = undefined; }
    if (this.liveEmail !== prevEmail) this._lastActiveAttemptAt = 0;
    this.renderStatus();
    this.tree.refresh();
  }

  renderStatus() {
    const q = this.liveEmail && this.quotas[this.liveEmail];
    const sum = q ? quota.summarizeWindows(q) : null;
    const hl = sum && sum.headline;
    this.status.text = `$(account) ${this.liveEmail || 'Antigravity: not signed in'}${hl ? ` · ${hl.label} ${hl.usedPct}%` : ''}`;
    if (q && sum && sum.rows.length) {
      const lines = ['**Switch Antigravity account**', ''];
      for (const r of sum.rows) {
        const wLabel = r.kind === 'weekly' ? '7d' : r.kind;
        const resetTxt = r.resetTime ? (r.expired ? 'reset' : until(r.resetTime)) : '';
        lines.push(`- ${r.grp} ${wLabel}: ${r.usedPct}% used${resetTxt ? ' · ' + resetTxt : ''}`);
      }
      if (q.fetchedAt) lines.push('', `_updated ${ago(q.fetchedAt)}_`);
      this.status.tooltip = new vscode.MarkdownString(lines.join('\n'));
    } else {
      this.status.tooltip = 'Switch Antigravity account';
    }
    this.status.show();
  }

  /** Try reading quota from this window's local agy language server. Fails fast when no LS port exists. */
  async localQuota(email, { retries = 0 } = {}) {
    for (let i = 0; ; i++) {
      try {
        const t0 = Date.now();
        const ep = await quota.locate(this.bridge, process.pid);
        const q = await quota.fetchQuota(ep);
        if (q.email && q.email.toLowerCase() !== email) throw new Error(`agy reports ${q.email}, expected ${email}`);
        const prev = this.quotas[email];
        // an incomplete reading never replaces a complete one (the panel would lose rows)
        const win = (bs) => (bs || []).some((b) => b.kind === 'window');
        const keepPrev = prev && ((!win(q.buckets) && win(prev.buckets)) || (!quota.complete(q.buckets) && quota.complete(prev.buckets)));
        this.quotas[email] = keepPrev
          ? { ...prev, stale: true }   // keep the last good 5h/7d reading
          : { fetchedAt: Date.now(), buckets: q.buckets, tier: quota.cleanTier(q.tier) || quota.cleanTier(prev && prev.tier), summaryError: q.summaryError && /verify/i.test(q.summaryError) ? 'Google asks to verify this account' : q.summaryError ? 'service error' : undefined };
        await this.persistQuotas();
        log(`quota ok for ${email} via ${q.source}: ${q.buckets.length} buckets in ${Date.now() - t0}ms`);
        if (q.windowNames && q.windowNames.length) log('summary windows: ' + q.windowNames.join(' ; '));
        return true;
      } catch (e) {
        log(`local quota attempt ${i + 1} failed: ${e.message}`);
        if (/agy language-server port not found|csrf token not found/i.test(e.message)) return false;
        if (/agy reports /.test(e.message)) {
          await this.syncLive({ autoSave: true });
          if (this.liveEmail && this.liveEmail !== email) return false;
        }
        if (i >= retries) return false;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  /** Refresh the active account: Google Code Assist cloud-first, with fast local agy fallback. */
  async refreshQuota({ retries = 0, forceTier = false } = {}) {
    if (this.quotaBusy || !this.liveEmail) return false;
    this.quotaBusy = true;
    this._lastActiveAttemptAt = Date.now();
    this.tree.refresh();
    const email = this.liveEmail;
    try {
      const ok = await this.cloudQuota(email, { forceTier, updateHealth: true, persist: true });
      if (ok) return true;
      return await this.localQuota(email, { retries: Math.min(retries, 1) });
    } finally {
      this.quotaBusy = false;
      this.renderStatus();
      this.tree.refresh();
      this.scheduleResetRefresh();
    }
  }

  /** Own Google OAuth with an account chooser. Saves the account only; the live credential is untouched. */
  /**
   * agy's own sign-in (so the saved credential has exactly the structure agy expects), with the
   * Google account chooser forced. The live account is backed up first and always restored.
   */
  async addViaAgyCode() {
    const cp = require('child_process');
    const agyExe = oauth.agyExePath();
    this.addCts = new vscode.CancellationTokenSource();
    let child, before = null, cleared = false;
    const cancelled = () => this.addCts && this.addCts.token.isCancellationRequested;
    this.addCts.token.onCancellationRequested(() => { try { child && child.kill(); } catch { /* ignore */ } });
    try {
      before = await this.readLive();
      if (before && before.email) {
        if (await this.store.updateCredential(before.email, { userName: before.userName, blobBase64: before.blobBase64, persist: before.persist })) {
          const chk = await this.store.getRecord(before.email);
          if (!chk || chk.blobBase64 !== before.blobBase64) throw new Error('Could not back up the current account; nothing was changed.');
        }
      }
      if (before) { await this.bridge.call({ op: 'delete' }); cleared = true; }   // agy only asks for login when signed out
      child = cp.spawn(agyExe, ['-p', 'ok', '--print-timeout', '3m'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let out = '';
      const url = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('agy did not print a login URL.')), 30000);
        const on = (d) => { out += String(d); const m = /https:\/\/accounts\.google\.com\/\S+/.exec(out); if (m) { clearTimeout(t); resolve(m[0]); } };
        child.stdout.on('data', on); child.stderr.on('data', on);
        child.on('exit', () => reject(new Error('agy exited before login: ' + out.slice(-200))));
      });
      const u = new URL(url); u.searchParams.set('prompt', 'select_account consent');
      log('login(agycode): opened chooser; waiting for code (agy allows about 60s)');
      await vscode.env.openExternal(vscode.Uri.parse(u.toString()));
      // agy gives up after a hard 60s, so do not wait for manual pasting: take the code straight from the clipboard.
      const baseline = ((await vscode.env.clipboard.readText().catch(() => '')) || '').trim();
      const boxCts = new vscode.CancellationTokenSource();
      const cancelBox = this.addCts.token.onCancellationRequested(() => boxCts.cancel());
      let code;
      try {
        code = await new Promise((resolve) => {
          const iv = setInterval(async () => {
            try {
              const t = ((await vscode.env.clipboard.readText()) || '').trim();
              if (t !== baseline && /^4\/[A-Za-z0-9._~-]{20,}$/.test(t)) { clearInterval(iv); resolve(t); }
            } catch { /* ignore */ }
          }, 300);
          vscode.window.showInputBox({ title: 'Antigravity sign-in', prompt: 'Pick the account in the browser and click Copy on the code page - it is picked up automatically. (Or paste it here. agy allows only 60s.)', ignoreFocusOut: true }, boxCts.token)
            .then((v) => { clearInterval(iv); resolve(v && v.trim()); });
        });
      } finally {
        cancelBox.dispose();
        boxCts.cancel();
        boxCts.dispose();
      }
      if (!code || cancelled()) throw new Error('cancelled');
      child.stdin.write(code.trim() + String.fromCharCode(10));
      let after = null;
      for (let i = 0; i < 60 && !after; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const l = await this.readLive().catch(() => null);
        if (l && l.email) after = l;
      }
      try { child.kill(); } catch { /* ignore */ }
      if (!after) throw new Error('Sign-in did not complete (code wrong or expired). Try again.');
      const isNew = !this.store.list().find((a) => a.email === after.email);
      await this.store.save(after.email, { userName: after.userName, blobBase64: after.blobBase64, persist: after.persist });
      log(`login(agycode): saved ${after.email} (${isNew ? 'new' : 'existing, refreshed'})`);
      vscode.window.showInformationMessage(isNew ? `Added ${after.email}.` : `${after.email} was already saved; its sign-in was refreshed.`);
    } catch (e) {
      if (cancelled() || e.message === 'cancelled') vscode.window.setStatusBarMessage('Log in cancelled.', 5000);
      else { log('login(agycode) failed: ' + (e.stack || e.message)); vscode.window.showErrorMessage(`Log in failed: ${e.message}`); }
    } finally {
      try { child && child.kill(); } catch { /* ignore */ }
      if (cleared && before) {
        // put the account that was active back
        const now = await this.readLive().catch(() => null);
        if (!now || now.email !== before.email) {
          await this.bridge.call({ op: 'write', userName: before.userName, blobBase64: before.blobBase64, persist: before.persist ?? 2 }).catch((e) => log('RESTORE FAILED: ' + e.message));
        }
      }
      this.addCts = null;
      await this.syncLive();
      this.refreshQuota();
    }
  }

  async addViaOAuth() {
    this.addCts = new vscode.CancellationTokenSource();
    try {
      log('login(oauth): waiting for browser sign-in');
      const t = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Waiting for Google sign-in in your browser…', cancellable: true },
        (_p, tok) => { tok.onCancellationRequested(() => this.addCts.cancel()); return oauth.signIn(this.addCts.token); });
      const isNew = !this.store.list().find((a) => a.email === t.email);
      await this.store.save(t.email, { userName: 'antigravity', blobBase64: oauth.toBlobBase64(t), persist: 2 });
      log(`login(oauth): saved ${t.email} (${isNew ? 'new' : 'existing, credential refreshed'})`);
      vscode.window.showInformationMessage(isNew ? `Added ${t.email}. Click Use to switch to it.` : `${t.email} was already saved; its sign-in was refreshed.`);
      this.tree.refresh();
    } catch (e) {
      if (this.addCts.token.isCancellationRequested) { vscode.window.setStatusBarMessage('Log in cancelled.', 5000); return; }
      log('login(oauth) failed: ' + (e.stack || e.message));
      vscode.window.showErrorMessage(`Log in failed: ${e.message}`);
    } finally { this.addCts = null; }
  }

  /**
   * Sign-in that stays inside the plugin. A hidden terminal runs `agy-use.ps1 -Add` (command-line agy,
   * which reliably writes the new credential; a real console so agy accepts the typed code). The plugin
   * opens the Google account chooser itself, takes the code from the clipboard (or an input box) and types
   * it into that console. The script backs up and restores the active account.
   */
  async addViaTerminal() {
    const script = path.join(this.ctx.extensionPath, 'tools', 'agy-use.ps1');
    const urlFile = path.join(require('os').tmpdir(), `agy-login-${Date.now()}.url`);
    const resultFile = urlFile + '.result';
    const term = vscode.window.createTerminal({
      name: 'Antigravity sign-in', hideFromUser: true, shellPath: 'powershell.exe',
      shellArgs: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Add', '-UrlFile', urlFile],
    });
    log('login(terminal): started ' + script + ' -Add');
    this.addCts = new vscode.CancellationTokenSource();
    const cancelled = () => this.addCts.token.isCancellationRequested;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const readText = (f) => { try { return fsx.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
    const parseJson = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
    let failed = false;
    let exitCode = null;
    const closeSub = vscode.window.onDidCloseTerminal((t) => { if (t === term) exitCode = t.exitStatus ? t.exitStatus.code : -1; });
    const cancelTermSub = this.addCts.token.onCancellationRequested(() => {
      try { term.sendText('\x03', false); } catch { /* ignore */ }
      try { term.dispose(); } catch { /* ignore */ }
    });
    const logTail = () => readText(urlFile + '.log').split(/\r?\n/).filter((l) => l.trim() && !/^\*+$|^(Windows PowerShell|Start time|Username|RunAs|Configuration|Machine|Host Application|Process ID|PSVersion|PSEdition|PSCompatible|BuildVersion|CLRVersion|WSManStack|PSRemoting|Serialization|Transcript started)/.test(l.trim())).slice(-6).join(' | ');
    const earlyExit = () => {
      if (exitCode === null) return;
      const parsed = parseJson(readText(resultFile));
      let msg = (parsed && parsed.error) || 'sign-in script exited (code ' + exitCode + ')';
      const t = logTail(); if (t) msg += ' — ' + t;
      throw new Error(msg);
    };
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Antigravity sign-in', cancellable: true }, async (prog, tok) => {
        tok.onCancellationRequested(() => this.addCts.cancel());
        prog.report({ message: 'starting agy…' });
        let url = '';
        for (let i = 0; i < 60 && !url && !cancelled(); i++) {
          await wait(500);
          const v = readText(urlFile + '.verify');
          if (v) throw Object.assign(new Error('verify'), { verifyUrl: v });
          earlyExit(); url = readText(urlFile);
        }
        if (!url) throw new Error(cancelled() ? 'cancelled' : 'agy did not print a sign-in link.');
        const u = new URL(url); u.searchParams.set('prompt', 'select_account consent');
        const started = Date.now();
        await vscode.env.openExternal(vscode.Uri.parse(u.toString()));
        log('login(terminal): chooser opened');
        prog.report({ message: 'Choose the account in the browser and grant access' });

        // An input box with a countdown. Copying the code in the browser fills it in automatically.
        const baseline = ((await vscode.env.clipboard.readText().catch(() => '')) || '').trim();
        const code = await new Promise((resolve) => {
          const box = vscode.window.createInputBox();
          box.title = 'Antigravity sign-in: paste the authorization code';
          box.placeholder = 'Copy the authorization code from the browser page, paste it here and press Enter';
          box.ignoreFocusOut = true;
          let done = false;
          const finish = (v) => { if (done) return; done = true; clearInterval(iv); box.hide(); box.dispose(); resolve(v); };
          const tick = () => {
            const left = Math.max(0, 60 - Math.floor((Date.now() - started) / 1000));
            box.prompt = `${left} s left (agy waits only 60 s). The code is filled in automatically once copied.`;
            if (left <= 0 || cancelled()) finish(undefined);
          };
          const iv = setInterval(async () => {
            tick();
            try {
              const t = ((await vscode.env.clipboard.readText()) || '').trim();
              if (t !== baseline && /^4\/[A-Za-z0-9._~-]{20,}$/.test(t) && box.value !== t) { box.value = t; setTimeout(() => finish(t), 400); }
            } catch { /* ignore */ }
          }, 300);
          box.onDidAccept(() => { const v = box.value.trim(); if (v) finish(v); });
          box.onDidHide(() => finish(box.value.trim() || undefined));
          tick();
          box.show();
        });
        if (!code) throw new Error(cancelled() ? 'cancelled' : 'No authorization code received within 60 seconds');
        term.sendText(code, true);
        log('login(terminal): code sent');
        prog.report({ message: 'Signing in…' });

        let res = '';
        for (let i = 0; i < 120 && !res && !cancelled(); i++) { await wait(500); res = readText(resultFile); if (!res) earlyExit(); }
        if (cancelled() && !res) throw new Error('cancelled');
        const r = parseJson(res) || { ok: false, error: 'no result from agy-use.ps1' };
        if (!r.ok) throw new Error(r.error || 'sign-in failed');
        this._deletedEmails.delete(r.email);
        this.store.syncFromDisk();
        log('login(terminal): saved ' + r.email);
        vscode.window.showInformationMessage('Signed in: ' + r.email + ' was added to the account list.');
        this.cloudQuota(r.email, { forceTier: true, updateHealth: true, persist: true }).then(() => this.tree.refresh()).catch(() => {});
      });
    } catch (e) {
      failed = true;
      if (e.verifyUrl) {
        log('login(terminal): Google requires account verification');
        vscode.window.showWarningMessage('Google requires this account to be verified before it can use Antigravity (agy picked up an account that was signed in before). Open the verification page, scan the QR code with that account\'s phone or follow the prompts, then click Log in again.', { modal: true }, 'Open verification page')
          .then((x) => x && vscode.env.openExternal(vscode.Uri.parse(e.verifyUrl)));
      } else if (e.message === 'cancelled') vscode.window.setStatusBarMessage('Sign-in cancelled', 5000);
      else { log('login(terminal) failed: ' + e.message); vscode.window.showErrorMessage('Sign-in failed: ' + e.message, 'Show details').then((x) => x && term.show()); }
    } finally {
      cancelTermSub.dispose();
      const wasCancelled = cancelled();
      if (!wasCancelled && !readText(resultFile) && exitCode === null) {
        for (let i = 0; i < 10 && !readText(resultFile) && exitCode === null; i++) await wait(500);
      }
      closeSub.dispose();
      if (wasCancelled || (!failed && readText(resultFile))) {
        try { term.dispose(); } catch { /* ignore */ }
      }
      const cleanupFiles = wasCancelled || readText(resultFile) || exitCode !== null
        ? [urlFile, resultFile, urlFile + '.log', urlFile + '.verify']
        : [urlFile, resultFile, urlFile + '.verify'];
      for (const f of cleanupFiles) { try { fsx.rmSync(f, { force: true }); } catch { /* ignore */ } }
      this.addCts = null;
      await this.syncLive();
    }
  }

  async addAccount() {
    if (this.busy || this.adding) { vscode.window.showWarningMessage('Another operation is in progress.'); return; }
    this.adding = true; this.addAbort = new AbortController(); this.tree.refresh();
    try {
      // only an explicitly set value counts: a stale registered default from an older version must not switch the flow
      const insp = vscode.workspace.getConfiguration('agyAccounts').inspect('loginMethod') || {};
      const method = insp.workspaceFolderValue ?? insp.workspaceValue ?? insp.globalValue ?? 'terminal';
      log('login: method=' + method);
      if (method === 'terminal') { await this.addViaTerminal(); return; }
      if (method === 'agycode') { await this.addViaAgyCode(); return; }
      if (method === 'oauth') { await this.addViaOAuth(); return; }
      // 1. never lose the account we are on: save it before agy replaces the credential
      const before = await this.readLive();
      if (before && before.email) {
        await this.store.updateCredential(before.email, { userName: before.userName, blobBase64: before.blobBase64, persist: before.persist });
      }
      // 2. let agy run its own Google sign-in (browser)
      let ep;
      try {
        ep = await quota.locate(this.bridge, process.pid);
      } catch (locErr) {
        if (/agy language-server port not found/i.test(locErr.message)) {
          log('login(agy): unavailable on hub-only agy.exe: ' + locErr.message);
          const pick = await vscode.window.showErrorMessage(
            'The "agy" login method is unavailable with this hub-only agy.exe. Use the default "terminal" sign-in instead?',
            'Use terminal sign-in'
          );
          if (pick === 'Use terminal sign-in') { await this.addViaTerminal(); }
          return;
        }
        throw locErr;
      }
      log('login: waiting for browser sign-in');
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Waiting for Google sign-in in your browser…' }, () => quota.login(ep, this.addAbort.signal));
      // 3. agy writes the new credential a little after Login returns. Ask agy who it signed in as,
      //    then wait until that account shows up in Credential Manager before saving it.
      let agyEmail;
      try { agyEmail = (await quota.fetchQuota(ep)).email; } catch { /* backend may be reconnecting */ }
      agyEmail = agyEmail && agyEmail.toLowerCase();
      log('login: agy reports ' + (agyEmail || '(unknown)'));
      let after = null;
      for (let i = 0; i < 30; i++) {
        const l = await this.readLive().catch(() => null);
        if (l && l.email && (agyEmail ? l.email === agyEmail : !before || l.email !== before.email)) { after = l; break; }
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (!after) {
        const l = await this.readLive().catch(() => null);
        if (agyEmail && (!l || l.email !== agyEmail)) throw new Error('agy signed in as ' + agyEmail + ' but its credential has not been written yet. It will be saved automatically when it appears (click refresh in a moment).');
        after = l;
      }
      if (!after || !after.email) throw new Error('Sign-in finished but no account was found.');
      const isNew = !this.store.list().find((a) => a.email === after.email);
      await this.store.save(after.email, { userName: after.userName, blobBase64: after.blobBase64, persist: after.persist });
      log('login: saved ' + after.email + ' (' + (isNew ? 'new' : 'existing, refreshed') + ')');
      if (isNew) vscode.window.showInformationMessage('Added ' + after.email + '.');
      else vscode.window.showWarningMessage(after.email + ' is already saved (its sign-in was refreshed). To add a different account, choose "Use another account" on the Google page.');
      await this.syncLive();
      this.refreshQuota();
    } catch (e) {
      if (this.addAbort && this.addAbort.signal.aborted) vscode.window.setStatusBarMessage('Log in cancelled.', 5000);
      else {
        log('login failed: ' + (e.stack || e.message));
        vscode.window.showErrorMessage(`Log in failed: ${e.message}`);
      }
    } finally {
      this.adding = false; this.addAbort = null; this.tree.refresh();
    }
  }

  /** Run async fn over items with bounded concurrency. */
  async mapConcurrent(items, limit, fn) {
    let idx = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (idx < items.length) {
        const item = items[idx++];
        await fn(item);
      }
    });
    await Promise.all(workers);
  }

  /** 5h/7d quota, subscription tier, and account eligibility straight from Google (deduplicated per email). */
  async cloudQuota(email, opts = {}) {
    const forceTier = !!opts.forceTier;
    const existing = this._cloudInFlight.get(email);
    if (existing) {
      if (!forceTier || existing.forceTier) return existing.promise;
      await existing.promise.catch(() => false);
    }
    const promise = this._runCloudQuota(email, opts);
    this._cloudInFlight.set(email, { promise, forceTier });
    try { return await promise; } finally {
      const cur = this._cloudInFlight.get(email);
      if (cur && cur.promise === promise) this._cloudInFlight.delete(email);
    }
  }

  async _runCloudQuota(email, { forceTier = false, updateHealth = true, persist = true } = {}) {
    const lg = (m) => log(`[cloud ${email}] ${m}`);
    if (email === this.liveEmail) this._lastActiveAttemptAt = Date.now();
    let latestTier;
    let eligibility = null;
    try {
      let rec = await this.store.getRecord(email);
      const isSaved = !!rec;
      let liveJson = null;
      if (email === this.liveEmail) {
        const live = await this.readLive().catch(() => null);
        if (live && live.email === email && live.blobBase64) {
          liveJson = Buffer.from(live.blobBase64, 'base64').toString('utf8');
          if (!rec) rec = { userName: live.userName || 'antigravity', blobBase64: live.blobBase64, persist: live.persist ?? 2 };
        }
      }
      if (!rec) return false;
      const freshJsonStr = freshestJson(email, rec, liveJson);
      const recJsonExp = rec.blobBase64 ? expiryOf(Buffer.from(rec.blobBase64, 'base64').toString('utf8')) : 0;
      if (expiryOf(freshJsonStr) > recJsonExp) {
        rec.blobBase64 = Buffer.from(freshJsonStr, 'utf8').toString('base64');
      }
      const blob = JSON.parse(freshJsonStr);
      const tok = blob.token || {};
      let access = tok.access_token;
      const exp = tok.expiry ? new Date(tok.expiry).getTime() : 0;
      let refreshed = false;
      const refreshAccess = async () => {
        if (!tok.refresh_token) throw new Error('no refresh token; re-add with Log in');
        const t = await oauth.refresh(tok.refresh_token);
        access = t.accessToken;
        refreshed = true;
        blob.token = { ...tok, access_token: t.accessToken, refresh_token: t.refreshToken, token_type: 'Bearer', expiry: new Date(Date.now() + t.expiresIn * 1000).toISOString() };
        if (t.idToken) blob.id_token = t.idToken;
        rec.blobBase64 = Buffer.from(JSON.stringify(blob), 'utf8').toString('base64');
        if (isSaved) await this.store.update(email, rec);
        lg('token refreshed');
      };
      if (!access || exp - Date.now() < 120000) await refreshAccess();

      // Plan name + eligibility: ask loadCodeAssist on explicit Check/Check all, or once a day, or if project is missing
      let attemptedLoadProject = false;
      if (rec.tier && !quota.cleanTier(rec.tier)) rec.tier = undefined;
      if (forceTier || !rec.tier || !rec.tierAt || !rec.project || Date.now() - rec.tierAt > 86400000) {
        attemptedLoadProject = true;
        let lp = await cloud.loadProject(access, lg);
        if (lp.status === 401 && !refreshed && tok.refresh_token) {
          await refreshAccess();
          lp = await cloud.loadProject(access, lg);
        }
        if (lp.status === 401 || lp.status === 0) {
          const err = new Error(lp.error || `loadCodeAssist failed (${lp.status})`);
          err.status = lp.status;
          err.eligibility = lp.eligibility;
          throw err;
        }
        const lt = quota.cleanTier(lp.tier);
        if (lt) { rec.tier = lt; rec.tierAt = Date.now(); latestTier = lt; }
        if (lp.project && lp.project !== rec.project) rec.project = lp.project;
        if (lp.eligibility) eligibility = lp.eligibility;
        if (isSaved) await this.store.update(email, rec);
      }

      let r;
      try {
        r = await cloud.fetchSummary(access, rec.project, lg, { skipLoadProject: attemptedLoadProject });
      } catch (e) {
        if (e && e.status === 401 && !refreshed && tok.refresh_token) {
          await refreshAccess();
          r = await cloud.fetchSummary(access, rec.project, lg, { skipLoadProject: attemptedLoadProject });
        } else {
          throw e;
        }
      }
      if (r.project && r.project !== rec.project) { rec.project = r.project; if (isSaved) await this.store.update(email, rec); }
      if (r.eligibility) eligibility = r.eligibility;
      const tier = latestTier || quota.cleanTier(r.tier) || quota.cleanTier(rec.tier);
      const s = quota.parseSummary(r.raw);
      if (!s.windows.length) throw new Error('no 5h/7d data in response');
      const prev = this.quotas[email];
      if (prev && !quota.complete(s.windows) && quota.complete(prev.buckets)) {
        this.quotas[email] = { ...prev, tier: tier || quota.cleanTier(prev.tier), stale: true };
        lg(`partial answer (${s.windows.length} windows without Gemini group), kept last reading`);
      } else {
        this.quotas[email] = { fetchedAt: Date.now(), buckets: s.windows, tier: tier || quota.cleanTier(prev && prev.tier), via: 'cloud' };
        lg(`ok: ${s.windows.length} windows${tier ? ' · ' + tier : ''}`);
      }
      if (updateHealth) {
        this.health[email] = eligibility
          ? { ...eligibility, ok: false, at: Date.now() }
          : { ok: true, at: Date.now() };
      }
      if (persist) {
        await this.persistQuotas();
        if (updateHealth) await this.persistHealth();
      }
      return true;
    } catch (e) {
      lg(`failed: ${e.message}`);
      const prev = this.quotas[email] || { fetchedAt: 0, buckets: [] };
      const elig = (e && e.eligibility) || eligibility;
      const isAuth = (e && e.status === 401) || /refresh failed|invalid_|unauthorized|no refresh token/i.test(e.message);
      const isNet = (e && e.status === 0) || /timed out|fetch failed|network|ENOTFOUND|ECONNRESET|ETIMEDOUT/i.test(e.message);
      this.quotas[email] = {
        ...prev,
        tier: latestTier || quota.cleanTier(prev.tier),
        via: prev.via || 'cloud',
        stale: true,
        summaryError: isAuth ? 'sign-in expired · use Log in to re-add' : e.message.slice(0, 100),
      };
      if (updateHealth) {
        if (elig) this.health[email] = { ...elig, ok: false, at: Date.now() };
        else if (isAuth) this.health[email] = { ok: false, reason: 'Sign in again', at: Date.now() };
        else if (isNet) this.health[email] = { ok: false, reason: 'Network error', at: Date.now() };
        else this.health[email] = { ok: false, reason: e.message.slice(0, 32), at: Date.now() };
      }
      if (persist) {
        await this.persistQuotas();
        if (updateHealth) await this.persistHealth();
      }
      return false;
    }
  }

  /** Fast check of one account: refreshes quota, plan tier, and eligibility straight from Google. */
  async checkOne(email) {
    if (!email) return;
    log(`checkOne: ${email}`);
    this.health[email] = { ...(this.health[email] || {}), testing: true };
    this.tree.refresh();
    try {
      const ok = await this.cloudQuota(email, { forceTier: true, updateHealth: true, persist: true });
      if (!ok && email === this.liveEmail) await this.localQuota(email, { retries: 0 });
    } finally {
      if (this.health[email]) delete this.health[email].testing;
      await this.persistHealth();
      this.renderStatus();
      this.tree.refresh();
      this.scheduleStatus({ force: true });
      this.scheduleResetRefresh();
    }
  }

  /** Fast concurrent check of every saved account (quota + plan tier + verification/eligibility). */
  async checkAll() {
    if (this._checkAllPromise) { this.tree.refresh(); return this._checkAllPromise; }
    if (this.wakingAll || this._wakeAllPromise) { vscode.window.showWarningMessage('Wake all is in progress.'); this.tree.refresh(); return; }
    this.checkingAll = true;
    const run = (async () => {
      const t0 = Date.now();
      const list = this.store.list().slice();
      log(`checkAll: starting for ${list.length} account(s)`);
      this.checkProgress = { done: 0, total: list.length };
      for (const a of list) this.health[a.email] = { ...(this.health[a.email] || {}), testing: true };
      this.tree.refresh();
      try {
        await this.syncLive({ autoSave: true });
        const freshList = this.store.list().slice();
        this.checkProgress = { done: 0, total: freshList.length };
        for (const a of freshList) this.health[a.email] = { ...(this.health[a.email] || {}), testing: true };
        this.tree.refresh();
        await this.mapConcurrent(freshList, 5, async (a) => {
          try {
            const ok = await this.cloudQuota(a.email, { forceTier: true, updateHealth: true, persist: false });
            if (!ok && a.email === this.liveEmail) await this.localQuota(a.email, { retries: 0 });
          } finally {
            if (this.health[a.email]) delete this.health[a.email].testing;
            if (this.checkProgress) this.checkProgress.done++;
            this.tree.refresh();
          }
        });
        await this.persistQuotas();
        await this.persistHealth();
        this.lastOthersRefreshAt = Date.now();
        log(`checkAll: finished ${freshList.length} account(s) in ${Date.now() - t0}ms`);
      } finally {
        for (const k of Object.keys(this.health)) delete this.health[k].testing;
        this.checkProgress = null;
        this.checkingAll = false;
        this._checkAllPromise = null;
        this.renderStatus();
        this.tree.refresh();
        this.scheduleStatus({ force: true });
        this.scheduleResetRefresh();
      }
    })();
    this._checkAllPromise = run;
    return run;
  }

  /** Refresh one account: the live one via cloud-first (with local fallback), the others straight from Google. */
  async refreshOne(email) {
    if (email === this.liveEmail) {
      await this.refreshQuota();
      return;
    }
    this.othersBusy = true;
    this.tree.refresh();
    try {
      await this.cloudQuota(email, { forceTier: false, updateHealth: true });
    } finally {
      this.othersBusy = false;
      this.renderStatus();
      this.tree.refresh();
      this.scheduleResetRefresh();
    }
  }

  /** Quota of every saved account except the live one, queried concurrently with bounded parallelism. */
  async refreshOthers({ force = false } = {}) {
    if (this.othersBusy || this.checkingAll || this._checkAllPromise || this.wakingAll || this._wakeAllPromise) return;
    if (!force && Date.now() - this.lastOthersRefreshAt < 10000) return;
    this.othersBusy = true; this.tree.refresh();
    try {
      const others = this.store.list().filter((a) => a.email !== this.liveEmail);
      await this.mapConcurrent(others, 5, async (a) => {
        await this.cloudQuota(a.email, { forceTier: false, updateHealth: true, persist: false });
        this.tree.refresh();
      });
      this.lastOthersRefreshAt = Date.now();
      await this.persistQuotas();
      await this.persistHealth();
    } finally { this.othersBusy = false; this.tree.refresh(); this.scheduleResetRefresh(); }
  }

  /** Ensure an account's isolated home has a fresh token and copied config before spawning CLI agy. */
  async prepareHomeForCli(email) {
    let rec = await this.store.getRecord(email);
    const isSaved = !!rec;
    let liveJson = null;
    if (email === this.liveEmail) {
      const live = await this.readLive().catch(() => null);
      if (live && live.email === email && live.blobBase64) {
        liveJson = Buffer.from(live.blobBase64, 'base64').toString('utf8');
        if (!rec) rec = { userName: live.userName || 'antigravity', blobBase64: live.blobBase64, persist: live.persist ?? 2 };
      }
    }
    if (!rec) throw new Error('Saved credential not found');
    let freshStr = freshestJson(email, rec, liveJson);
    const blob = JSON.parse(freshStr);
    const tok = blob.token || {};
    const exp = expiryOf(freshStr);
    let didRefresh = false;
    if ((!tok.access_token || exp - Date.now() < 120000) && tok.refresh_token) {
      const t = await oauth.refresh(tok.refresh_token);
      blob.token = {
        ...tok,
        access_token: t.accessToken,
        refresh_token: t.refreshToken,
        token_type: tok.token_type || 'Bearer',
        expiry: new Date(Date.now() + t.expiresIn * 1000).toISOString(),
      };
      if (t.idToken) blob.id_token = t.idToken;
      freshStr = normalizeJson(JSON.stringify(blob));
      didRefresh = true;
      if (isSaved) {
        await this.store.updateCredential(email, {
          userName: rec.userName || 'antigravity',
          blobBase64: Buffer.from(freshStr, 'utf8').toString('base64'),
          persist: rec.persist ?? 2,
        });
      }
      log(`[wake ${email}] token refreshed`);
    }
    syncHomeToken(email, { blobBase64: Buffer.from(freshStr, 'utf8').toString('base64') }, { force: didRefresh });
    syncHomeConfig(email);
  }

  /**
   * Send a tiny 1-word prompt to an account inside its isolated home so Google starts its quota windows,
   * then refresh its quota from Code Assist.
   */
  async wakeAccount(email, { model, persist = true } = {}) {
    if (!email) return { ok: false, reason: 'No account' };
    const cfgModel = String(vscode.workspace.getConfiguration('agyAccounts').get('wakeModel', 'gemini-4-hydrogen-low') || '').trim();
    const useModel = (model && String(model).trim()) || cfgModel || 'gemini-4-hydrogen-low';
    const agyExe = oauth.agyExePath();
    if (!fsx.existsSync(agyExe)) throw new Error(`agy.exe not found at ${agyExe}`);

    const home = path.join(HOMES_DIR, email);
    this.health[email] = { ...(this.health[email] || {}), waking: true };
    this.tree.refresh();
    const started = Date.now();
    try {
      await this.prepareHomeForCli(email);
      fsx.mkdirSync(home, { recursive: true });
      const code = await new Promise((resolve) => {
        const q = (x) => "'" + String(x).replace(/'/g, "''") + "'";
        const args = ['-p', '"Reply with one word: ok"', '--model', useModel, '--disable-slash-commands', '--print-timeout', '45s'];
        const ps = `$p = Start-Process -FilePath ${q(agyExe)} -ArgumentList ${args.map(q).join(',')} -WorkingDirectory ${q(home)} -WindowStyle Hidden -PassThru -Wait; exit $p.ExitCode`;
        const c = cp.spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ps], {
          stdio: ['ignore', 'ignore', 'ignore'],
          windowsHide: true,
          cwd: home,
          env: { ...process.env, USERPROFILE: home, HOME: home, SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0' },
        });
        const t = setTimeout(() => { try { cp.execSync('taskkill /PID ' + c.pid + ' /T /F', { stdio: 'ignore' }); } catch { /* ignore */ } }, 60000);
        c.on('exit', (x) => { clearTimeout(t); resolve(x); });
        c.on('error', () => { clearTimeout(t); resolve(-1); });
      });
      const parsed = readHealthFromLog(email, started);
      if (code === 0 && !parsed.reason) {
        await new Promise((r) => setTimeout(r, 1200));
        await this.cloudQuota(email, { forceTier: false, updateHealth: true, persist: false });
        log(`[wake ${email}] ok (${useModel}) in ${Date.now() - started}ms`);
        return { ok: true };
      }
      await this.cloudQuota(email, { forceTier: false, updateHealth: false, persist: false });
      const reason = parsed.reason || `Wake failed (exit ${code})`;
      if (reason === 'Quota exhausted') {
        this.health[email] = { ...(this.health[email] || {}), ok: true, at: Date.now() };
      } else {
        this.health[email] = { ...parsed, ok: false, reason, exit: code, at: Date.now() };
      }
      log(`[wake ${email}] failed (${reason}, exit=${code}) in ${Date.now() - started}ms`);
      return { ok: false, reason };
    } catch (e) {
      const reason = (e && e.message) ? String(e.message).slice(0, 48) : 'Wake error';
      this.health[email] = { ...(this.health[email] || {}), ok: false, reason, at: Date.now() };
      log(`[wake ${email}] error: ${e.message}`);
      return { ok: false, reason };
    } finally {
      if (this.health[email]) delete this.health[email].waking;
      if (persist) {
        await this.persistQuotas();
        await this.persistHealth();
        this.renderStatus();
        this.tree.refresh();
        this.scheduleResetRefresh();
      }
    }
  }

  /** Wake every saved account concurrently (3-way) so each account's quota timer starts running. */
  async wakeAll() {
    if (this._wakeAllPromise) { this.tree.refresh(); return this._wakeAllPromise; }
    if (this.busy || this.adding || this.checkingAll || this._checkAllPromise) {
      vscode.window.showWarningMessage('Another operation is in progress.');
      return;
    }
    this.wakingAll = true;
    const run = (async () => {
      const t0 = Date.now();
      const list = this.store.list().slice();
      this.wakeProgress = { done: 0, total: list.length };
      for (const a of list) this.health[a.email] = { ...(this.health[a.email] || {}), waking: true };
      this.tree.refresh();
      try {
        await this.syncLive({ autoSave: true });
        const freshList = this.store.list().slice();
        if (!freshList.length) {
          vscode.window.showInformationMessage('No saved accounts to wake.');
          return;
        }
        this.wakeProgress = { done: 0, total: freshList.length };
        for (const a of freshList) this.health[a.email] = { ...(this.health[a.email] || {}), waking: true };
        this.tree.refresh();
        log(`wakeAll: starting for ${freshList.length} account(s)`);
        let okCount = 0;
        const failed = [];
        await this.mapConcurrent(freshList, 3, async (a) => {
          try {
            const res = await this.wakeAccount(a.email, { persist: false });
            if (res && res.ok) okCount++;
            else failed.push(`${a.label || a.email}: ${(res && res.reason) || 'failed'}`);
          } finally {
            if (this.health[a.email]) delete this.health[a.email].waking;
            if (this.wakeProgress) this.wakeProgress.done++;
            this.tree.refresh();
          }
        });
        await this.persistQuotas();
        await this.persistHealth();
        this.lastOthersRefreshAt = Date.now();
        log(`wakeAll: finished ${okCount}/${freshList.length} ok in ${Date.now() - t0}ms`);
        if (failed.length) {
          vscode.window.showWarningMessage(`Woke ${okCount}/${freshList.length} accounts. Issues: ${failed.slice(0, 3).join('; ')}`);
        } else {
          vscode.window.showInformationMessage(`Woke ${okCount}/${freshList.length} accounts; quotas refreshed.`);
        }
      } finally {
        for (const k of Object.keys(this.health)) delete this.health[k].waking;
        this.wakeProgress = null;
        this.wakingAll = false;
        this._wakeAllPromise = null;
        this.renderStatus();
        this.tree.refresh();
        this.scheduleStatus({ force: true });
        this.scheduleResetRefresh();
      }
    })();
    this._wakeAllPromise = run;
    return run;
  }

  /**
   * Ask the account's own agy (in its isolated home) for a one-word reply and record the outcome:
   * ok / needs verification (with Google's verification link) / region unavailable / other error.
   */
  async testAccount(email) {
    const cp = require('child_process');
    const home = path.join(HOMES_DIR, email);
    const agyExe = oauth.agyExePath();
    this.health[email] = { ...(this.health[email] || {}), testing: true };
    this.tree.refresh();
    const started = Date.now();
    const code = await new Promise((resolve) => {
      // agy opens its own console when started without one (windowsHide alone still flashes a window),
      // so give it a hidden console via Start-Process -WindowStyle Hidden; the exit code is passed through.
      const q = (x) => "'" + x.replace(/'/g, "''") + "'";
      const args = ['-p', '"Reply with exactly one word: ok"', '--model', 'gemini-4-hydrogen-low', '--disable-slash-commands', '--print-timeout', '45s'];
      const ps = `$p = Start-Process -FilePath ${q(agyExe)} -ArgumentList ${args.map(q).join(',')} -WindowStyle Hidden -PassThru -Wait; exit $p.ExitCode`;
      const c = cp.spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ps],
        { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true, env: { ...process.env, USERPROFILE: home, HOME: home, SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0' } });
      const t = setTimeout(() => { try { cp.execSync('taskkill /PID ' + c.pid + ' /T /F', { stdio: 'ignore' }); } catch { /* ignore */ } }, 60000);
      c.on('exit', (x) => { clearTimeout(t); resolve(x); });
      c.on('error', () => { clearTimeout(t); resolve(-1); });
    });
    const parsed = readHealthFromLog(email, started);
    this.health[email] = { ...parsed, exit: code, at: Date.now() };
    if (code === 0 && !this.health[email].reason) this.health[email].ok = true;
    else if (!this.health[email].reason) this.health[email].reason = `Test failed (exit ${code})`;
    log(`test ${email}: ${this.health[email].ok ? 'ok' : this.health[email].reason}`);
    await this.persistHealth();
    this.tree.refresh();
  }

  async testAll() {
    const list = this.store.list();
    await this.mapConcurrent(list, 3, (a) => this.testAccount(a.email));
  }

  async saveCurrent() {
    const live = await this.readLive();
    if (!live || !live.email) { vscode.window.showWarningMessage('No signed-in Antigravity account found. Sign in first.'); return; }
    await this.store.save(live.email, { userName: live.userName, blobBase64: live.blobBase64, persist: live.persist });
    log(`saved ${live.email}`);
    await this.syncLive();
    this.scheduleStatus({ force: true });
    vscode.window.showInformationMessage(`Saved ${live.email}.`);
  }

  async switchTo(email) {
    if (this.busy) { vscode.window.showWarningMessage('A switch is already in progress.'); return; }
    this.busy = true;
    this.switchingTo = email; this.tree.refresh();
    const t0 = Date.now();
    const lap = (m) => log(`[switch] ${m} @${Date.now() - t0}ms`);
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Switching to ${email}…` }, async () => {
        const target = await this.store.getRecord(email);
        if (!target) throw new Error('Saved credential not found. Remove and re-save this account.');
        const live = await this.readLive();
        lap('read live');
        if (live && live.email === email) { vscode.window.showInformationMessage(`${email} is already in use.`); return; }
        // keep the outgoing account's latest tokens
        if (live && live.email) {
          await this.store.updateCredential(live.email, { userName: live.userName, blobBase64: live.blobBase64, persist: live.persist });
        }
        lap('captured outgoing');
        const json = freshestJson(email, target);
        await this.bridge.call({ op: 'write', userName: 'antigravity', blobBase64: Buffer.from(json, 'utf8').toString('base64'), persist: target.persist ?? 2 });
        lap('wrote credential');
        this.liveEmail = email;
        this.renderStatus(); this.tree.refresh();

        const mode = vscode.workspace.getConfiguration('agyAccounts').get('afterSwitch', 'restartBackend');
        if (mode === 'restartBackend') {
          const r = await this.bridge.call({ op: 'killAgy', ppid: process.pid });
          lap(`killed ${r.killed} agy process(es)`);
          if (!r.killed) {
            const pick = await vscode.window.showWarningMessage('Credential switched, but no agy process of this window was found.', 'Reload Window');
            if (pick) await vscode.commands.executeCommand('workbench.action.reloadWindow');
          } else {
            vscode.window.setStatusBarMessage(`Switched to ${email}; Antigravity is reconnecting…`, 8000);
          }
        } else if (mode === 'reloadWindow') {
          await vscode.commands.executeCommand('workbench.action.reloadWindow');
        } else {
          vscode.window.setStatusBarMessage(`Credential switched to ${email} (no restart).`, 8000);
        }
      });
    } catch (e) {
      log('switch failed: ' + (e.stack || e.message));
      vscode.window.showErrorMessage(`Switch failed: ${e.message}`);
    } finally {
      this.busy = false;
      this.switchingTo = null;
      this.scheduleStatus({ force: true });
      this.syncLive().then(() => this.refreshQuota());
    }
  }

  async pickAndSwitch() {
    const items = this.store.list().map((a) => ({
      label: a.label, description: a.label !== a.email ? a.email : '', detail: a.email === this.liveEmail ? '● in use' : undefined, email: a.email,
    }));
    if (!items.length) { vscode.window.showInformationMessage('No saved accounts yet.'); return; }
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Switch Antigravity account' });
    if (pick) await this.switchTo(pick.email);
  }
}

function activate(ctx) {
  out = vscode.window.createOutputChannel('Account Switcher for Antigravity');
  ctx.subscriptions.push(out);
  if (process.platform !== 'win32') {
    vscode.window.showWarningMessage('Account Switcher for Antigravity currently supports Windows only.');
    return;
  }
  const app = new App(ctx);
  ctx.subscriptions.push(app.status, { dispose: () => { app.clearRefreshTimers(); app.bridge.dispose(); } });

  const emailOf = (arg) => (arg && arg.accountEmail) || undefined;
  const reg = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));
  ctx.subscriptions.push(vscode.window.registerWebviewViewProvider('agyAccounts.view', app.tree, { webviewOptions: { retainContextWhenHidden: true } }));

  reg('agyAccounts.saveCurrent', () => app.saveCurrent().catch((e) => vscode.window.showErrorMessage(e.message)));
  reg('agyAccounts.addAccount', () => app.addAccount());
  reg('agyAccounts.cancelAdd', () => { if (app.addCts) app.addCts.cancel(); if (app.addAbort) app.addAbort.abort(); log('login cancelled by user'); });
  reg('agyAccounts.switch', () => app.pickAndSwitch());
  reg('agyAccounts.use', (arg) => { const e = emailOf(arg); return e ? app.switchTo(e) : app.pickAndSwitch(); });
  reg('agyAccounts.refresh', () => app.checkAll());
  reg('agyAccounts.wakeAll', () => app.wakeAll());
  reg('agyAccounts.showLog', () => out.show());
  reg('agyAccounts.remove', async (arg) => {
    const e = emailOf(arg); if (!e) return;
    if ((await vscode.window.showWarningMessage(`Remove saved account ${e}? (Does not sign it out.)`, { modal: true }, 'Remove')) === 'Remove') {
      await app.removeAccount(e);
    }
  });
  reg('agyAccounts.rename', async (arg) => {
    const e = emailOf(arg); if (!e) return;
    const label = await vscode.window.showInputBox({ prompt: `Label for ${e}`, value: (app.store.list().find((a) => a.email === e) || {}).label });
    if (label && label.trim()) { await app.store.rename(e, label.trim()); app.scheduleStatus({ force: true }); app.tree.refresh(); }
  });

  ctx.subscriptions.push(vscode.window.onDidChangeWindowState((s) => {
    if (s.focused && !app.busy && !app.adding) {
      app.syncLive({ autoSave: vscode.workspace.getConfiguration('agyAccounts').get('autoSaveLive', true) })
        .then(() => app.onFocusOrVisible('focus'));
    }
  }));
  ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('agyAccounts.liveRefreshMinutes') || e.affectsConfiguration('agyAccounts.refreshMinutes')) {
      app.setupAutoRefresh();
      app.tree.refresh();
    } else if (e.affectsConfiguration('agyAccounts.showDispatch')) {
      app.tree.refresh();
    }
    if (e.affectsConfiguration('agyAccounts.statusFile')) app.scheduleStatus();
  }));

  app.renderStatus();
  const auto = vscode.workspace.getConfiguration('agyAccounts').get('autoSaveLive', true);
  // seed each account's status from its latest agy run, so accounts that need verification show up right away
  for (const a of app.store.list()) {
    if (!app.health[a.email]) { const h = readHealthFromLog(a.email); if (!/^(No run log|没有运行记录)$/.test(h.reason || '')) app.health[a.email] = { ...h, ok: !h.reason }; }
  }
  app.store.migrateAll().catch((e) => log('migrateAll failed: ' + e.message))
    .then(() => app.syncLive({ autoSave: auto })).then(() => app.refreshQuota()).then(() => app.refreshOthers());
  app.setupAutoRefresh();
  // keep the live token valid so a terminal agy never has to refresh it at start-up
  const freshInit = setTimeout(() => app.keepLiveFresh(undefined, { jitter: true }), 20000);
  const fresh = setInterval(() => app.keepLiveFresh(undefined, { jitter: true }), 10 * 60000);
  const statusTick = setInterval(() => { if (vscode.window.state.focused) app.renderStatus(); }, 60000);
  ctx.subscriptions.push({ dispose: () => { clearTimeout(freshInit); clearInterval(fresh); clearInterval(statusTick); } });
}

function deactivate() { /* disposables handle cleanup */ }

module.exports = { activate, deactivate };
