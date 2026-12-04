@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

rem ============================================================
rem  github-sync.cmd  —  一键把本仓库当前提交同步到 GitHub
rem
rem  为什么要这个脚本：
rem    GitHub Desktop 里这个仓库同时挂了 origin=Gitee 和 github=GitHub，
rem    但 Desktop 的一次 Push 只推 origin。这里用 Desktop 自带的 git
rem    （read() 里的启发式凭据）把 github 远端一起推，不需要任何登录弹窗。
rem
rem  用法：双击，或在 PowerShell 里执行
rem     D:\Users\pyz86\Desktop\AI产品\dating APP\gitee\tools\github-sync.cmd
rem ============================================================

set "GITEXE=C:\Program Files\Git\cmd\git.exe"
if not exist "%GITEXE%" set "GITEXE=git"

cd /d "%~dp0.."
set "GIT_TERMINAL_PROMPT=0"

set "REMOTE=github"
set "URL="
for /f "delims=" %%u in ('"%GITEXE%" remote get-url %REMOTE% 2^>nul') do set "URL=%%u"
if "%URL%"=="" (
  echo [x] 没有配置远端 %REMOTE%。先执行：
  echo     git remote add github https://github.com/^<你的账号^>/dating-web.git
  exit /b 2
)

for /f "delims=" %%b in ('"%GITEXE%" rev-parse --abbrev-ref HEAD') do set "BRANCH=%%b"

echo [1/2] 远端 %REMOTE% = %URL%
echo [2/2] 推送 %BRANCH% ...
echo.
"%GITEXE%" push %REMOTE% %BRANCH%
if errorlevel 1 (
  echo.
  echo [x] 推送失败。常见原因：
  echo     - 提示 Repository not found：GitHub 上还没有这个仓库，或当前凭据没权限
  echo       ^(不是该账号的仓库 / 私有仓库没授权^)。
  echo     - 需要登录：请在 GitHub Desktop 里 File ^> Options ^> Accounts 重新登录，
  echo       然后再跑一次本脚本。
  exit /b 3
)

echo.
echo [ok] 已同步：%URL%
echo.
"%GITEXE%" status --porcelain
echo ^(上面若有内容，表示这些改动尚未提交、本次没有同步^)
exit /b 0
