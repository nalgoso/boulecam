@echo off
setlocal enabledelayedexpansion
title BouleCam - Compilador Tauri + C++

cd /d "%~dp0"

echo [1/3] Compilando motor C++ (Release)...
set "MINGW_BIN=C:\Users\pablo\AppData\Local\Microsoft\WinGet\Packages\MartinStorsjo.LLVM-MinGW.UCRT_Microsoft.Winget.Source_8wekyb3d8bbwe\llvm-mingw-20260616-ucrt-x86_64\bin"
if exist "%MINGW_BIN%\clang++.exe" (
    set "PATH=%MINGW_BIN%;%PATH%"
    if not exist "build-mingw" (
        cmake -B build-mingw -S . -G "MinGW Makefiles" -DCMAKE_BUILD_TYPE=Release
    )
    cmake --build build-mingw
    if errorlevel 1 exit /b 1
    if not exist "build\Release" mkdir "build\Release"
    copy /y "build-mingw\Release\boulecam-desktop.exe" "build\Release\boulecam-desktop.exe" >nul
    copy /y "build-mingw\Release\boulecam-vcam.dll" "build\Release\boulecam-vcam.dll" >nul
    copy /y "build-mingw\Release\register_vcam.exe" "build\Release\register_vcam.exe" >nul
)

echo [2/3] Compilando interfaz Tauri 2...
set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
cd desktop-app
if not exist "node_modules" call npm install
call npx tauri build
if errorlevel 1 (
    cd ..
    exit /b 1
)
cd ..

echo [3/3] Actualizando binario unico en release\BouleCam.exe...
if not exist "release" mkdir "release"
copy /y "desktop-app\src-tauri\target\release\boulecam.exe" "release\BouleCam.exe" >nul
copy /y "desktop-app\src-tauri\target\release\WebView2Loader.dll" "release\WebView2Loader.dll" >nul
echo [OK] Listo: release\BouleCam.exe
