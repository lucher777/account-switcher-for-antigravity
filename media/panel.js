(function () {
  const vscode = acquireVsCodeApi();
  const list = document.getElementById('accounts');
  const empty = document.getElementById('empty');
  const hint = document.getElementById('hint');
  const summary = document.getElementById('summary');
  const foot = document.getElementById('foot');
  let state = null;

  const post = (type, email) => vscode.postMessage({ type, email });
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  /** "3h33m", "2d7h", "12m". */
  function until(iso) {
    if (!iso) return '';
    const s = Math.floor((new Date(iso).getTime() - Date.now()) / 1000);
    if (s <= 0) return 'now';
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${Math.max(1, m)}m`;
  }
  function ago(ms) {
    if (!ms) return '';
    const m = Math.floor((Date.now() - ms) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min ago`;
    const h = Math.floor(m / 60);
    return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
  }
  const severity = (free) => (free === null || free === undefined ? 'unknown' : free <= 0 ? 'out' : free <= 0.2 ? 'low' : 'ok');

  /** Short plan label: "Google AI Pro" -> Pro, "Google AI Pro · Trial" -> Pro Trial, ids like g1-pro-tier -> Pro. */
  function planLabel(t) {
    if (!t || t.length > 40 || /[.,]/.test(t)) return '';
    if (/ultra/i.test(t)) return 'Ultra';
    if (/pro.*trial|trial.*pro/i.test(t)) return 'Pro Trial';
    if (/pro|premium/i.test(t)) return 'Pro';
    if (/free/i.test(t)) return 'Free';
    if (/starter/i.test(t)) return 'Starter';
    if (/standard/i.test(t)) return 'Standard';
    return t.replace(/^Google AI /, '').slice(0, 16);
  }

  /** Sort bucket: 0 = Ultra, 1 = paid Pro, 1.5 = Pro Trial, 2 = Starter/Free/unknown (bottom). */
  function tierRank(a) {
    const label = planLabel(a.quota && a.quota.tier);
    if (!label || /^(Free|Starter|Standard|Basic|None|Unsubscribed)$/i.test(label)) return 2;
    if (label === 'Ultra') return 0;
    if (label === 'Pro Trial') return 1.5;
    return 1;
  }

  /** A stable "random" icon per account (same account, same icon). */
  const ICONS = ['🦊', '🐼', '🐯', '🦁', '🐸', '🐙', '🦄', '🐳', '🐧', '🦉', '🐝', '🦋', '🐬', '🐨', '🐰', '🐲', '🌵', '🍀', '🚀', '⚡', '🔥', '🌙', '⭐', '🎯', '🍉', '🍄', '🌈', '🎈'];
  function iconOf(email) {
    let h = 7;
    for (const c of email) h = (h * 131 + c.charCodeAt(0)) >>> 0;
    return ICONS[h % ICONS.length];
  }
  /** A stable, distinct colour per account. */
  function hueOf(email) {
    let h = 0;
    for (const c of email) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return `hsl(${h % 360}, 70%, 58%)`;
  }

  /** Short Chinese label for an error coming from Google / the token refresh. */
  function shortError(msg) {
    if (!msg) return '';
    if (/location|地区/i.test(msg)) return 'Region unavailable';
    if (/verify|验证/i.test(msg)) return 'Verification needed';
    if (/sign-in expired|refresh failed|invalid_|unauthorized/i.test(msg)) return 'Sign in again';
    if (/license/i.test(msg)) return 'No license';
    return 'Query failed';
  }

  // the two main groups; side groups such as a preview model's own limit ("Gemini 4 Argon") are not shown
  const shortGroup = (g) => (/claude|gpt/i.test(g || '') ? 'Claude' : /^gemini models?$/i.test((g || '').trim()) ? 'Gemini' : '');

  /** Fixed order: Gemini 5h, Gemini 7d, Claude 5h, Claude 7d; other groups hidden. */
  function windowRows(q) {
    const ws = (q.buckets || []).filter((b) => b.kind === 'window' && typeof b.remaining === 'number');
    const rank = (v, list) => { const i = list.indexOf(v); return i < 0 ? list.length : i; };
    return ws
      .map((w) => ({ kind: w.window, grp: shortGroup(w.group), remaining: w.remaining, reset: w.resetTime }))
      .filter((r) => r.grp)
      .sort((a, b) => rank(a.grp, ['Gemini', 'Claude']) - rank(b.grp, ['Gemini', 'Claude']) || rank(a.kind, ['5h', 'weekly']) - rank(b.kind, ['5h', 'weekly']));
  }
  // Effective remaining fraction of a row (resets to 1 once reset time has passed).
  const effectiveRem = (r, now = Date.now()) => (r.reset && new Date(r.reset).getTime() <= now ? 1 : r.remaining);

  /** Pick a specific Gemini window ('weekly' or '5h') with expiry applied. */
  function geminiWindow(q, kind, now = Date.now()) {
    if (!q) return null;
    const hit = windowRows(q).find((r) => r.grp === 'Gemini' && r.kind === kind);
    return hit ? { ...hit, remaining: effectiveRem(hit, now) } : null;
  }

  // Headline quota strictly prioritizes Gemini 7d (weekly), falling back only to Gemini 5h if 7d is absent.
  // Claude rows remain visible below but never override the card headline or account sorting.
  function headlineOf(q, now = Date.now()) {
    const d7 = geminiWindow(q, 'weekly', now);
    if (d7) return { remaining: d7.remaining, unit: '7d used', label: 'Gemini 7d' };
    const h5 = geminiWindow(q, '5h', now);
    if (h5) return { remaining: h5.remaining, unit: '5h used', label: 'Gemini 5h' };
    return null;
  }

  /** "今天 18:30" / "明天 05:00" / "10月13日 17:23" */
  function clock(iso) {
    const d = new Date(iso), n = new Date();
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const day = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(n.getFullYear(), n.getMonth(), n.getDate())) / 86400000);
    return day === 0 ? `today ${hm}` : day === 1 ? `tomorrow ${hm}` : `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()} ${hm}`;
  }

  /** Compact countdown: "35m" / "4h12m" / "5d3h". */
  function short(iso) {
    const s = Math.floor((new Date(iso).getTime() - Date.now()) / 1000);
    if (s <= 0) return '0m';
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return d > 0 ? `${d}d${h}h` : h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${Math.max(1, m)}m`;
  }

  /** One line: [5h] [bar] 35% 4h12m */
  function row(r) {
    const li = el('li', 'row');
    const label = r.kind === '5h' ? '5h' : r.kind === 'weekly' ? '7d' : r.kind;
    li.append(el('span', `win ${r.kind === '5h' ? 'h5' : r.kind === 'weekly' ? 'd7' : 'other'}`, label));
    // the reset moment already passed: the stored reading is old, the window has restarted
    const expired = r.reset && new Date(r.reset).getTime() <= Date.now();
    const remaining = expired ? 1 : r.remaining;
    const used = Math.round((1 - remaining) * 100);
    const bar = el('div', `bar ${severity(remaining)}`);
    const fill = el('span');
    fill.style.width = `${Math.min(100, Math.max(used > 0 ? 2 : 0, used))}%`;
    bar.append(fill);
    li.append(bar);
    li.append(el('span', remaining <= 0 ? 'val out' : 'val', remaining <= 0 ? 'out' : `${used}%`));
    const t = el('span', 'reset');
    if (r.reset) {
      if (expired) { t.textContent = 'reset'; t.classList.add('stale'); t.title = 'Window has reset; click ↻ to refresh'; }
      else { t.textContent = short(r.reset); t.title = `Resets in ${until(r.reset)} · ${clock(r.reset)}`; }
    }
    li.append(t);
    li.title = `${r.grp} ${label}: ${used}% used${t.title ? ' · ' + t.title : ''}`;
    return li;
  }

  /** Small model-family marks drawn as SVG (presentation attributes only; CSP blocks inline styles). */
  const SVGNS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs, kids) {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v));
    for (const c of kids || []) n.append(c);
    return n;
  }
  let gid = 0;
  function modelIcon(g) {
    const root = svg('svg', { viewBox: '0 0 24 24', width: 14, height: 14, class: 'micon', 'aria-hidden': 'true' });
    if (g === 'Gemini') {
      const id = `gm${++gid}`;
      root.append(svg('defs', {}, [svg('linearGradient', { id, x1: 0, y1: 0, x2: 1, y2: 1 }, [
        svg('stop', { offset: '0', 'stop-color': '#4285f4' }),
        svg('stop', { offset: '.55', 'stop-color': '#9b72cb' }),
        svg('stop', { offset: '1', 'stop-color': '#d96570' })])]));
      root.append(svg('path', { d: 'M12 1.5C12 7.3 16.7 12 22.5 12 16.7 12 12 16.7 12 22.5 12 16.7 7.3 12 1.5 12 7.3 12 12 7.3 12 1.5Z', fill: `url(#${id})` }));
    } else {
      // radial burst of rounded rays
      const rays = [9.5, 7.5, 10, 8, 9, 7, 10, 8.5, 9.5, 7.5, 9, 8];
      rays.forEach((len, i) => {
        const a = (i / rays.length) * Math.PI * 2 + 0.2;
        const x = 12 + Math.cos(a) * len, y = 12 + Math.sin(a) * len;
        root.append(svg('line', { x1: 12, y1: 12, x2: x.toFixed(2), y2: y.toFixed(2), stroke: '#d97757', 'stroke-width': 2.4, 'stroke-linecap': 'round' }));
      });
    }
    return root;
  }

  /** Rows split into Gemini / Claude blocks. */
  function groups(rows) {
    const wrap = el('div', 'groups');
    for (const g of ['Gemini', 'Claude']) {
      const rs = rows.filter((r) => r.grp === g);
      if (!rs.length) continue;
      const box = el('section', `grpbox ${g.toLowerCase()}`);
      const gn = el('div', 'gname');
      gn.append(modelIcon(g), el('span', null, g));
      box.append(gn);
      const ul = el('ul', 'rows');
      for (const r of rs) ul.append(row(r));
      box.append(ul);
      wrap.append(box);
    }
    return wrap;
  }

  function btn(label, title, cls, onClick, disabled) {
    const b = el('button', cls);
    b.append(el('span', null, label));
    b.title = title;
    b.disabled = !!disabled;
    b.addEventListener('click', onClick);
    return b;
  }

  // Dispatch on/off is controlled by the agyAccounts.showDispatch setting (default false).
  const showDispatch = () => !!(state && state.showDispatch);

  function dispatchBtn(a) {
    const on = !!a.dispatch;
    const b = el('button', `dispatch ${on ? 'on' : 'off'}`);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(on));
    b.title = on ? 'Included in dispatch (click to exclude)' : 'Excluded from dispatch (click to include)';
    b.append(el('span', 'chk', on ? '✓' : ''), el('span', null, 'Dispatch'));
    b.addEventListener('click', () => post('toggleDispatch', a.email));
    return b;
  }

  const LEGACY = { '需验证账号': 'Verification needed', '地区不可用': 'Region unavailable', '未登录': 'Not signed in', '没有运行记录': 'No run log' };

  function card(a) {
    const switching = state.switching === a.email;
    const node = el('article', `account${a.active ? ' active' : ''}${showDispatch() && !a.dispatch ? ' paused' : ''}${switching ? ' switching' : ''}`);
    node.style.setProperty('--hue', hueOf(a.email));
    const q = a.quota;
    const headline = headlineOf(q);

    const head = el('div', 'head');
    head.append(el('div', 'avatar', iconOf(a.email)));
    const who = el('div', 'who');
    const name = el('div', 'name', a.label);
    name.title = a.email;
    who.append(name);
    const tags = el('div', 'tags');
    if (a.active) tags.append(el('span', 'tag live', 'Active'));
    if (showDispatch() && !a.dispatch) tags.append(el('span', 'tag paused', 'No dispatch'));
    const h = a.health && LEGACY[a.health.reason] ? { ...a.health, reason: LEGACY[a.health.reason] } : a.health;
    if (h && h.testing) tags.append(el('span', 'tag testing', 'Testing…'));
    else if (h && h.ok) tags.append(el('span', 'tag okh', '✓ OK'));
    else if (h && h.reason) tags.append(el('span', 'tag err', h.reason));
    const err = q && q.summaryError && !(h && h.reason) ? shortError(q.summaryError) : '';
    if (err) tags.append(el('span', 'tag err', err));
    // only a real plan name ("Google AI Pro"), never the long explanatory text Google sends
    const plan = planLabel(q && q.tier);
    if (plan) tags.append(el('span', 'tag tier', plan));
    if (tags.childNodes.length) who.append(tags);
    head.append(who);
    const big = el('div', 'big');
    if (headline) {
      const usedPct = Math.round((1 - headline.remaining) * 100);
      big.append(el('div', `pct ${severity(headline.remaining)}`, `${usedPct}%`));
      big.append(el('div', 'unit', headline.unit));
      big.title = `${headline.label}: ${usedPct}% used`;
    } else {
      big.append(el('div', 'pct unknown', '—'));
    }
    head.append(big);
    node.append(head);

    const rows = q ? windowRows(q) : [];
    if (!rows.length && q && q.summaryError) { const d = el('div', 'errdetail', String(q.summaryError)); d.style.cssText = 'font-size:11px;opacity:.7;padding:4px 0;word-break:break-all'; node.append(d); }
    if (rows.length) {
      node.append(groups(rows));
    }

    const f = el('div', 'foot');
    const when = switching ? 'Switching…' : a.active && state.quotaBusy ? 'Refreshing…' : q && q.fetchedAt ? ago(q.fetchedAt) : '';
    f.append(el('span', 'when', when));
    if (h && h.verifyUrl && h.reason === 'Verification needed') f.append(btn('Verify', 'Open Google\'s verification page for this account (scan the QR code or verify the phone number), then click Test', 'verify', () => post('verify', a.email)));
    if (!a.active) f.append(btn('Use', 'Switch the account agy uses in the editor', 'use', () => post('switch', a.email), !!state.switching));
    const chk = btn('↻', 'Check: refresh this account\'s quota and ask it for a one-word reply to confirm it works', 'refresh', () => post('check', a.email), !!(h && h.testing));
    chk.classList.toggle('spin', !!(h && h.testing));
    f.append(chk);
    if (showDispatch()) f.append(dispatchBtn(a));
    f.append(btn('✎', 'Rename', '', () => post('rename', a.email)));
    f.append(btn('🗑', 'Remove from the list (does not sign the Google account out)', 'danger', () => post('remove', a.email)));
    node.append(f);
    return node;
  }

  function renderSummary(accounts) {
    const usable = accounts.filter((a) => a.dispatch);
    const working = accounts.filter((a) => a.health && a.health.ok);
    summary.replaceChildren(
      ...[[accounts.length, 'Accounts'], ...(showDispatch() ? [[usable.length, 'Dispatchable']] : []), [working.length, 'Tested OK']].map(([n, l]) => {
        const s = el('div', 'stat');
        s.append(el('div', 'num', String(n)), el('div', 'lbl', l));
        return s;
      }));
  }

  function render() {
    if (!state) return;
    const accounts = state.accounts.slice().sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      const ta = tierRank(a), tb = tierRank(b);
      if (ta !== tb) return ta - tb;
      if (showDispatch() && a.dispatch !== b.dispatch) return a.dispatch ? -1 : 1;
      const now = Date.now();
      const ad7 = geminiWindow(a.quota, 'weekly', now), bd7 = geminiWindow(b.quota, 'weekly', now);
      const ah5 = geminiWindow(a.quota, '5h', now), bh5 = geminiWindow(b.quota, '5h', now);
      return (bd7 ? bd7.remaining : -1) - (ad7 ? ad7.remaining : -1)
        || (bh5 ? bh5.remaining : -1) - (ah5 ? ah5.remaining : -1)
        || a.label.localeCompare(b.label);
    });
    renderSummary(accounts);
    list.replaceChildren(...accounts.map(card));
    empty.hidden = accounts.length > 0;
    if (state.unsaved) { hint.textContent = `${state.unsaved} signed in but not saved`; hint.hidden = false; } else hint.hidden = true;
    const refresh = document.querySelector('[data-action="checkAll"]');
    const anyTesting = state.accounts.some((a) => a.health && a.health.testing);
    const busy = !!(state.checkingAll || state.quotaBusy || state.othersBusy || anyTesting);
    refresh.classList.toggle('spin', busy);
    refresh.disabled = busy;
    const prog = state.checkProgress;
    const label = prog && prog.total > 0 ? ` Checking ${prog.done}/${prog.total}` : busy ? ' Checking…' : ' Check all';
    refresh.replaceChildren(el('span', null, '↻'), document.createTextNode(label));
    const add = document.querySelector('[data-action="addAccount"]');
    add.disabled = !!state.switching;
    add.textContent = state.adding ? 'Cancel' : '＋ Add account';
    add.classList.toggle('cancel', !!state.adding);
    const liveMins = typeof state.liveRefreshMinutes === 'number' ? state.liveRefreshMinutes : 5;
    const allMins = typeof state.refreshMinutes === 'number' ? state.refreshMinutes : 15;
    const parts = [];
    if (liveMins > 0) parts.push(`active ${liveMins}m`);
    if (allMins > 0) parts.push(`all ${allMins}m`);
    foot.textContent = parts.length ? `Auto-refresh: ${parts.join(' · ')}` : 'Auto-refresh: off';
    foot.title = parts.length
      ? 'Runs only while this window is focused; also refreshes when opening the panel or after a quota window resets.'
      : 'Automatic refresh is disabled in settings.';
  }

  document.querySelectorAll('.toolbar [data-action]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.action === 'addAccount' && state && state.adding) return post('cancelAdd');
    if (b.dataset.action === 'checkAll') {
      b.disabled = true;
      b.classList.add('spin');
      b.replaceChildren(el('span', null, '↻'), document.createTextNode(' Checking…'));
    }
    post(b.dataset.action);
  }));
  window.addEventListener('message', (e) => { if (e.data && e.data.type === 'state') { state = e.data.state; render(); } });
  setInterval(render, 30000);
  post('ready');
})();
