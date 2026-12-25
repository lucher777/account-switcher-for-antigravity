# Persistent helper: loads the Credential Manager interop ONCE, then serves JSON-line requests on stdin.
$ErrorActionPreference = 'Stop'
$cs = @'
using System;
using System.Runtime.InteropServices;
public class AgyCred {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDENTIAL {
        public int Flags; public int Type; public string TargetName; public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
        public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
    }
    [DllImport("Advapi32.dll", SetLastError = true, EntryPoint = "CredReadW", CharSet = CharSet.Unicode)]
    public static extern bool CredRead(string target, int type, int reserved, out IntPtr cred);
    [DllImport("Advapi32.dll", SetLastError = true, EntryPoint = "CredWriteW", CharSet = CharSet.Unicode)]
    public static extern bool CredWrite([In] ref CREDENTIAL cred, int flags);
    [DllImport("Advapi32.dll", SetLastError = true, EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode)]
    public static extern bool CredDelete(string target, int type, int flags);
    [DllImport("Advapi32.dll", SetLastError = true, EntryPoint = "CredFree")]
    public static extern void CredFree(IntPtr buffer);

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
Add-Type -TypeDefinition $cs
Add-Type -AssemblyName System.Security
$target = 'gemini:antigravity'

function Reply($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 5)); [Console]::Out.Flush() }

function With-CredMutex([scriptblock]$Body, [int]$WaitSec = 15) {
    $mutex = New-Object System.Threading.Mutex($false, 'Global\agy-credential-swap')
    $got = $false
    try {
        try { $got = $mutex.WaitOne([TimeSpan]::FromSeconds($WaitSec)) }
        catch [System.Threading.AbandonedMutexException] { $got = $true }
        if (-not $got) { throw "credential lock timed out (${WaitSec}s)" }
        & $Body
    } finally {
        if ($got) { try { $mutex.ReleaseMutex() } catch { } }
        $mutex.Dispose()
    }
}

Reply @{ id = 0; ok = $true; ready = $true }
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $id = -1
    try {
        $req = $line | ConvertFrom-Json
        $id = $req.id
        switch ($req.op) {
            'read' {
                $r = [AgyCred]::Read($target)
                if ($null -eq $r) { Reply @{ id = $id; ok = $true; data = $null } }
                else {
                    $p = $r.Split("`n")
                    Reply @{ id = $id; ok = $true; data = @{ userName = $p[0]; persist = [int]$p[1]; blobBase64 = $p[2] } }
                }
            }
            'write' {
                With-CredMutex {
                    $ok = [AgyCred]::Write($target, [string]$req.userName, [string]$req.blobBase64, [int]$req.persist)
                    if (-not $ok) { throw "CredWrite failed (win32 error $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))" }
                }
                Reply @{ id = $id; ok = $true }
            }
            'writeIfUnchanged' {
                $skipped = $false
                With-CredMutex {
                    $r = [AgyCred]::Read($target)
                    if ($null -eq $r) {
                        $skipped = $true
                    } else {
                        $curBlob = $r.Split("`n")[2]
                        if ($curBlob -ne [string]$req.expectedBlobBase64) {
                            $skipped = $true
                        } else {
                            $ok = [AgyCred]::Write($target, [string]$req.userName, [string]$req.blobBase64, [int]$req.persist)
                            if (-not $ok) { throw "CredWrite failed (win32 error $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))" }
                        }
                    }
                }
                Reply @{ id = $id; ok = $true; skipped = $skipped }
            }
            'killAgy' {
                # only agy.exe processes spawned by the given extension-host pid (this window)
                $n = 0
                $procs = @(Get-CimInstance Win32_Process -Filter "Name='agy.exe' AND ParentProcessId=$([int]$req.ppid)")
                foreach ($pr in $procs) { & taskkill.exe /PID $pr.ProcessId /T /F 2>&1 | Out-Null; $n++ }
                Reply @{ id = $id; ok = $true; killed = $n }
            }
            'agyInfo' {
                # agy.exe processes spawned by the given extension-host pid, with command line + listening ports
                $list = @()
                $procs = @(Get-CimInstance Win32_Process -Filter "Name='agy.exe' AND ParentProcessId=$([int]$req.ppid)")
                foreach ($pr in $procs) {
                    $ports = @(netstat.exe -ano -p tcp | ForEach-Object { if ($_ -match '^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$' -and [int]$Matches[2] -eq [int]$pr.ProcessId) { [int]$Matches[1] } })
                    $list += @{ pid = $pr.ProcessId; commandLine = $pr.CommandLine; ports = $ports }
                }
                Reply @{ id = $id; ok = $true; agy = $list }
            }
            'delete' {
                With-CredMutex { [void][AgyCred]::CredDelete($target, 1, 0) }
                Reply @{ id = $id; ok = $true }
            }
            'protect' {
                # DPAPI (current Windows user): plaintext -> base64 ciphertext. Same format agy-use.ps1 reads.
                $bytes = [Text.Encoding]::UTF8.GetBytes([string]$req.text)
                $enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
                Reply @{ id = $id; ok = $true; data = [Convert]::ToBase64String($enc) }
            }
            'unprotect' {
                $bytes = [Convert]::FromBase64String([string]$req.data)
                $dec = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
                Reply @{ id = $id; ok = $true; text = [Text.Encoding]::UTF8.GetString($dec) }
            }
            default { throw "unknown op $($req.op)" }
        }
    } catch {
        Reply @{ id = $id; ok = $false; error = $_.Exception.Message }
    }
}
