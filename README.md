# Account Switcher for Antigravity

[English](#english) · [中文](#中文说明)

---

## English

Save several Google Antigravity (agy) accounts on Windows, switch between them in one click, and see the Gemini / Claude quota of each account in the sidebar.

> Unofficial community extension. Not affiliated with, endorsed by or supported by Google.

### Features

**1. Save and switch accounts**
- The account you are signed in with is saved automatically (can be turned off). Click **＋ Add account** at the top of the panel to add another account: Google sign-in opens in your browser, and the account is saved once you finish.
- Click **Use** on an account card, or the account name in the status bar, to switch the account agy uses in the editor. Only this window's agy backend is restarted; VS Code itself keeps running.
- Credentials stay on your machine, encrypted with Windows DPAPI for your Windows user. Nothing is uploaded anywhere.

**2. Quota panel**
- One card per account, with the limits split into two framed groups, each with its own icon:
  - **Gemini**: 5-hour window and 7-day window;
  - **Claude**: 5-hour window and 7-day window.
- One line per window: progress bar, percentage used, and time until reset (e.g. `4h12m`, `5d3h`). Hover to see the exact reset time.
- Bars are colour-coded: green = plenty left, amber = running low, red = used up. When a window has passed its reset time, the row shows `reset`.
- The large number in the card's corner always tracks the **Gemini 7d (weekly)** usage percentage (falling back to Gemini 5h only if no weekly window exists), and same-tier accounts sort by Gemini 7d remaining quota first. Claude windows stay visible below for reference without overriding the corner headline or account order.
- Quota is refreshed directly from Google Code Assist for **all** accounts (cloud-first for the active account with fast local `agy` fallback, reusing the live token), so you can compare remaining Gemini / Claude quota across all accounts side by side.

**3. Account health check**
- Click **↻** on a card, or **↻ Check all** at the top: refreshes every account's quota, subscription plan (**Ultra** / **Pro** / **Pro Trial** / **Starter**), and account eligibility concurrently via Google's API (typically 2–5 seconds for all accounts, zero model quota consumed).
- Results appear as tags: **✓ OK**, **Verification needed** (with a **Verify** button that opens Google's verification page), **Region unavailable**, **Sign in again**, and so on.

**4. Automatic refresh**
- Focus-aware auto-refresh: while the window is focused, the **active** account refreshes every **5 minutes** (`agyAccounts.liveRefreshMinutes`) and **all accounts** refresh every **15 minutes** (`agyAccounts.refreshMinutes`), avoiding duplicate traffic across multiple windows or idle sessions.
- Event-triggered refresh: returning to the window or opening the Accounts panel automatically refreshes stale readings (active >60s, others >5m), and a single account refreshes automatically right after any of its quota windows crosses its reset time.
- The active account's sign-in token is renewed in the background ahead of expiry so command-line `agy` stays signed in.

**5. Dispatch toggle (for automation & multi-account scripts)**
- **What it does**: Marks whether an account is allowed to be picked by external automation or batch-dispatch scripts. Turning **Dispatch** off on a card does **not** remove or sign out the account—you can still use it manually in the editor, while keeping automated jobs off your primary or reserved accounts.
- **How to enable & use**:
  1. Open VS Code Settings (`Ctrl+,`), search `agyAccounts.showDispatch`, and enable it (off by default). Optionally set `agyAccounts.statusFile` to a JSON path if your script also needs live quota/health readings.
  2. Each card now shows a **Dispatch** toggle button at the bottom, and the summary bar adds a **Dispatchable** count. Click the toggle to include (**✓ Dispatch**) or exclude (**No dispatch**) an account; excluded cards dim and sort below enabled ones within the same plan tier.
  3. Toggling immediately updates `"dispatch": true | false` for that account in `%LOCALAPPDATA%\agy-accounts\index.json` (and mirrors it into `agyAccounts.statusFile` whenever configured).
  4. In your external script, filter accounts where `dispatch` is `true` (and optionally `health.ok` is `true` with enough `remaining` quota), then launch `agy` inside that account's isolated `home` directory (`USERPROFILE` & `HOME` set to `home`, plus `SSH_CONNECTION="127.0.0.1 0 127.0.0.1 0"`, or run `Invoke-Expression (& "<extension>\tools\agy-use.ps1" -EnvOf <email>)` in PowerShell) so multiple accounts can run in parallel without disturbing the editor's active account.

  Example snippet of the token-free JSON written to `agyAccounts.statusFile`:
  ```json
  {
    "updatedAt": "2026-12-08T03:00:00.000Z",
    "accounts": [
      {
        "email": "user@example.com",
        "dispatch": true,
        "home": "C:\\Users\\<you>\\AppData\\Local\\agy-accounts\\homes\\user@example.com",
        "tier": "Google AI Pro",
        "health": { "ok": true, "reason": null },
        "minRemaining": 0.85,
        "windows": [
          { "window": "5h", "group": "Gemini Models", "remaining": 0.85, "resetTime": "..." }
        ]
      }
    ]
  }
  ```

**6. Wake all accounts (start quota timers)**
- Quota windows (5h / 7d) only start counting down after an account sends a message. Click **Wake** in the top toolbar (or run **Account Switcher: Wake all accounts (start quota timers)**) to silently send a minimal 1-word prompt (`Reply with one word: ok`) to every saved account inside its isolated `homes\<email>` environment.
- Runs with 3-way concurrency and live `Waking X/Y` progress, pre-refreshes expiring tokens and copies `settings.json` / `trustedFolders.json` when missing, then automatically refreshes each account's quota from Google Code Assist. Configure the lightweight model via `agyAccounts.wakeModel` (default `gemini-4-hydrogen-low`).

### Getting started

1. Click the extension icon in the Activity Bar to open the **Accounts** panel.
2. The signed-in account appears automatically; click **＋ Add account** to add more.
3. **Use** switches accounts; **↻** checks one account (quota + test).
4. Each card also has **✎ Rename** and **🗑 Remove** (removes it from the list only; it does not sign the Google account out).

### Settings

| Setting | Default | Description |
|---|---|---|
| `agyAccounts.afterSwitch` | `restartBackend` | After switching: `restartBackend` restarts only this window's agy backend; `reloadWindow` reloads the window; `none` only writes the credential. |
| `agyAccounts.autoSaveLive` | `true` | Automatically save the signed-in account if it is not saved yet. |
| `agyAccounts.liveRefreshMinutes` | `5` | Refresh the active account's quota every N minutes while this window is focused; `0` turns it off. |
| `agyAccounts.refreshMinutes` | `15` | Refresh the quota of all accounts every N minutes while this window is focused; `0` turns it off. |
| `agyAccounts.loginMethod` | `terminal` | How new accounts sign in; keep the default unless troubleshooting. |
| `agyAccounts.statusFile` | empty (off) | Optional path of a token-free JSON snapshot of every account's quota, for your own scripts. |
| `agyAccounts.showDispatch` | `false` | Show a Dispatch toggle on each account card (updates `dispatch` in `index.json` for external scripts). |
| `agyAccounts.wakeModel` | `gemini-4-hydrogen-low` | Lightweight model used by **Wake** (`agyAccounts.wakeAll`) to send a 1-word prompt and start each account's quota timer. |

### Commands

Type `Account Switcher` in the Command Palette (`Ctrl+Shift+P`): save current account, switch account, add account, refresh, wake all accounts, show log.

### Requirements

- Windows 10 / 11 with the Antigravity command line (`agy`, installed at `%USERPROFILE%\.gemini\bin\agy.exe`) able to sign in.
- VS Code 1.85 or later (or an editor based on it).

### How it works and what to know

- **Switching** writes the chosen account's saved credential into the Windows Credential Manager entry that agy reads, then restarts this window's agy backend.
- **Adding an account** runs the bundled `tools/agy-use.ps1 -Add`, which uses agy's own sign-in in a separate, isolated home folder (`%LOCALAPPDATA%\agy-accounts\homes\<email>`), so your current account is not touched.
- **Health check** queries Google Code Assist (`loadCodeAssist` + `retrieveUserQuotaSummary`) concurrently with each saved account's own OAuth token to refresh quota windows, subscription tier, and verification/eligibility status without consuming model quota.
- Account data is stored in `%LOCALAPPDATA%\agy-accounts\`. Removing the extension does not delete it; delete the folder yourself if you want it gone.
- This extension relies on how agy stores credentials and reports quota locally. These are not public interfaces; a future agy update may change them and break parts of the extension.
- Please follow Google's and Antigravity's terms of service. Use only accounts that belong to you, and do not use this extension to get around usage limits.
- Provided "as is" under the MIT License, without warranty. If something goes wrong, run **Account Switcher: Show log** first.

---

## 中文说明

在 Windows 上保存多个 Google Antigravity（agy）账号，一键切换，并在侧边栏查看各账号的 Gemini / Claude 额度。

> 非官方社区插件，与 Google 无关联，未获 Google 认可或支持。

### 主要功能

**1. 账号保存与切换**
- 当前登录的账号会自动保存（可在设置里关闭）；点面板顶部的 **＋ Add account** 可添加新账号：浏览器会打开 Google 登录页，登录完成后自动保存。
- 点击账号卡片上的 **Use**，或点状态栏上的账号名，即可切换编辑器里 agy 使用的账号。切换后只重启本窗口的 agy 后台，不用重开 VS Code。
- 账号凭据只保存在本机，用当前 Windows 用户的 DPAPI 加密，不上传到任何地方。

**2. 额度面板**
- 每个账号一张卡片，按模型分成两组，各带图标和色框：
  - **Gemini**：5 小时窗口、7 天窗口；
  - **Claude**：5 小时窗口、7 天窗口。
- 每个窗口一行：进度条、已用百分比、距离重置的时间（如 `4h12m`、`5d3h`）；鼠标悬停可看完整的重置时刻。
- 进度条按剩余量变色：绿色充足、黄色偏少、红色用完。窗口已到重置时间时显示 `reset`。
- 卡片右上角的大数字固定显示 **Gemini 7d（周额度）已用百分比**（仅在没有周窗口时退回 Gemini 5h），同档位账号也优先按 Gemini 7d 剩余额度排序；下方的 Claude 进度条仅作明细展示，不再覆盖右上角主指标或影响排序。
- 额度面板同时展示所有已保存账号：**当前账号与其余账号**均优先直连 Google Code Assist 刷新（活动账号优先复用 live token，失败时快速回退本地 `agy`），方便横向对比每个号的 Gemini / Claude 剩余额度。

**3. 账号状态与额度检查**
- 点卡片上的 **↻**，或顶部的 **↻ Check all**：并发直连 Google 接口，一次性刷新所有账号的实时额度、最新套餐档位（**Ultra** / **Pro** / **Pro Trial** / **Starter**）和账号资格状态（10 个账号通常仅需 2–5 秒，**不消耗任何模型推理额度**）。
- 结果以标签显示：**✓ OK**（可用）、**Verification needed**（需验证账号，附 **Verify** 按钮直接打开对应账号的 Google 验证页）、**Region unavailable**（地区不可用）、**Sign in again**（登录已过期）等。

**4. 自动刷新**
- 分层准实时刷新（仅当前聚焦窗口执行，多开窗口不翻倍）：**当前活跃账号**默认每 **5 分钟**静默刷新（`agyAccounts.liveRefreshMinutes`），**全部账号**默认每 **15 分钟**并发刷新（`agyAccounts.refreshMinutes`）；修改设置即时生效，无需重启编辑器。
- 事件即时补刷：切回窗口或展开面板时若读数已过期（当前号 >60 秒、其他号 >5 分钟）自动补刷；任意账号的窗口刚跨过重置时间（`resetTime`）时自动延迟 5 秒单独补刷该号。
- 当前账号的登录令牌会在后台提前续期，命令行里的 `agy` 也能保持登录。

**5. Dispatch（派发开关，供自动化 / 多账号调度脚本使用）**
- **作用**：控制某个账号是否允许被外部自动化脚本或批量任务调度程序选用。关闭 **Dispatch** **不会**删除账号，也**不会**退出登录——你依然可以在编辑器里手动点击 **Use** 使用它，只是避免后台批处理任务占用你的主力号、预留号或暂不想自动跑任务的账号。
- **怎么开启和使用**：
  1. 打开 VS Code 设置（`Ctrl+,`），搜索并勾选 `agyAccounts.showDispatch`（默认关闭）。如果你的外部脚本还需要按剩余额度/健康状态自动选号，同时填写 `agyAccounts.statusFile` 指定一个 JSON 快照输出路径。
  2. 开启后，每张账号卡片底部会出现 **Dispatch** 开关按钮，顶部统计栏会多出 **Dispatchable**（可派发数）。点击开关即可切换加入（绿色 **✓ Dispatch**）或排除（灰色并标记 **No dispatch**，同档位下自动排到后面）。
  3. 切换开关会实时写入 `%LOCALAPPDATA%\agy-accounts\index.json` 中该账号的 `"dispatch": true / false`，若配置了 `agyAccounts.statusFile`，也会自动同步到该无令牌快照文件。
  4. 外部脚本只需读取 `statusFile`（或 `index.json`），筛出 `dispatch === true`（并可结合 `health.ok === true` 与 `windows` / `minRemaining` 剩余额度排序）的账号，再用该账号的隔离目录 `home` 启动命令行 `agy`（将环境变量 `USERPROFILE`、`HOME` 设为 `home` 且设置 `SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0`，或在 PowerShell 中执行 `Invoke-Expression (& "<插件目录>\tools\agy-use.ps1" -EnvOf <邮箱>)`），即可多账号并行执行且不影响编辑器当前登录账号。

  `agyAccounts.statusFile` 输出的无令牌 JSON 示例：
  ```json
  {
    "updatedAt": "2026-12-08T03:00:00.000Z",
    "accounts": [
      {
        "email": "user@example.com",
        "dispatch": true,
        "home": "C:\\Users\\<你的用户名>\\AppData\\Local\\agy-accounts\\homes\\user@example.com",
        "tier": "Google AI Pro",
        "health": { "ok": true, "reason": null },
        "minRemaining": 0.85,
        "windows": [
          { "window": "5h", "group": "Gemini Models", "remaining": 0.85, "resetTime": "..." }
        ]
      }
    ]
  }
  ```

**6. 一键唤醒全部账号（启动额度计时）**
- Google 额度窗口（5h / 7d）只有在账号发送过消息后才会开始计时。点击顶部工具栏 **Wake** 按钮（或运行命令 **Account Switcher: Wake all accounts (start quota timers)**），会在每个账号独立的 `homes\<邮箱>` 环境里静默发送一条极简消息（`Reply with one word: ok`），让所有账号的额度开始计时。
- 默认 3 路并发执行并实时显示 `Waking X/Y` 进度；发送前自动续期即将过期的令牌并补齐缺失的 `settings.json` / `trustedFolders.json`（不覆盖已有文件），完成后自动从 Google Code Assist 刷新每个账号的最新额度。可通过设置 `agyAccounts.wakeModel` 指定轻量模型（默认 `gemini-4-hydrogen-low`）。

### 使用方法

1. 在左侧活动栏点击插件图标，打开 **Accounts** 面板。
2. 已登录的账号会自动出现在列表里；点 **＋ Add account** 添加更多账号。
3. 点 **Use** 切换账号，点 **↻** 检查单个账号（刷新额度 + 测试）。
4. 卡片底部还有 **✎**（重命名）、**🗑**（从列表移除，不会退出 Google 账号）。

### 设置项

| 设置 | 默认值 | 说明 |
|---|---|---|
| `agyAccounts.afterSwitch` | `restartBackend` | 切换后做什么：`restartBackend` 只重启本窗口的 agy 后台；`reloadWindow` 重新加载窗口；`none` 只写入凭据。 |
| `agyAccounts.autoSaveLive` | `true` | 自动保存当前登录、但还没保存的账号。 |
| `agyAccounts.liveRefreshMinutes` | `5` | 仅当前窗口聚焦时，每隔 N 分钟静默刷新当前活跃账号额度；`0` 为关闭。 |
| `agyAccounts.refreshMinutes` | `15` | 仅当前窗口聚焦时，每隔 N 分钟并发刷新全部账号额度；`0` 为关闭。 |
| `agyAccounts.loginMethod` | `terminal` | 添加账号的登录方式，一般保持默认。 |
| `agyAccounts.statusFile` | 空（关闭） | 可选：把各账号额度（不含令牌）写成 JSON 文件，供自己的脚本读取。 |
| `agyAccounts.showDispatch` | `false` | 可选：在每张账号卡片底部显示 Dispatch 开关（同步更新 `index.json` 的 `dispatch` 字段）。 |
| `agyAccounts.wakeModel` | `gemini-4-hydrogen-low` | **Wake**（一键唤醒全部账号）使用的轻量模型，用于发送 1 个词的消息启动额度计时。 |

### 命令

在命令面板（`Ctrl+Shift+P`）里输入 `Account Switcher`：保存当前账号、切换账号、添加账号、刷新、一键唤醒全部账号、查看日志（Show log）。

### 运行要求

- Windows 10 / 11，已安装 Antigravity 命令行（`agy`，位于 `%USERPROFILE%\.gemini\bin\agy.exe`），能正常登录。
- VS Code 1.85 及以上（或基于它的编辑器）。

### 工作原理与注意事项

- **切换**：把所选账号保存的凭据写入 agy 读取的 Windows 凭据管理器条目，然后重启本窗口的 agy 后台。
- **添加账号**：运行插件自带的 `tools/agy-use.ps1 -Add`，在单独的隔离目录（`%LOCALAPPDATA%\agy-accounts\homes\<邮箱>`）里用 agy 自己的登录流程，不影响当前账号。
- **状态检查**：使用各账号自己的 OAuth 令牌并发请求 Google Code Assist（`loadCodeAssist` + `retrieveUserQuotaSummary`），刷新额度窗口、套餐档位及账号验证/资格状态，不消耗模型额度。
- 账号数据保存在 `%LOCALAPPDATA%\agy-accounts\`。卸载插件不会删除这些数据，如需清除请手动删除该文件夹。
- 插件依赖 agy 在本机保存凭据和报告额度的方式，这些都不是公开接口，agy 今后更新可能导致部分功能失效。
- 请遵守 Google 和 Antigravity 的服务条款：只使用属于你自己的账号，不要用本插件规避使用限制。
- 本插件按 MIT 许可证“按原样”提供，不作任何担保。出现问题时，先运行 **Account Switcher: Show log** 查看日志。
