'use strict';
// Quota of a *saved* (not currently active) account, straight from Google Code Assist using that
// account's own token. Same service the local agy backend talks to.
// agy itself talks to daily-cloudcode-pa; usage is tracked there (the prod host showed unused Gemini
// quota for an account that had used it). Only allow prod fallback for metadata calls (loadCodeAssist),
// never for retrieveUserQuotaSummary.
const DAILY_HOST = 'https://daily-cloudcode-pa.googleapis.com/v1internal';
const PROD_HOST = 'https://cloudcode-pa.googleapis.com/v1internal';
// Google only includes the "Gemini Models" group (5h + weekly) when the caller identifies as agy;
// with any other User-Agent the summary carries just the Claude/GPT group.
const UA = 'antigravity/cli/1.5.25 (aidev_client; os_type=windows; arch=amd64; auth_method=consumer)';

async function post(method, accessToken, body, opts = {}) {
  const { timeoutMs = 15000, allowProdFallback = false } = typeof opts === 'number' ? { timeoutMs: opts } : (opts || {});
  const hosts = allowProdFallback ? [DAILY_HOST, PROD_HOST] : [DAILY_HOST];
  let last;
  for (let i = 0; i < hosts.length; i++) {
    const host = hosts[i];
    const maxAttempts = allowProdFallback ? 1 : 2;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const r = await fetch(`${host}:${method}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', 'User-Agent': UA },
          body: JSON.stringify(body || {}),
          signal: ac.signal,
        });
        const text = await r.text();
        let json; try { json = JSON.parse(text); } catch { /* keep text */ }
        last = { status: r.status, json, text };
        if (r.status < 500) return last;
      } catch (e) {
        last = { status: 0, json: undefined, text: e && e.name === 'AbortError' ? 'request timed out' : String(e.message) };
        if (allowProdFallback) break;
        return last;
      } finally {
        clearTimeout(timer);
      }
      if (!allowProdFallback && attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, 800));
      }
    }
  }
  return last;
}

const brief = (r) => {
  if (!r || r.status === 0) return (r && r.text) || 'network error';
  const m = r.json && r.json.error && (r.json.error.message || r.json.error.status);
  return `HTTP ${r.status}${m ? ': ' + String(m).slice(0, 140) : ''}`;
};

/** Extract account eligibility / verification status from loadCodeAssist or 403 error payloads. */
function extractEligibility(json) {
  if (!json || typeof json !== 'object') return null;
  if (Array.isArray(json.ineligibleTiers)) {
    for (const t of json.ineligibleTiers) {
      if (!t || typeof t !== 'object') continue;
      const code = String(t.reasonCode || '');
      const msg = String(t.reasonMessage || t.validationErrorMessage || '');
      const url = t.validationUrl || t.validation_url || undefined;
      if (/VALIDATION_REQUIRED/i.test(code) || /verify/i.test(msg)) return { reason: 'Verification needed', verifyUrl: url };
      if (/LOCATION/i.test(code) || /location|region|country/i.test(msg)) return { reason: 'Region unavailable' };
      if (code || msg) return { reason: (msg || code).slice(0, 36), verifyUrl: url };
    }
  }
  const err = json.error;
  if (err && typeof err === 'object') {
    const details = Array.isArray(err.details) ? err.details : [];
    let reasonCode = '', verifyUrl;
    for (const d of details) {
      if (!d || typeof d !== 'object') continue;
      if (d.reason) reasonCode = String(d.reason);
      if (d.metadata && d.metadata.validation_url) verifyUrl = String(d.metadata.validation_url);
      if (!verifyUrl && Array.isArray(d.links)) {
        const lk = d.links.find((l) => l && l.url && /signin|verify|accounts\.google\.com/i.test(l.url));
        if (lk) verifyUrl = String(lk.url);
      }
    }
    const msg = String(err.message || '');
    if (/VALIDATION_REQUIRED/i.test(reasonCode) || /verify/i.test(msg)) return { reason: 'Verification needed', verifyUrl };
    if (/LOCATION/i.test(reasonCode) || /location|region|country/i.test(msg)) return { reason: 'Region unavailable' };
  }
  return null;
}

/** Project id, subscription tier, and eligibility Code Assist associates with the account. */
async function loadProject(accessToken, log) {
  const r = await post('loadCodeAssist', accessToken, { metadata: { ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' } }, { allowProdFallback: true });
  log(`loadCodeAssist -> ${brief(r)}`);
  if (r.status !== 200 || !r.json) {
    return { project: undefined, tier: undefined, eligibility: extractEligibility(r.json), status: r.status, error: brief(r) };
  }
  const p = r.json.cloudaicompanionProject;
  const project = typeof p === 'string' ? p : p && p.id;
  // the subscription ("Google AI Pro", "Google AI Ultra", "Antigravity Starter Quota") is in paidTier for consumer plans
  const pick = (t) => t && (t.name || t.id);
  const tier = pick(r.json.paidTier) || pick(r.json.currentTier);
  const eligibility = extractEligibility(r.json);
  log(`tier fields: paidTier=${pick(r.json.paidTier) || '-'} currentTier=${pick(r.json.currentTier) || '-'}${eligibility ? ' inelig=' + eligibility.reason : ''}`);
  return { project, tier, eligibility, status: r.status };
}

/** Returns { raw, project, tier, eligibility }. Throws Error with .status and .eligibility on failure. */
async function fetchSummary(accessToken, knownProject, log, { skipLoadProject = false } = {}) {
  let project = knownProject, tier, eligibility;
  let r = await post('retrieveUserQuotaSummary', accessToken, project ? { project } : {}, { allowProdFallback: false });
  log(`retrieveUserQuotaSummary${project ? '(project)' : ''} -> ${brief(r)}`);
  if (!skipLoadProject && r.status !== 200 && r.status !== 401 && r.status !== 403 && !project) {
    const lp = await loadProject(accessToken, log);
    project = lp.project; tier = lp.tier; eligibility = lp.eligibility;
    if (project) {
      r = await post('retrieveUserQuotaSummary', accessToken, { project }, { allowProdFallback: false });
      log(`retrieveUserQuotaSummary(project) -> ${brief(r)}`);
    }
  }
  if (r.status !== 200 || !r.json) {
    const err = new Error(brief(r));
    err.status = r.status;
    err.eligibility = extractEligibility(r.json) || eligibility;
    throw err;
  }
  return { raw: r.json.response || r.json, project, tier, eligibility };
}

module.exports = { fetchSummary, loadProject, extractEligibility };
