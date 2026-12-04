: << 'CMDBLOCK'
@echo off
REM Cross-platform wrapper for this plugin's hook scripts (same approach as ZCode's design plugin).
REM On Windows cmd.exe runs this batch part, which locates a Git for Windows bash and runs the named
REM POSIX sh script. It must never pick C:\Windows\System32\bash.exe: that is the WSL launcher, and
REM WSL cannot open the Windows-style script path. On macOS and Linux the shell reads ":" as a
REM no-op, skips the heredoc, and runs the script with sh. The scripts are POSIX sh, so the hooks
REM need no Node installation.
REM
REM Usage: run-hook.cmd <script-name> [args...]

if "%~1"=="" exit /b 0
setlocal EnableExtensions
set "HOOK_DIR=%~dp0"
set "SCRIPT_NAME=%~1"
set "GIT_BASH="

REM 1) Standard Git for Windows install locations.
for %%B in (
    "%ProgramFiles%\Git\bin\bash.exe"
    "%ProgramFiles(x86)%\Git\bin\bash.exe"
    "%ProgramW6432%\Git\bin\bash.exe"
    "%GIT_INSTALL_ROOT%\bin\bash.exe"
    "%LOCALAPPDATA%\Programs\Git\bin\bash.exe"
) do if not defined GIT_BASH if exist "%%~B" set "GIT_BASH=%%~B"

REM 2) The installer records its root in the registry, which covers non-default drives such as D:\Git.
if not defined GIT_BASH for /f "tokens=2,*" %%A in ('reg query "HKLM\SOFTWARE\GitForWindows" /v InstallPath 2^>nul ^| findstr /i "InstallPath"') do (
    if not defined GIT_BASH if exist "%%~B\bin\bash.exe" set "GIT_BASH=%%~B\bin\bash.exe"
)
if not defined GIT_BASH for /f "tokens=2,*" %%A in ('reg query "HKCU\SOFTWARE\GitForWindows" /v InstallPath 2^>nul ^| findstr /i "InstallPath"') do (
    if not defined GIT_BASH if exist "%%~B\bin\bash.exe" set "GIT_BASH=%%~B\bin\bash.exe"
)

REM 3) Derive the install root from a git.exe on PATH.
if not defined GIT_BASH for /f "delims=" %%G in ('where git 2^>nul') do (
    if not defined GIT_BASH if exist "%%~dpG..\bin\bash.exe" set "GIT_BASH=%%~dpG..\bin\bash.exe"
    if not defined GIT_BASH if exist "%%~dpG..\usr\bin\bash.exe" set "GIT_BASH=%%~dpG..\usr\bin\bash.exe"
)

REM 4) Last resort: any bash on PATH except the WSL launcher.
if not defined GIT_BASH for /f "delims=" %%B in ('where bash 2^>nul') do (
    if not defined GIT_BASH (
        echo %%B | findstr /i /c:"\Windows\System32\bash.exe" /c:"\Windows\SysWOW64\bash.exe" >nul
        if errorlevel 1 set "GIT_BASH=%%B"
    )
)

REM No usable bash: exit quietly, so the session is never blocked.
if not defined GIT_BASH exit /b 0

REM Git Bash accepts both separators, but forward slashes are bullet-proof for every build.
set "HOOK_PATH=%HOOK_DIR%%SCRIPT_NAME%"
set "HOOK_PATH=%HOOK_PATH:\=/%"
"%GIT_BASH%" "%HOOK_PATH%" %2 %3 %4 %5 %6 %7 %8 %9 2>nul
exit /b 0
CMDBLOCK

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 0
script_name=$1
[ -n "$script_name" ] || exit 0
shift
[ -r "$script_dir/$script_name" ] || exit 0
# Never let a broken hook script fail the session: swallow its exit code and stderr.
sh "$script_dir/$script_name" "$@" 2>/dev/null || exit 0
exit 0
