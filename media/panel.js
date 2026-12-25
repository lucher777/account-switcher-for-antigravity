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

  /** "3h 33m", "2d 7h", "12m". */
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
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
  }
  const severity = (free) => (free === null || free === undefined ? 'unknown' : free <= 0 ? 'out' : free <= 0.2 ? 'low' : 'ok');
  const usedPctOf = (remaining) => (remaining <= 0 ? 100 : Math.min(99, Math.round((1 - remaining) * 100)));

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

  /** Clean single-character monogram from label or email. */
  function monogramOf(label, email) {
    const src = String(label || email || '?').trim();
    const m = /[A-Za-z0-9]/.exec(src);
    return m ? m[0].toUpperCase() : '?';
  }

  /** Short label for an error coming from Google / token refresh. */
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
  const effectiveRem = (r, now = Date.now()) => (r.reset && new Date(r.reset).getTime() <= now ? 1 : r.remaining);

  /** Pick a specific Gemini window ('weekly' or '5h') with expiry applied. */
  function geminiWindow(q, kind, now = Date.now()) {
    if (!q) return null;
    const hit = windowRows(q).find((r) => r.grp === 'Gemini' && r.kind === kind);
    return hit ? { ...hit, remaining: effectiveRem(hit, now) } : null;
  }

  // Headline quota strictly prioritizes Gemini 7d (weekly), falling back only to Gemini 5h if 7d is absent.
  function headlineOf(q, now = Date.now()) {
    const d7 = geminiWindow(q, 'weekly', now);
    if (d7) return { remaining: d7.remaining, unit: '7d used', label: 'Gemini 7d' };
    const h5 = geminiWindow(q, '5h', now);
    if (h5) return { remaining: h5.remaining, unit: '5h used', label: 'Gemini 5h' };
    return null;
  }

  /** "today 18:30" / "tomorrow 05:00" / "Oct 13 17:23" */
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

  /** CSP-safe SVG helper (presentation attributes only). */
  const SVGNS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs, kids) {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v));
    for (const c of kids || []) n.append(c);
    return n;
  }

  /** Crisp 13px outline icons for toolbar and card actions. */
  function uiIcon(name, size = 13) {
    const base = { viewBox: '0 0 16 16', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.65, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
    if (name === 'plus') return svg('svg', { ...base, 'stroke-width': 1.8 }, [svg('path', { d: 'M8 3.2v9.6M3.2 8h9.6' })]);
    if (name === 'x') return svg('svg', { ...base, 'stroke-width': 1.8 }, [svg('path', { d: 'M4 4l8 8M12 4l-8 8' })]);
    if (name === 'refresh') return svg('svg', base, [svg('path', { d: 'M13 8a5 5 0 1 1-1.3-3.35' }), svg('path', { d: 'M13 2.5v2.7h-2.7' })]);
    if (name === 'edit') return svg('svg', base, [svg('path', { d: 'M11.2 2.4l2.4 2.4-7.9 7.9H3.3v-2.4z' }), svg('path', { d: 'M9.7 3.9l2.4 2.4' })]);
    if (name === 'trash') return svg('svg', base, [svg('path', { d: 'M3 4.5h10M6 4.5V3h4v1.5M5 4.5l.5 8.5h5l.5-8.5' })]);
    if (name === 'save') return svg('svg', base, [svg('path', { d: 'M3.5 2.5h7l2 2v9h-9z' }), svg('path', { d: 'M5.5 2.5v3.5h4.5V2.5M5.5 13.5V9.5h5v4' })]);
    if (name === 'check') return svg('svg', { ...base, 'stroke-width': 2 }, [svg('path', { d: 'M3.5 8.2l3 3 6-6.2' })]);
    if (name === 'zap') return svg('svg', base, [svg('path', { d: 'M9 2L4.2 8.8H8L7 14l4.8-6.8H8z' })]);
    return svg('svg', base);
  }

  let gid = 0;
  function modelIcon(g) {
    const root = svg('svg', { viewBox: '0 0 24 24', width: 13, height: 13, class: 'micon', 'aria-hidden': 'true' });
    if (g === 'Gemini') {
      const id = `gm${++gid}`;
      root.append(svg('defs', {}, [svg('linearGradient', { id, x1: 0, y1: 0, x2: 1, y2: 1 }, [
        svg('stop', { offset: '0', 'stop-color': '#4285f4' }),
        svg('stop', { offset: '.55', 'stop-color': '#8b7ae6' }),
        svg('stop', { offset: '1', 'stop-color': '#d96570' })])]));
      root.append(svg('path', { d: 'M12 1.5C12 7.3 16.7 12 22.5 12 16.7 12 12 16.7 12 22.5 12 16.7 7.3 12 1.5 12 7.3 12 12 7.3 12 1.5Z', fill: `url(#${id})` }));
    } else {
      const rays = [9.5, 7.5, 10, 8, 9, 7, 10, 8.5, 9.5, 7.5, 9, 8];
      rays.forEach((len, i) => {
        const a = (i / rays.length) * Math.PI * 2 + 0.2;
        const x = 12 + Math.cos(a) * len, y = 12 + Math.sin(a) * len;
        root.append(svg('line', { x1: 12, y1: 12, x2: x.toFixed(2), y2: y.toFixed(2), stroke: '#d97757', 'stroke-width': 2.5, 'stroke-linecap': 'round' }));
      });
    }
    return root;
  }

  /** One hairline quota line: [5h] [bar] 35% 4h12m */
  function row(r) {
    const li = el('li', 'row');
    const label = r.kind === '5h' ? '5h' : r.kind === 'weekly' ? '7d' : r.kind;
    li.append(el('span', `win ${r.kind === '5h' ? 'h5' : r.kind === 'weekly' ? 'd7' : 'other'}`, label));
    const expired = r.reset && new Date(r.reset).getTime() <= Date.now();
    const remaining = expired ? 1 : r.remaining;
    const used = usedPctOf(remaining);
    const bar = el('div', `bar ${severity(remaining)}`);
    const fill = el('span');
    fill.style.width = `${Math.min(100, Math.max(used > 0 ? 2 : 0, used))}%`;
    bar.append(fill);
    li.append(bar);
    li.append(el('span', remaining <= 0 ? 'val out' : 'val', remaining <= 0 ? 'out' : `${used}%`));
    const t = el('span', 'reset');
    if (r.reset) {
      t.dataset.resetIso = r.reset;
      t.dataset.expired = expired ? '1' : '0';
      t.dataset.grp = r.grp;
      t.dataset.label = label;
      t.dataset.used = String(used);
      if (expired) { t.textContent = 'reset'; t.classList.add('stale'); t.title = 'Window has reset; click refresh'; }
      else { t.textContent = short(r.reset); t.title = `Resets in ${until(r.reset)} · ${clock(r.reset)}`; }
    }
    li.append(t);
    li.title = `${r.grp} ${label}: ${used}% used${t.title ? ' · ' + t.title : ''}`;
    return li;
  }

  /** Rows grouped cleanly by Gemini / Claude with hairline separators. */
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
    b.type = 'button';
    b.append(el('span', null, label));
    b.title = title;
    b.disabled = !!disabled;
    b.addEventListener('click', onClick);
    return b;
  }

  function iconBtn(iconName, title, cls, onClick, disabled) {
    const b = el('button', `icon-btn ${cls || ''}`.trim());
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.disabled = !!disabled;
    const ico = el('span', 'ico');
    ico.append(uiIcon(iconName, 13));
    b.append(ico);
    b.addEventListener('click', onClick);
    return b;
  }

  // Dispatch on/off is controlled by the agyAccounts.showDispatch setting (default false).
  const showDispatch = () => !!(state && state.showDispatch);

  function dispatchBtn(a) {
    const on = !!a.dispatch;
    const b = el('button', `dispatch ${on ? 'on' : 'off'}`);
    b.type = 'button';
    b.setAttribute('role', 'switch');
    b.setAttribute('aria-checked', String(on));
    b.title = on ? 'Included in dispatch (click to exclude)' : 'Excluded from dispatch (click to include)';
    const sw = el('span', 'sw');
    sw.setAttribute('aria-hidden', 'true');
    sw.append(el('span', 'thumb'));
    b.append(sw, el('span', null, 'Dispatch'));
    b.addEventListener('click', () => post('toggleDispatch', a.email));
    return b;
  }

  const LEGACY = { '需验证账号': 'Verification needed', '地区不可用': 'Region unavailable', '未登录': 'Not signed in', '没有运行记录': 'No run log' };

  function card(a) {
    const switching = state.switching === a.email;
    const node = el('article', `account${a.active ? ' active' : ''}${showDispatch() && !a.dispatch ? ' paused' : ''}${switching ? ' switching' : ''}`);
    const q = a.quota;
    const headline = headlineOf(q);

    const head = el('div', 'head');
    const avatar = el('div', 'avatar', monogramOf(a.label, a.email));
    avatar.setAttribute('aria-hidden', 'true');
    if (a.active) avatar.append(el('span', 'live-dot'));
    head.append(avatar);

    const who = el('div', 'who');
    const name = el('div', 'name', a.label);
    name.title = a.email;
    who.append(name);

    const tags = el('div', 'tags');
    if (a.active) tags.append(el('span', 'tag live', 'Active'));
    if (showDispatch() && !a.dispatch) tags.append(el('span', 'tag paused', 'No dispatch'));
    const h = a.health && LEGACY[a.health.reason] ? { ...a.health, reason: LEGACY[a.health.reason] } : a.health;
    const waking = !!(h && h.waking);
    if (waking) tags.append(el('span', 'tag waking', 'Waking…'));
    else if (h && h.testing) tags.append(el('span', 'tag testing', 'Checking…'));
    else if (h && h.ok) tags.append(el('span', 'tag okh', 'OK'));
    else if (h && h.reason) tags.append(el('span', 'tag err', h.reason));
    const err = q && q.summaryError && !(h && h.reason) ? shortError(q.summaryError) : '';
    if (err) tags.append(el('span', 'tag err', err));
    const plan = planLabel(q && q.tier);
    if (plan) {
      const tierCls = plan === 'Ultra' ? 'tag tier ultra' : plan === 'Pro' ? 'tag tier pro' : plan === 'Pro Trial' ? 'tag tier trial' : 'tag tier';
      tags.append(el('span', tierCls, plan));
    }
    if (tags.childNodes.length) who.append(tags);
    head.append(who);

    const big = el('div', 'big');
    if (headline) {
      const usedPct = usedPctOf(headline.remaining);
      big.append(el('div', `pct ${severity(headline.remaining)}`, `${usedPct}%`));
      big.append(el('div', 'unit', headline.unit));
      big.title = `${headline.label}: ${usedPct}% used`;
    } else {
      big.append(el('div', 'pct unknown', '—'));
    }
    head.append(big);
    node.append(head);

    const rows = q ? windowRows(q) : [];
    if (!rows.length && q && q.summaryError) {
      node.append(el('div', 'errdetail', String(q.summaryError)));
    }
    if (rows.length) {
      node.append(groups(rows));
    }

    const f = el('div', 'foot');
    const left = el('div', 'foot-left');
    const activeRefreshing = !!(a.active && state.quotaBusy);
    const cardBusy = !!(activeRefreshing || waking || (h && h.testing));
    const when = switching ? 'Switching…' : waking ? 'Waking…' : activeRefreshing ? 'Refreshing…' : q && q.fetchedAt ? ago(q.fetchedAt) : '';
    const whenEl = el('span', 'when', when);
    if (!switching && !waking && !activeRefreshing && q && q.fetchedAt) whenEl.dataset.fetchedAt = String(q.fetchedAt);
    left.append(whenEl);
    if (showDispatch()) {
      const sep = el('span', 'foot-sep');
      sep.setAttribute('aria-hidden', 'true');
      left.append(sep, dispatchBtn(a));
    }

    const actions = el('div', 'foot-actions');
    const chk = iconBtn('refresh', 'Refresh this account\'s quota, plan tier, and status (uses no model quota)', 'refresh', () => post('check', a.email), cardBusy);
    chk.classList.toggle('spin', cardBusy);
    actions.append(chk);
    actions.append(iconBtn('edit', 'Rename account', '', () => post('rename', a.email)));
    actions.append(iconBtn('trash', 'Remove from list (does not sign out)', 'danger', () => post('remove', a.email)));
    if (h && h.verifyUrl && h.reason === 'Verification needed') {
      actions.append(btn('Verify', 'Open Google\'s verification page for this account, then click refresh', 'verify', () => post('verify', a.email)));
    }
    if (!a.active) {
      actions.append(btn('Use', 'Switch the account agy uses in the editor', 'use', () => post('switch', a.email), !!state.switching));
    }
    f.append(left, actions);
    node.append(f);
    return node;
  }

  function renderSummary(accounts) {
    const total = accounts.length;
    if (!total) {
      summary.hidden = true;
      summary.replaceChildren();
      return;
    }
    summary.hidden = false;
    const usable = accounts.filter((a) => a.dispatch).length;
    const working = accounts.filter((a) => a.health && a.health.ok).length;
    const hasErr = accounts.some((a) => a.health && !a.health.ok && a.health.reason);
    const healthCls = working === total ? 'ok' : working === 0 && hasErr ? 'out' : hasErr || working < total ? 'warn' : '';

    const left = el('span', healthCls ? `sum-item ${healthCls}` : 'sum-item');
    left.title = `${working} of ${total} accounts healthy`;
    const dot = el('span', 'sum-dot');
    dot.setAttribute('aria-hidden', 'true');
    left.append(dot, el('span', 'sum-num', `${working}/${total}`), el('span', null, 'healthy'));

    const right = el('span', showDispatch() ? 'sum-item sum-dispatch' : 'sum-item');
    if (showDispatch()) {
      right.title = `${usable} of ${total} accounts enabled for dispatch`;
      right.append(el('span', 'sum-num', `${usable}/${total}`), el('span', null, 'dispatch'));
    } else {
      right.title = `${total} saved ${total === 1 ? 'account' : 'accounts'}`;
      right.append(el('span', 'sum-num', String(total)), el('span', null, total === 1 ? 'account' : 'accounts'));
    }
    summary.replaceChildren(left, right);
  }

  function setToolbarButton(button, iconName, text) {
    const ico = el('span', 'ico');
    ico.append(uiIcon(iconName, 13));
    button.replaceChildren(ico, document.createTextNode(text));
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

    const activeCards = accounts.filter((a) => a.active).map(card);
    const otherCards = accounts.filter((a) => !a.active).map(card);
    const nodes = [];
    nodes.push(...activeCards);
    if (activeCards.length && otherCards.length) nodes.push(el('div', 'section-lbl', 'Other accounts'));
    nodes.push(...otherCards);
    list.replaceChildren(...nodes);

    empty.hidden = accounts.length > 0;

    if (state.unsaved) {
      const txt = el('span', 'hint-text', `${state.unsaved} is signed in but not saved`);
      txt.title = state.unsaved;
      const saveBtn = el('button', 'hint-btn', 'Save');
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', () => post('saveCurrent'));
      hint.replaceChildren(txt, saveBtn);
      hint.hidden = false;
    } else {
      hint.hidden = true;
    }

    const wakeBtn = document.querySelector('[data-action="wakeAll"]');
    const wakeBusy = !!state.wakingAll;
    if (wakeBtn) {
      wakeBtn.disabled = !!(wakeBusy || state.checkingAll || state.switching || state.adding);
      wakeBtn.classList.toggle('active-busy', wakeBusy);
      const wp = state.wakeProgress;
      const wakeLabel = wakeBusy && wp && wp.total > 0 ? `Waking ${wp.done}/${wp.total}` : wakeBusy ? 'Waking…' : 'Wake';
      setToolbarButton(wakeBtn, 'zap', wakeLabel);
    }

    const refresh = document.querySelector('[data-action="checkAll"]');
    const busy = !!state.checkingAll;
    refresh.classList.toggle('spin', busy);
    refresh.disabled = !!(busy || wakeBusy);
    const prog = state.checkProgress;
    const label = busy && prog && prog.total > 0 ? `Checking ${prog.done}/${prog.total}` : busy ? 'Checking…' : 'Check';
    setToolbarButton(refresh, 'refresh', label);

    const add = document.querySelector('[data-action="addAccount"]');
    add.disabled = !!state.switching;
    add.classList.toggle('cancel', !!state.adding);
    setToolbarButton(add, state.adding ? 'x' : 'plus', state.adding ? 'Cancel' : 'Add');

    const liveMins = typeof state.liveRefreshMinutes === 'number' ? state.liveRefreshMinutes : 5;
    const allMins = typeof state.refreshMinutes === 'number' ? state.refreshMinutes : 15;
    const parts = [];
    if (liveMins > 0) parts.push(`active ${liveMins}m`);
    if (allMins > 0) parts.push(`all ${allMins}m`);
    foot.textContent = parts.length ? `Auto-refresh: ${parts.join(' / ')}` : 'Auto-refresh: off';
    foot.title = parts.length
      ? 'Runs only while this window is focused; also refreshes when opening the panel or after a quota window resets.'
      : 'Automatic refresh is disabled in settings.';
  }

  function tickTimes() {
    if (!state) return;
    const now = Date.now();
    document.querySelectorAll('.when[data-fetched-at]').forEach((n) => {
      const ts = Number(n.dataset.fetchedAt);
      if (ts > 0) n.textContent = ago(ts);
    });
    let needsFullRender = false;
    document.querySelectorAll('.reset[data-reset-iso]').forEach((n) => {
      const iso = n.dataset.resetIso;
      if (!iso) return;
      if (n.dataset.expired === '0' && Date.parse(iso) <= now) {
        needsFullRender = true;
        return;
      }
      if (n.dataset.expired === '0') {
        n.textContent = short(iso);
        n.title = `Resets in ${until(iso)} · ${clock(iso)}`;
        if (n.parentElement) {
          n.parentElement.title = `${n.dataset.grp} ${n.dataset.label}: ${n.dataset.used}% used · ${n.title}`;
        }
      }
    });
    if (needsFullRender) render();
  }

  document.querySelectorAll('.toolbar [data-action]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.action === 'addAccount' && state && state.adding) return post('cancelAdd');
    if (b.dataset.action === 'wakeAll') {
      if (b.disabled) return;
      b.disabled = true;
      b.classList.add('active-busy');
      setToolbarButton(b, 'zap', 'Waking…');
    }
    if (b.dataset.action === 'checkAll') {
      if (b.disabled) return;
      b.disabled = true;
      b.classList.add('spin');
      setToolbarButton(b, 'refresh', 'Checking…');
    }
    post(b.dataset.action);
  }));
  window.addEventListener('message', (e) => { if (e.data && e.data.type === 'state') { state = e.data.state; render(); } });
  setInterval(tickTimes, 30000);
  post('ready');
})();
