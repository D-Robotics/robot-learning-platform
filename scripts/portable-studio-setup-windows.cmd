@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "RDK_PORTABLE_STUDIO_SETUP_FILE=%~dp0setup-studio-windows.ps1"
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_0=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_1=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_2=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_3=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_4=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_5=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_6=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_7=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_8=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_9=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_10=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_11=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_12=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_13=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_14=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_PORTABLE_SETUP_ARG_15=%~1"
:args_done
powershell.exe -NoLogo -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; try { & ([ScriptBlock]::Create([IO.File]::ReadAllText($env:RDK_PORTABLE_STUDIO_SETUP_FILE))); exit $LASTEXITCODE } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }"
set "CODE=%errorlevel%"
if not "%CODE%"=="0" echo Setup stopped. Follow the message above.
if /I not "%CI%"=="true" pause
exit /b %CODE%
