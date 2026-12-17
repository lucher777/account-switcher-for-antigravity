# Changelog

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
