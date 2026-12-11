// tela electron shell — hosts the Node UI server in-process and shows it in a native window.
// The UI code lives in <exeDir>\app and can be replaced by the in-app updater.
const path = require('path');
const fs = require('fs');

function bootLog(msg) {
  try {
    fs.appendFileSync(path.join(path.dirname(process.execPath), 'boot-error.log'),
      new Date().toTimeString().slice(0, 8) + ' ' + msg + '\n');
  } catch (_) {}
}
process.on('uncaughtException', (e) => bootLog('uncaught ' + (e && e.stack ? e.stack : e)));
process.on('unhandledRejection', (e) => bootLog('rejection ' + e));
bootLog('main.js loaded');

const { app, BrowserWindow, Menu, dialog, shell, ipcMain, nativeTheme } = require('electron');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

const exeDir = path.dirname(process.execPath);
const dataDir = process.env.TELA_SHELL_DATA || path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'TelaUI');
const logFile = path.join(dataDir, 'logs', 'shell.log');

// keep electron's profile next to our data so the whole app is self-contained
try { app.setPath('userData', path.join(dataDir, 'electron')); } catch (_) {}
try { app.setPath('sessionData', path.join(dataDir, 'electron')); } catch (_) {}

let win = null;
let child = null;
let port = 0;
let quitting = false;

function trace(msg) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, new Date().toTimeString().slice(0, 8) + ' ' + msg + '\n');
  } catch (_) {}
}

function pickPort() {
  for (let p = 7788; p <= 7800; p++) {
    try {
      const srv = net.createServer().listen(p, '127.0.0.1');
      srv.close();
      return p;
    } catch (_) {}
  }
  return 7788;
}

function probe(url) {
  return new Promise((resolve) => {
    const req = http.get(url + 'api/state', { timeout: 1200 }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

async function waitReady(url, tries) {
  for (let i = 0; i < tries; i++) {
    if (await probe(url)) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function startServer() {
  const serverJs = path.join(exeDir, 'app', 'server.js');
  if (!fs.existsSync(serverJs)) {
    dialog.showErrorBox('tela', '安装不完整：找不到 app\\server.js。请重新解压完整压缩包。');
    app.exit(2);
    return null;
  }
  const env = Object.assign({}, process.env, {
    TELA_UI_PORT: String(port),
    TELA_UI_NO_OPEN: '1',
    TELA_UI_DATA: dataDir,
    ELECTRON_RUN_AS_NODE: '1',
  });
  const proc = spawn(process.execPath, [serverJs], { cwd: path.join(exeDir, 'app'), env, windowsHide: true });
  trace('spawn node pid=' + proc.pid + ' port=' + port);
  proc.stdout.on('data', (d) => trace('[srv] ' + d.toString().trim()));
  proc.stderr.on('data', (d) => trace('[srv] ' + d.toString().trim()));
  proc.on('exit', (code) => {
    trace('server exit ' + code);
    if (quitting) return;
    if (code === 42) {
      // The UI and the shell ship as one unit now: the server has just replaced
      // resources\app\*.js, so the window has to come back from a fresh process.
      trace('ui+shell updated; relaunching');
      quitting = true;
      app.relaunch();
      app.exit(0);
      return;
    }
    quitting = true;
    app.quit();
  });
  return proc;
}

function createWindow(url) {
  win = new BrowserWindow({
    width: 1480,
    height: 960,
    minWidth: 1180,
    minHeight: 720,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0c11' : '#eef1f7',
    show: false,
    title: 'tela',
    frame: false,
    roundedCorners: true,
    autoHideMenuBar: true,
    icon: path.join(exeDir, 'icon.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  Menu.setApplicationMenu(null);
  win.once('ready-to-show', () => { if (win && !win.isDestroyed()) win.show(); });
  win.loadURL(url);
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target);
    return { action: 'deny' };
  });
  const pushState = () => {
    if (win && !win.isDestroyed()) win.webContents.send('win:maximized', win.isMaximized());
  };
  win.on('maximize', pushState);
  win.on('unmaximize', pushState);
  win.on('closed', () => {
    win = null;
    quitting = true;
    if (child) { try { child.kill(); } catch (_) {} }
    app.quit();
  });
  trace('window open ' + url);

  // smoke-test hook: TELA_SHELL_SHOT=<png path> captures the rendered window once
  if (process.env.TELA_SHELL_SHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.TELA_SHELL_SHOT, img.toPNG());
          trace('shot saved ' + process.env.TELA_SHELL_SHOT);
        } catch (e) {
          trace('shot failed ' + e.message);
        }
        if (process.env.TELA_SHELL_EXIT_AFTER_SHOT) {
          quitting = true;
          app.quit();
        }
      }, 2500);
    });
  }
}

ipcMain.on('win:minimize', () => { if (win && !win.isDestroyed()) win.minimize(); });
ipcMain.on('win:toggle-maximize', () => {
  if (!win || win.isDestroyed()) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.on('win:close', () => { if (win && !win.isDestroyed()) win.close(); });
ipcMain.handle('win:is-maximized', () => !!win && !win.isDestroyed() && win.isMaximized());

// The shell (this file + preload + package.json) can be replaced in place by
// the in-app updater, so a zip user never has to re-download the whole bundle
// just because a window control changed.
function shellVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8')).version || '';
  } catch (_) { return ''; }
}
ipcMain.handle('shell:version', () => shellVersion());
ipcMain.on('shell:relaunch', () => {
  trace('relaunch requested by ui');
  quitting = true;
  if (child) { try { child.kill(); } catch (_) {} }
  app.relaunch();
  app.exit(0);
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    trace('=== start exeDir=' + exeDir + ' data=' + dataDir);
    port = Number(process.env.TELA_SHELL_PORT || 0) || pickPort();
    child = startServer();
    const ok = await waitReady('http://127.0.0.1:' + port + '/', 120);
    trace('ready=' + ok);
    if (!ok) {
      dialog.showErrorBox('tela', '界面服务没有就绪。\n日志：' + logFile);
      app.exit(4);
      return;
    }
    createWindow('http://127.0.0.1:' + port + '/');
  });
}

app.on('window-all-closed', () => {
  quitting = true;
  if (child) { try { child.kill(); } catch (_) {} }
  app.quit();
});

process.on('exit', () => { if (child) { try { child.kill(); } catch (_) {} } });
