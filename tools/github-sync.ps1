# github-sync.ps1 — 把本仓库当前提交推送到 GitHub（不提交工作区改动）
#
# 用法：在 PowerShell 里执行
#   pwsh -File tools\github-sync.ps1
#
# 原则：
#   1) 只推已提交的内容，工作区未提交的东西留在本地。
#   2) 凭据从 GitHub Desktop 自己的凭据缓存里取（key: GitHub - https://api.github.com/meazeve），
#      不走 GCM 的弹窗路径，因此不会打断你。
#   3) 遇到 404 / 权限错误，说明 GitHub 端还没建仓库或凭据失效，给出明确下一步，而不是卡住。

$ErrorActionPreference = 'Stop'
$GITHUB_OWNER = 'meazeve'
$GITHUB_REPO  = 'dating-web'

$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

function Get-GitHubDesktopToken {
    $target = "LegacyGeneric:target=GitHub - https://api.github.com/$GITHUB_OWNER"
    # CredRead 的 P/Invoke 版本不弹任何窗口
    $sig = @'
using System;
using System.Runtime.InteropServices;
public static class CredNative {
    [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    public static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
    [DllImport("advapi32.dll", SetLastError=true)]
    public static extern bool CredFree(IntPtr cred);
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    public struct CREDENTIAL {
        public int Flags; public int Type; public string TargetName; public string Comment;
        public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
        public int Persist; public int AttributeCount; public IntPtr Attributes;
        public string TargetAlias; public string UserName;
    }
    public static string Read(string target) {
        IntPtr p; CREDENTIAL c;
        if (!CredRead(target, 1, 0, out p)) return null;
        try {
            c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
            if (c.CredentialBlobSize > 0 && c.CredentialBlob != IntPtr.Zero)
                return Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2);
        } finally { CredFree(p); }
        return null;
    }
}
'@
    if (-not ('CredNative' -as [type])) { Add-Type -TypeDefinition $sig -ErrorAction SilentlyContinue | Out-Null }
    try { return [CredNative]::Read($target) } catch { return $null }
}

$token = Get-GitHubDesktopToken
if (-not $token) {
    Write-Host "[x] 没找到 GitHub Desktop 里 $GITHUB_OWNER 的凭据。" -ForegroundColor Red
    Write-Host "    → 打开 GitHub Desktop，File → Options → Accounts 确认已登录 $GITHUB_OWNER，再重跑本脚本。"
    exit 2
}

$env:GIT_TERMINAL_PROMPT = '0'
$remoteUrl = "https://github.com/$GITHUB_OWNER/$GITHUB_REPO.git"
git remote get-url github *> $null
if ($LASTEXITCODE -ne 0) { git remote add github $remoteUrl | Out-Null }
git remote set-url github $remoteUrl

# 用一次性 header 传 token，不写入 .git/config
$authHeader = "http.https://github.com/extraheader=Authorization: Basic " + `
    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("x-access-token:$token"))
$env:GIT_CONFIG_COUNT = '1'
$env:GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader'
$env:GIT_CONFIG_VALUE_0 = 'Authorization: Basic ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("x-access-token:$token"))

Write-Host "[1/3] 检查 GitHub 仓库是否存在 ..."
$ls = git ls-remote --heads $remoteUrl 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Host "[x] 访问不到 $remoteUrl：" -ForegroundColor Red
    Write-Host ($ls | Select-Object -First 3)
    Write-Host "    → 若提示 Repository not found：在 GitHub 上以 $GITHUB_OWNER 身份新建空仓库 '$GITHUB_REPO'（不要勾 README），再重跑。"
    exit 3
}
Write-Host "    OK：$((($ls | Measure-Object).Count)) 个分支"

$branch = git rev-parse --abbrev-ref HEAD
Write-Host "[2/3] 推送 $branch ..."
git push -u github $branch 2>&1 | ForEach-Object { Write-Host "    $_" }
if ($LASTEXITCODE -ne 0) {
    Write-Host "[x] 推送失败（上面是原因）。" -ForegroundColor Red
    exit 4
}

Write-Host "[3/3] 完成：https://github.com/$GITHUB_OWNER/$GITHUB_REPO/tree/$branch" -ForegroundColor Green
$pending = git status --porcelain
if ($pending) {
    Write-Host ""
    Write-Host "注意：以下改动尚未提交，本次没有同步：" -ForegroundColor Yellow
    $pending | ForEach-Object { Write-Host "    $_" }
}
