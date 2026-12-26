@echo off
cd /d "%~dp0"
if not exist "node_modules" (
  echo Installing dependencies...
  call npm install --legacy-peer-deps
)
if not exist "dist\server.mjs" (
  echo Building Nexus WLO desktop bundle...
  call npm run build:all
)
set NODE_ENV=production
call npx electron desktop/main.cjs
