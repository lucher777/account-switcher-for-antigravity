# Changelog

## 0.1.6

**Auto-refresh & reliability**
- Switched active-account quota refresh (`refreshQuota`) to Google Code Assist **cloud-first**, reusing the live credential token when fresher, supporting unsaved active accounts, and failing fast without retry sleeps when local `agy.exe --hub` exposes no separate HTTPS language-server port.
- Fixed the global **Check** button spinning continuously during background refreshes or single-card checks (it now tracks only explicit `checkAll` runs while active background refreshes spin the active card's own button), and fixed the 5-second `scheduleResetRefresh` ping-pong loop when an account has multiple expired reset timestamps (`Set` keyed by `email|resetTime`).
- Fixed multi-window races: merged newer `globalState` readings across windows while stripping transient `testing`/`waking` flags, added jitter + atomic `writeIfUnchanged` under the shared `Global\agy-credential-swap` mutex in `bridge.ps1`, switched all JSON/credential/status/cache writes (including `tools/agy-use.ps1`) to unique PID+random temp files with per-email write serialization, and added failure cooldown (`_lastActiveAttemptAt`) + per-email `cloudQuota` deduplication.
- Blocked `retrieveUserQuotaSummary` from falling back to `cloudcode-pa.googleapis.com` (prod) to prevent fake 0%-used Gemini readings on `daily-cloudcode-pa` 5xx or timeout (retries daily once on 5xx instead), added `syncHomeToken` for `homes\<email>` sync, fixed `addViaTerminal` cancellation/temp-file leaks & `/v3/signin/continue` parsing, preserved metadata in `Store.updateCredential` / `agy-use.ps1` `Save-Account`, added `removeAccount` cache/timer cleanup, and disposed all timers cleanly on deactivation.

**One-click Wake all (`Wake` / `agyAccounts.wakeAll`)**
- Added a **Wake** toolbar button and `agyAccounts.wakeAll` command that silently sends a minimal 1-word prompt (`Reply with one word: ok`) to every saved account inside its isolated `homes\<email>` environment so each account's quota timer (5h / 7d window) starts ticking immediately (quota windows only begin counting down after a message is sent).
- Runs with 3-way concurrency, live `Waking X/Y` progress and card `Waking…` badges, automatic token pre-refresh + config sync (`settings.json` / `trustedFolders.json`), configurable `agyAccounts.wakeModel` (default `gemini-4-hydrogen-low`), and automatic post-wake quota refresh from Google Code Assist.

**Antigravity icons & UI refresh**
- Redesigned `media/icon.svg` (crisp filled-path 24×24 Activity Bar & view icon, added `"icon"` to `views.agyAccounts`), `media/logo.svg`, and `media/logo.png` based on the official Google Antigravity levitating arch paired with twin switch arrows (`⇄`), updating `galleryBanner` to `#0b1020`.
- Upgraded the sidebar with an Antigravity aurora palette (`#3186FF` Electric Blue, Mint, Cyan, Iris Violet, Coral, Amber) and calibrated Dark/Light/High-Contrast support: prismatic active-card accent bar, distinct `Ultra` / `Pro` / `Pro Trial` badges, cyan `5h` and violet `7d` tags, gradient progress bars, single-line telemetry strip (`● X/Y healthy` + `X/Y dispatch`), borderless hairline quota rows, mini pill `Dispatch` switch (`role="switch"`), calm outlined `Use` button, non-zero `99%` cap, compact `+ Add` / icon-only `Save` / `Wake` / `Check` toolbar, crisp CSP-safe SVG icons, and in-place `tickTimes()`.

## 0.1.5

- Fixed the corner headline (`% 7d used`) and same-tier sorting to strictly prioritize **Gemini 7d (weekly)** quota instead of picking the lower-usage Claude pool; Claude bars remain visible below as detail without overriding the headline or order.
- Added focus-aware smart auto-refresh: active account refreshes every **5 minutes** (`agyAccounts.liveRefreshMinutes`) and all accounts refresh every **15 minutes** (`agyAccounts.refreshMinutes`) only while this window is focused (no multi-window duplication), plus automatic refresh on panel open, window focus, and right after a quota window passes its reset time. Changing refresh intervals now applies immediately without reloading VS Code.
- Unified the VS Code status bar and tooltip to display Gemini 7d used percentage (`7d XX%`) with reset-time expiry handling and clean `Gemini` / `Claude` grouped rows (filtering out raw model entries).
- Enriched `agyAccounts.statusFile` with explicit `gemini` / `claude` window summaries (`geminiWeeklyRemaining`, `gemini5hRemaining`) and Gemini-scoped `minRemaining`.

## 0.1.4

- Fixed the corner usage percentage (`% used`) and same-tier sorting: now computes each model group's peak usage (`Gemini` / `Claude`) first and takes the lowest among groups, so an account only reads `100% used` when every group is exhausted.

## 0.1.3

- Rebuilt **Check all** and per-card refresh to query Google Code Assist concurrently (5-way parallelism, 15s request timeouts, zero model quota consumed) with live `Checking X/Y` progress feedback.
- Fixed stale quota and plan caching for **Pro Trial** (2 Gemini windows) and **Starter / Free** (1 weekly Gemini window) accounts when no Claude/GPT group is returned.
- Distinguish **Pro Trial** from paid **Pro** in tier badges and sorting (`Ultra` → `Pro` → `Pro Trial` → `Starter`), and refresh tier + verification status (`Verification needed` with **Verify** link) on every check.
- Updated CLI test and sign-in helper (`tools/agy-use.ps1`) from retired `gemini-3.8-flash-low` to `gemini-4-hydrogen-low` and improved error parsing.
- Added full bilingual documentation for the **Dispatch** toggle (`agyAccounts.showDispatch`) and `agyAccounts.statusFile` automation workflow.

## 0.1.2

- Keep the active account pinned at the very top, ahead of subscription tier sorting (Ultra first, unsubscribed/free last).

## 0.1.1

- Sort Ultra accounts to the top and unsubscribed/free accounts to the bottom of the account list.

## 0.1.0

- Cloud quota refresh for all saved accounts (including inactive accounts) via each account's own token (`cloud.js` / `oauth.js`).
- Background token auto-refresh (`keepLiveFresh`) for the active account so CLI `agy` stays signed in.
- Added `agyAccounts.showDispatch` setting (default `false`) to optionally show a Dispatch toggle on account cards.
- Added `oauth` login method option alongside `terminal`, `agy`, and `agycode`.
- Footer accurately reflects the configured `agyAccounts.refreshMinutes` interval.

## 0.0.1

- First preview release: account saving and switching, quota panel for the active account, account health check.
