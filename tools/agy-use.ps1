<#
.SYNOPSIS
  agy（Google Antigravity CLI）多账号工具：每个账号一个独立环境，可并行使用。

.DESCRIPTION
  账号库（VS Code 插件 "Account Switcher for Antigravity" 与本脚本共用）：%LOCALAPPDATA%\agy-accounts\
    index.json              账号清单（无令牌）
    <邮箱>.cred             DPAPI（当前 Windows 用户）加密的凭据；用于切换 VS Code 编辑器里 agy 的当前账号
    homes\<邮箱>\            该账号自己的 agy 环境（用户目录）。令牌在
                            homes\<邮箱>\.gemini\antigravity-cli\antigravity-oauth-token

  原理：设置 SSH_CONNECTION 后，agy 不用 Windows 凭据管理器，而是用"用户目录"下的文件保存令牌。
  所以运行 agy 时把 USERPROFILE/HOME 指向某个账号的 homes 目录，就只会用那个账号，互不影响，可同时运行。
  （2026-10-07 实测：空目录 + SSH_CONNECTION 时 agy 要求重新登录，不读全局凭据。）

.EXAMPLE
  .\agy-use.ps1 -List                       # 列出账号
  .\agy-use.ps1 -Add                        # 在新的独立环境里登录一个账号（不影响任何现有账号）
  .\agy-use.ps1 -Env user@example.com # 打印在该账号环境里运行 agy 所需的环境变量（PowerShell 语句）
  .\agy-use.ps1 -Sync                       # 为库里每个账号补建独立环境（已存在的不动）
  .\agy-use.ps1 -Import <令牌文件>           # 把一个 antigravity-oauth-token 文件导入为账号
  .\agy-use.ps1 -Account <邮箱或标签>        # 把 VS Code 编辑器里 agy 的当前账号切换成它（写全局凭据）
  .\agy-use.ps1 -Current                    # 编辑器当前账号
#>
param(
    [string]$Account,
    [switch]$List,
    [switch]$Current,
    [switch]$Add,
    [switch]$Sync,
    [string]$Import,
    [string]$EnvOf,
    [string]$UrlFile,
    [int]$LockWaitSec = 60
)
$ErrorActionPreference = 'Stop'
$store = Join-Path $env:LOCALAPPDATA 'agy-accounts'
$homes = Join-Path $store 'homes'
$target = 'gemini:antigravity'
$agyExe = 'C:\Users\' + [Environment]::UserName + '\.gemini\bin\agy.exe'
if (-not (Test-Path $agyExe)) { $agyExe = Join-Path $env:USERPROFILE '.gemini\bin\agy.exe' }
Add-Type -AssemblyName System.Security

if (-not ([System.Management.Automation.PSTypeName]'AgyCredUse2').Type) {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class AgyCredUse2 {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDENTIAL {
        public int Flags; public int Type; public string TargetName; public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
        public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
    }
    [DllImport("Advapi32.dll", SetLastError = true, EntryPoint = "CredReadW", CharSet = CharSet.Unicode)]
    static extern bool CredRead(string target, int type, int reserved, out IntPtr cred);
    [DllImport("Advapi32.dll", SetLastError = true, EntryPoint = "CredWriteW", CharSet = CharSet.Unicode)]
    static extern bool CredWrite([In] ref CREDENTIAL cred, int flags);
    [DllImport("Advapi32.dll", SetLastError = true, EntryPoint = "CredFree")]
    static extern void CredFree(IntPtr buffer);
    public static string Read(string target) {
        IntPtr p;
        if (!CredRead(target, 1, 0, out p)) return null;
        try {
            CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
            byte[] b = new byte[c.CredentialBlobSize];
            Marshal.Copy(c.CredentialBlob, b, 0, b.Length);
            return c.UserName + "\n" + c.Persist + "\n" + Convert.ToBase64String(b);
        } finally { CredFree(p); }
    }
    public static bool Write(string target, string user, string b64, int persist) {
        byte[] b = Convert.FromBase64String(b64);
        IntPtr blob = Marshal.AllocHGlobal(b.Length);
        try {
            Marshal.Copy(b, 0, blob, b.Length);
            CREDENTIAL c = new CREDENTIAL();
            c.Type = 1; c.TargetName = target; c.UserName = user;
            c.CredentialBlobSize = b.Length; c.CredentialBlob = blob; c.Persist = persist;
            return CredWrite(ref c, 0);
        } finally { Marshal.FreeHGlobal(blob); }
    }
}
'@
}

# ---------------- account store ----------------
function Get-IndexObj {
    $f = Join-Path $store 'index.json'
    if (-not (Test-Path $f)) { New-Item -ItemType Directory -Force $store | Out-Null; return [pscustomobject]@{ version = 1; accounts = @(); dismissed = @() } }
    return (Get-Content -Raw -Encoding UTF8 $f | ConvertFrom-Json)
}
function Get-Index { return @((Get-IndexObj).accounts) }
function Save-Index($accounts) {
    $f = Join-Path $store 'index.json'
    $j = Get-IndexObj
    $j.accounts = @($accounts)
    if ($j.PSObject.Properties.Name -contains 'dismissed') { $j.dismissed = @($j.dismissed | Where-Object { $accounts.email -notcontains $_ }) }
    $tmp = "$f.$PID.$([Guid]::NewGuid().ToString('N').Substring(0,8)).tmp"
    [IO.File]::WriteAllText($tmp, ($j | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
    try { Move-Item -Force $tmp $f } finally { if (Test-Path $tmp) { Remove-Item -Force $tmp -ErrorAction SilentlyContinue } }
}
function CredFile([string]$email) { Join-Path $store ([uri]::EscapeDataString($email) + '.cred') }
function HomeOf([string]$email) { Join-Path $homes $email }
function TokenFileOf([string]$homeDir) { Join-Path $homeDir '.gemini\antigravity-cli\antigravity-oauth-token' }
function Read-Record([string]$email) {
    $f = CredFile $email
    if (-not (Test-Path $f)) { return $null }
    $enc = [Convert]::FromBase64String((Get-Content -Raw $f).Trim())
    $dec = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, 'CurrentUser')
    return ([Text.Encoding]::UTF8.GetString($dec) | ConvertFrom-Json)
}
function Write-Record([string]$email, $rec) {
    $bytes = [Text.Encoding]::UTF8.GetBytes(($rec | ConvertTo-Json -Compress -Depth 6))
    $enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
    $f = CredFile $email
    $tmp = "$f.$PID.$([Guid]::NewGuid().ToString('N').Substring(0,8)).tmp"
    [IO.File]::WriteAllText($tmp, [Convert]::ToBase64String($enc))
    try { Move-Item -Force $tmp $f } finally { if (Test-Path $tmp) { Remove-Item -Force $tmp -ErrorAction SilentlyContinue } }
}
function Email-FromJson([string]$json) {
    try {
        $j = $json | ConvertFrom-Json
        # agy 2026-11 format: { token, auth_method, id_token_email, writer_id }
        if ($j.id_token_email) { return ([string]$j.id_token_email).ToLower() }
        $idt = $j.id_token
        if (-not $idt -and $j.token) { $idt = $j.token.id_token }
        if ($idt) {
            $p = $idt.Split('.')[1].Replace('-', '+').Replace('_', '/')
            while ($p.Length % 4) { $p += '=' }
            $e = ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($p)) | ConvertFrom-Json).email
            if ($e) { return $e.ToLower() }
        }
        if ($j.email) { return ([string]$j.email).ToLower() }
    } catch { }
    return $null
}
function Email-FromBlob([string]$b64) { try { return Email-FromJson ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))) } catch { return $null } }
# agy refuses a credential without auth_method ("unknown auth method"); fill it in.
function Normalize-Json([string]$json) {
    $j = $json | ConvertFrom-Json
    if (-not ($j.PSObject.Properties.Name -contains 'auth_method') -or -not $j.auth_method) { $j | Add-Member -Force NoteProperty auth_method 'consumer' }
    return ($j | ConvertTo-Json -Compress -Depth 6)
}
function Expiry-Of([string]$json) { try { return [DateTimeOffset]::Parse(($json | ConvertFrom-Json).token.expiry) } catch { return [DateTimeOffset]::MinValue } }
function Read-Live {
    $r = [AgyCredUse2]::Read($target)
    if ($null -eq $r) { return $null }
    $p = $r.Split("`n")
    return [pscustomobject]@{ userName = $p[0]; persist = [int]$p[1]; blobBase64 = $p[2]; email = (Email-FromBlob $p[2]) }
}
# Create homes\<email>\ with the token file if it does not exist yet (never overwrite: agy keeps it fresh).
function Ensure-Home([string]$email, [string]$json) {
    $h = HomeOf $email
    $tf = TokenFileOf $h
    if (Test-Path $tf) { return $false }
    New-Item -ItemType Directory -Force (Split-Path $tf) | Out-Null
    [IO.File]::WriteAllText($tf, (Normalize-Json $json), (New-Object Text.UTF8Encoding($false)))
    return $true
}
# Copy the user's agy settings (proxy, trusted folders) into an account home, without overwriting.
function Ensure-Config([string]$email) {
    $realGemini = Join-Path ('C:\Users\' + [Environment]::UserName) '.gemini'
    $dst = Join-Path (HomeOf $email) '.gemini'
    New-Item -ItemType Directory -Force $dst | Out-Null
    foreach ($f in 'settings.json', 'trustedFolders.json') {
        $src = Join-Path $realGemini $f
        if ((Test-Path $src) -and -not (Test-Path (Join-Path $dst $f))) { Copy-Item $src (Join-Path $dst $f) }
    }
}
# Save an account given agy's token JSON: .cred + index (+ home if missing).
function Save-Account([string]$json) {
    $email = Email-FromJson $json
    if (-not $email) { throw '令牌里没有邮箱（id_token 缺失）' }
    $norm = Normalize-Json $json
    $existing = Read-Record $email
    $rec = [pscustomobject]@{ userName = 'antigravity'; blobBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($norm)); persist = 2 }
    if ($existing) {
        foreach ($k in 'tier', 'tierAt', 'project') {
            if ($existing.PSObject.Properties.Name -contains $k -and $null -ne $existing.$k) {
                $rec | Add-Member -Force NoteProperty $k $existing.$k
            }
        }
    }
    Write-Record $email $rec
    $idx = @(Get-Index)
    $isNew = -not ($idx | Where-Object { $_.email -eq $email })
    if ($isNew) { $idx += [pscustomobject]@{ email = $email; label = $email; savedAt = [DateTimeOffset]::Now.ToUnixTimeMilliseconds() } }
    Save-Index $idx
    return [pscustomobject]@{ email = $email; isNew = $isNew }
}
function Resolve-Account([string]$name) {
    $idx = Get-Index
    $hit = @($idx | Where-Object { $_.email -ieq $name })
    if (-not $hit) { $hit = @($idx | Where-Object { $_.label -ieq $name }) }
    if ($hit.Count -ne 1) { throw "找不到唯一匹配的账号：$name（用 -List 查看）" }
    return $hit[0].email
}

# ---------------- commands ----------------
if ($List) {
    $live = Read-Live
    Get-Index | ForEach-Object {
        [pscustomobject]@{
            Editor = if ($live -and $live.email -eq $_.email) { '*' } else { '' }
            Email  = $_.email
            Label  = $_.label
            Home   = (Test-Path (TokenFileOf (HomeOf $_.email)))
            Dispatch = ($_.dispatch -ne $false)
        }
    } | Format-Table -AutoSize
    return
}

if ($Current) { $l = Read-Live; if ($l) { $l.email } else { '(未登录)' }; return }

if ($EnvOf) {
    $email = Resolve-Account $EnvOf
    $h = HomeOf $email
    if (-not (Test-Path (TokenFileOf $h))) { throw "$email 还没有独立环境，先运行 -Sync" }
    "`$env:USERPROFILE = '$h'; `$env:HOME = '$h'; `$env:SSH_CONNECTION = '127.0.0.1 0 127.0.0.1 0'"
    return
}

if ($Sync) {
    foreach ($a in Get-Index) {
        $rec = Read-Record $a.email
        if (-not $rec) { Write-Host "跳过 $($a.email)：没有凭据文件" -ForegroundColor Yellow; continue }
        $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$rec.blobBase64))
        Ensure-Config $a.email
        if (Ensure-Home $a.email $json) { Write-Host "已建立独立环境：$($a.email)" -ForegroundColor Green } else { Write-Host "已存在：$($a.email)" }
    }
    return
}

if ($Import) {
    $json = (Get-Content -Raw -Encoding UTF8 $Import).Trim()
    $r = Save-Account $json
    [void](Ensure-Home $r.email $json)
    Write-Host "$(if ($r.isNew) { '已添加' } else { '已更新' }) $($r.email)" -ForegroundColor Green
    return
}

if ($Add) {
    # Sign in inside a brand-new home; nothing global (Credential Manager, other accounts) is touched.
    if ($UrlFile) { try { Start-Transcript -Path "$UrlFile.log" -Force | Out-Null } catch { } }
    $result = $null
    trap {
        if ($UrlFile -and -not (Test-Path "$UrlFile.result")) { [IO.File]::WriteAllText("$UrlFile.result", (@{ ok = $false; error = "$($_.Exception.Message)" } | ConvertTo-Json -Compress)) }
        break
    }
    if (-not (Test-Path $agyExe)) { throw "找不到 agy：$agyExe" }
    $tmpHome = Join-Path $homes ('_new-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Force $tmpHome | Out-Null
    try {
        Write-Host "agy 会给出一个 Google 登录链接（只等 60 秒）。选择账号并同意后，把页面上的授权码粘贴到这里按回车。" -ForegroundColor Yellow
        $env:USERPROFILE = $tmpHome; $env:HOME = $tmpHome
        $env:SSH_CONNECTION = '127.0.0.1 0 127.0.0.1 0'
        $eapSaved = $ErrorActionPreference; $ErrorActionPreference = 'Continue'   # agy prints the prompt on stderr; must not abort
        & $agyExe -p 'Reply with the single word: ok' --model gemini-4-hydrogen-low --print-timeout 2m 2>&1 | ForEach-Object {
            $l = "$_"
            if ($UrlFile) {
                if ($l -match 'https://accounts\.google\.com/o/oauth2/\S+') { [IO.File]::WriteAllText($UrlFile, $Matches[0]) }
                elseif ($l -match 'https://accounts\.google\.com/(?:v3/)?signin/continue\S+') { [IO.File]::WriteAllText("$UrlFile.verify", $Matches[0]) }   # Google wants this account verified first
            }
            $l
        }
        $ErrorActionPreference = $eapSaved
        $tf = TokenFileOf $tmpHome
        if (-not (Test-Path $tf)) {
            Write-Host "`n没有登录成功（授权码错误或超过 60 秒）。没有添加任何账号。" -ForegroundColor Red
            $result = @{ ok = $false; error = 'sign-in did not complete' }
        } else {
            $json = (Get-Content -Raw -Encoding UTF8 $tf).Trim()
            $r = Save-Account $json
            $dest = HomeOf $r.email
            if (Test-Path $dest) {
                # account already had a home: just refresh its token file
                $destTf = TokenFileOf $dest
                New-Item -ItemType Directory -Force (Split-Path $destTf) | Out-Null
                [IO.File]::WriteAllText($destTf, (Normalize-Json $json), (New-Object Text.UTF8Encoding($false)))
            } else {
                Move-Item $tmpHome $dest
                $tmpHome = $null
            }
            Write-Host "`n$(if ($r.isNew) { '已添加' } else { '已更新' }) $($r.email)" -ForegroundColor Green
            Ensure-Config $r.email
            $result = @{ ok = $true; email = $r.email; isNew = $r.isNew }
        }
    } finally {
        if ($tmpHome -and (Test-Path $tmpHome)) { Remove-Item -Recurse -Force $tmpHome -ErrorAction SilentlyContinue }
        if ($UrlFile) {
            if (-not $result) { $result = @{ ok = $false; error = 'aborted' } }
            [IO.File]::WriteAllText("$UrlFile.result", ($result | ConvertTo-Json -Compress))
        }
    }
    return
}

if (-not $Account) { throw '用法：-List / -Add / -EnvOf <账号> / -Sync / -Import <文件> / -Account <账号> / -Current' }

# -Account: switch the EDITOR's agy (VS Code / Antigravity IDE use Credential Manager).
$email = Resolve-Account $Account
$mutex = New-Object Threading.Mutex($false, 'Global\agy-credential-swap')
try { $got = $mutex.WaitOne([TimeSpan]::FromSeconds($LockWaitSec)) } catch [Threading.AbandonedMutexException] { $got = $true }
if (-not $got) { throw "等待凭据切换锁超时（$LockWaitSec 秒）" }
try {
    $rec = Read-Record $email
    if (-not $rec) { throw "账号库里没有 $email 的凭据文件（在插件里重新添加这个账号）" }
    $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$rec.blobBase64))
    # the account's own home may hold a fresher token (agy refreshes it there)
    $tf = TokenFileOf (HomeOf $email)
    if (Test-Path $tf) {
        $homeJson = (Get-Content -Raw -Encoding UTF8 $tf).Trim()
        if ((Expiry-Of $homeJson) -gt (Expiry-Of $json)) { $json = $homeJson }
    }
    $json = Normalize-Json $json

    # keep the outgoing account's latest token
    $live = Read-Live
    if ($live -and $live.email -and $live.email -ne $email -and (Test-Path (CredFile $live.email))) {
        $old = Read-Record $live.email
        if ($old) { $old.blobBase64 = $live.blobBase64; Write-Record $live.email $old }
    }
    if ($live -and $live.email -eq $email) { Write-Host "已经是 $email，无需切换"; return }

    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
    if (-not [AgyCredUse2]::Write($target, 'antigravity', $b64, 2)) {
        throw "写入凭据管理器失败 (win32 error $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
    }
    Write-Host "已切换到 $email"
} finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
