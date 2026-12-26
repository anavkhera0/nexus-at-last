const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, Menu, dialog, shell } = require('electron');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let serverProcess = null;
let isQuitting = false;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 3000;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function loadOrCreateDesktopConfig() {
  const userDataDir = app.getPath('userData');
  const configPath = path.join(userDataDir, 'nexus-desktop.json');
  const defaultConfig = {
    mode: process.env.NEXUS_DESKTOP_MODE === 'online' ? 'online' : 'offline',
    port: 0,
    dataDir: path.join(userDataDir, 'nexus-data'),
    sqlHost: '',
    sqlDbName: '',
    sqlUser: '',
    sqlPassword: '',
  };

  try {
    if (!fs.existsSync(configPath)) {
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify(defaultConfig, null, 2) + '\n', 'utf8');
      return { config: defaultConfig, configPath };
    }
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return { config: { ...defaultConfig, ...parsed }, configPath };
  } catch {
    return { config: defaultConfig, configPath };
  }
}

function saveDesktopConfig(configPath, config) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
}

async function waitForHealth(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Nexus backend at ${url}`);
}

function buildMenu(configPath, config) {
  const template = [
    {
      label: 'Nexus',
      submenu: [
        {
          label: `Mode: ${config.mode === 'online' ? 'Online (PostgreSQL + Firebase)' : 'Offline (Embedded PGlite)'}`,
          enabled: false,
        },
        {
          label: 'Switch to Offline Mode (Restart Required)',
          type: 'radio',
          checked: config.mode !== 'online',
          click: () => {
            saveDesktopConfig(configPath, { ...config, mode: 'offline' });
            app.relaunch();
            app.exit(0);
          },
        },
        {
          label: 'Switch to Online Mode (Restart Required)',
          type: 'radio',
          checked: config.mode === 'online',
          click: () => {
            saveDesktopConfig(configPath, { ...config, mode: 'online' });
            app.relaunch();
            app.exit(0);
          },
        },
        { type: 'separator' },
        {
          label: 'Open Desktop Config (nexus-desktop.json)',
          click: () => void shell.openPath(configPath),
        },
        {
          label: 'Open Local Data Folder',
          click: () => {
            fs.mkdirSync(config.dataDir, { recursive: true });
            void shell.openPath(config.dataDir);
          },
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function stopServer() {
  if (!serverProcess || serverProcess.killed) return;
  try {
    serverProcess.kill('SIGTERM');
  } catch {
    // ignore
  }
  serverProcess = null;
}

async function bootDesktop() {
  const appRoot = app.getAppPath();
  const serverBundle = path.join(appRoot, 'dist', 'server.mjs');
  if (!fs.existsSync(serverBundle)) {
    throw new Error(`Missing production server bundle at ${serverBundle}. Run "npm run build:all" first.`);
  }

  const { config, configPath } = loadOrCreateDesktopConfig();
  buildMenu(configPath, config);

  const port = config.port && Number(config.port) > 0 ? Number(config.port) : await getFreePort();
  const offline = config.mode !== 'online';
  fs.mkdirSync(config.dataDir, { recursive: true });

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'production',
    PORT: String(port),
    NEXUS_APP_ROOT: appRoot,
    NEXUS_DATA_DIR: config.dataDir,
    NEXUS_OFFLINE: offline ? '1' : '0',
    ...(config.sqlHost ? { SQL_HOST: String(config.sqlHost) } : {}),
    ...(config.sqlDbName ? { SQL_DB_NAME: String(config.sqlDbName) } : {}),
    ...(config.sqlUser ? { SQL_USER: String(config.sqlUser) } : {}),
    ...(config.sqlPassword ? { SQL_PASSWORD: String(config.sqlPassword) } : {}),
  };

  let stderrTail = '';
  serverProcess = spawn(process.execPath, [serverBundle], {
    cwd: appRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  serverProcess.stdout.on('data', (chunk) => process.stdout.write(`[nexus-server] ${chunk}`));
  serverProcess.stderr.on('data', (chunk) => {
    const text = String(chunk);
    stderrTail = (stderrTail + text).slice(-2000);
    process.stderr.write(`[nexus-server] ${text}`);
  });
  serverProcess.on('exit', (code) => {
    if (!isQuitting && code !== 0) {
      dialog.showErrorBox('Nexus Server Exited', `Backend exited unexpectedly (code ${code}).\n\n${stderrTail}`);
      app.quit();
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForHealth(`${baseUrl}/api/v1/health`);

  const iconPath = path.join(appRoot, 'desktop', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 1024,
    minHeight: 680,
    title: offline ? 'Nexus WLO (Offline Desktop)' : 'Nexus WLO',
    backgroundColor: '#0e1116',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://127.0.0.1:') || url.startsWith('http://localhost:')) {
      return { action: 'allow' };
    }
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  await mainWindow.loadURL(baseUrl);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  bootDesktop().catch((err) => {
    stopServer();
    dialog.showErrorBox('Nexus Desktop Startup Failed', err instanceof Error ? err.stack || err.message : String(err));
    app.quit();
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  stopServer();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
