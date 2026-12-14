@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"

title Subtitle Pipeline - Windows

echo ============================================
echo  Subtitle Pipeline - Windows
echo ============================================
echo.

rem Read PORT and BIND_HOST from .env with PowerShell.
rem All parsing lives in one line to avoid cmd string bugs.
set "PORT=3000"
set "BIND_HOST=127.0.0.1"
if not exist ".env" goto :env_done
for /f "usebackq delims=" %%A in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$p='.env'; $port=''; $bind=''; foreach($l in Get-Content -LiteralPath $p -Encoding UTF8){ $t=$l.Trim(); if($t.Length -eq 0){ continue }; if($t.StartsWith('#')){ continue }; $h=$t.IndexOf('#'); if($h -ge 0){ $t=$t.Substring(0,$h).Trim() }; $e=$t.IndexOf('='); if($e -lt 1){ continue }; $k=$t.Substring(0,$e).Trim(); $v=$t.Substring($e+1).Trim().Trim([char]34).Trim([char]39).Trim(); if($k -ieq 'PORT'){ $port=$v }; if($k -ieq 'BIND_HOST'){ $bind=$v } }; $n=0; if(-not [int]::TryParse($port,[ref]$n)){ $port='3000' } elseif($n -lt 1 -or $n -gt 65535){ $port='3000' } else { $port=[string]$n }; if([string]::IsNullOrWhiteSpace($bind)){ $bind='127.0.0.1' }; Write-Output ('PORT='+$port); Write-Output ('BIND_HOST='+$bind)"`) do set "%%A"
:env_done

rem Check Node.js.
where node >nul 2>nul
if errorlevel 1 goto :no_node
echo [1/5] Node.js 版本
node -v

rem Install dependencies and build when needed.
if not exist "node_modules" goto :need_install
if not exist ".next\standalone\server.js" goto :need_build
if not exist ".next\BUILD_ID" goto :need_build
echo [2/5] 已有依赖与构建
goto :sync_static

:need_install
echo [2/5] 安装依赖 npm install
call npm install
if errorlevel 1 goto :install_failed
goto :need_build

:need_build
echo [2/5] 构建生产版本 npm run build
call npm run build
if errorlevel 1 goto :build_failed
goto :sync_static

rem Sync static assets into the standalone folder.
:sync_static
echo [3/5] 同步静态资源
if not exist ".next\standalone" goto :build_failed
if not exist ".next\static" goto :sync_public
if exist ".next\standalone\.next" goto :copy_static
mkdir ".next\standalone\.next"
:copy_static
xcopy ".next\static" ".next\standalone\.next\static" /e /i /y /q >nul
:sync_public
if not exist "public" goto :check_mkvtool
xcopy "public" ".next\standalone\public" /e /i /y /q >nul

rem Look for the mkvtool engine. Missing engine does not block start.
:check_mkvtool
set "MKVTOOL_HIT="
if not defined PGS_MKVTOOL_BIN goto :mkvtool_bin
if not exist "%PGS_MKVTOOL_BIN%" goto :mkvtool_bin
set "MKVTOOL_HIT=%PGS_MKVTOOL_BIN%"
goto :mkvtool_ok

:mkvtool_bin
if not exist "bin\mkvtool.exe" goto :mkvtool_bin_amd64
set "MKVTOOL_HIT=bin\mkvtool.exe"
goto :mkvtool_ok
:mkvtool_bin_amd64
if not exist "bin\mkvtool-windows-amd64.exe" goto :mkvtool_bin_arm64
set "MKVTOOL_HIT=bin\mkvtool-windows-amd64.exe"
goto :mkvtool_ok
:mkvtool_bin_arm64
if not exist "bin\mkvtool-windows-arm64.exe" goto :mkvtool_root
set "MKVTOOL_HIT=bin\mkvtool-windows-arm64.exe"
goto :mkvtool_ok

:mkvtool_root
if not exist "mkvtool.exe" goto :mkvtool_root_amd64
set "MKVTOOL_HIT=mkvtool.exe"
goto :mkvtool_ok
:mkvtool_root_amd64
if not exist "mkvtool-windows-amd64.exe" goto :mkvtool_root_arm64
set "MKVTOOL_HIT=mkvtool-windows-amd64.exe"
goto :mkvtool_ok
:mkvtool_root_arm64
if not exist "mkvtool-windows-arm64.exe" goto :mkvtool_env_path
set "MKVTOOL_HIT=mkvtool-windows-arm64.exe"
goto :mkvtool_ok

:mkvtool_env_path
rem PGS_MKVTOOL_BIN may point to a command name instead of a file.
if not defined PGS_MKVTOOL_BIN goto :mkvtool_path
where "%PGS_MKVTOOL_BIN%" >nul 2>nul
if errorlevel 1 goto :mkvtool_path
set "MKVTOOL_HIT=%PGS_MKVTOOL_BIN%"
goto :mkvtool_ok

:mkvtool_path
where mkvtool.exe >nul 2>nul
if errorlevel 1 goto :mkvtool_missing
set "MKVTOOL_HIT=mkvtool.exe"
goto :mkvtool_ok

:mkvtool_missing
echo.
echo [提示] 未找到 mkvtool 引擎
echo 前 3 步仍可使用
echo 第 4 步 ASS 转 PGS 需要引擎
echo.
echo 下载地址
echo https://github.com/MkvAutoSubset/MkvAutoSubset/releases/tag/v5.6.4
echo.
echo 下载 mkvtool-windows-amd64.exe
echo 放入 bin 目录即可
echo 推荐 bin\mkvtool-windows-amd64.exe
echo 也可放项目根目录或改名 mkvtool.exe
echo 放置后重新运行本脚本
echo.
echo 不阻断启动
echo.
goto :start_server

:mkvtool_ok
echo [4/5] 检测到 mkvtool 引擎：%MKVTOOL_HIT%
goto :start_server

rem Start standalone server and open the browser when ready.
:start_server
set "HOSTNAME=%BIND_HOST%"
echo [5/5] 启动服务
echo 地址 http://localhost:%PORT%
echo 就绪后自动打开浏览器
echo 按 Ctrl+C 停止服务
echo.
if not defined TEMP set "TEMP=%~dp0"
set "START_FAIL_FLAG=%TEMP%\subtitle-pipeline-start-failed.flag"
del "%START_FAIL_FLAG%" >nul 2>nul

start "" /b powershell -NoProfile -ExecutionPolicy Bypass -Command "$u='http://127.0.0.1:%PORT%/api/health'; $f='%START_FAIL_FLAG%'; $d=(Get-Date).AddSeconds(60); while((Get-Date) -lt $d){ if(Test-Path -LiteralPath $f){ exit }; try { $r=Invoke-WebRequest -UseBasicParsing -Uri $u -TimeoutSec 2; if($r.StatusCode -eq 200){ if(-not (Test-Path -LiteralPath $f)){ Start-Process 'http://localhost:%PORT%' }; break } } catch {}; Start-Sleep -Milliseconds 1000 }"

node ".next\standalone\server.js"
set "START_EXIT=%ERRORLEVEL%"

if "%START_EXIT%"=="0" goto :normal_exit

echo. > "%START_FAIL_FLAG%"
timeout /t 3 /nobreak >nul 2>nul
echo.
echo [错误] 服务启动失败 退出码 %START_EXIT%
echo 请查看上方日志后重试
echo.
pause
del "%START_FAIL_FLAG%" >nul 2>nul
exit /b %START_EXIT%

:normal_exit
del "%START_FAIL_FLAG%" >nul 2>nul
echo.
echo 服务已停止
pause
exit /b 0

:no_node
echo.
echo [错误] 未检测到 Node.js
echo 请先安装 Node.js 20 或更高版本
echo https://nodejs.org/
echo 安装后重新双击 start-windows.bat
echo.
pause
exit /b 1

:install_failed
echo.
echo [错误] npm install 失败
echo 请检查网络或代理后重试
echo.
pause
exit /b 1

:build_failed
echo.
echo [错误] npm run build 失败
echo 请查看上方日志后重试
echo.
pause
exit /b 1
