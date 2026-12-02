@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "RDK_PLUGIN_SETUP_FILE=%~dp0setup-windows.ps1"
for /L %%i in (0,1,15) do set "RDK_SETUP_ARG_%%i="
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_0=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_1=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_2=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_3=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_4=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_5=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_6=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_7=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_8=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_9=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_10=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_11=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_12=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_13=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_14=%~1"
shift
if "%~1"=="" goto :args_done
set "RDK_SETUP_ARG_15=%~1"
:args_done
powershell.exe -NoLogo -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; try { & ([ScriptBlock]::Create([IO.File]::ReadAllText($env:RDK_PLUGIN_SETUP_FILE))) } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }"
if errorlevel 1 (
  echo Setup did not finish. Read the error above. Your sign-in was not changed.
  if /I not "%CI%"=="true" pause
  exit /b 1
)
if /I not "%CI%"=="true" pause
