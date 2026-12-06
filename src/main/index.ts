import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Tray } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyKiriAutoSelection,
  canControlPrivilegedService,
  collectDashboardSnapshot,
  disableKiriAutostart,
  enableKiriAutostart,
  importKiriSubscription,
  installKiriHelperService,
  probeSingleNodeDelay,
  refreshKiriSubscription,
  restartGatewayWorkerOnly,
  restartKiriService,
  runKiriHelperDaemon,
  saveAndApplyKiriRules,
  saveKiriRules,
  selectKiriManualNode,
  setKiriProxyMode,
  setKiriSystemProxy,
  setKiriTunEnabled,
  startKiriService,
  stopKiriService,
  testDomesticUpstreamConnectivity,
  uninstallKiriHelperService,
  writeDiagnosticSnapshot,
} from '../core/service-control';
import { resolveDataRoot, saveRememberedRoot } from '../core/settings';
import { runSupervisor } from '../core/supervisor';
import { ActionResponse, DefaultRoute, ProxyMode } from '../shared/types';

interface CliOptions {
  root: string | null;
  snapshot: string | null;
  supervisor: boolean;
  helper: boolean;
  allowUnprivilegedTest: boolean;
  instance: string | null;
  waitForPid: number;
}

function parseCliOptions(argv: string[]): CliOptions {
  const getVal = (flag: string): string | null => {
    const idx = argv.indexOf(flag);
    if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
    return null;
  };
  const rawInstance = getVal('--instance');
  const instance = rawInstance
    ? rawInstance.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || null
    : null;
  const rawPid = getVal('--wait-for-pid');
  const waitForPid = rawPid ? Math.max(0, Number.parseInt(rawPid, 10) || 0) : 0;

  return {
    root: getVal('--root'),
    snapshot: getVal('--snapshot'),
    supervisor: argv.includes('--supervisor'),
    helper: argv.includes('--helper'),
    allowUnprivilegedTest: argv.includes('--allow-unprivileged-test'),
    instance,
    waitForPid,
  };
}

function isPidRunning(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 15_000): Promise<void> {
  if (!pid || pid <= 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidRunning(pid)) {
    await new Promise((r) => setTimeout(r, 150));
  }
}

function resolveAssetPath(fileName: string): string {
  const candidates = [
    path.join(__dirname, '..', '..', 'assets', fileName),
    path.join((process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || '', 'assets', fileName),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

const cli = parseCliOptions(process.argv);
const dataRoot = resolveDataRoot(cli.root);

// Handle headless --helper privileged IPC service mode
if (cli.helper) {
  app.setPath('userData', path.join(app.getPath('appData'), 'kiri-helper'));
  app.disableHardwareAcceleration();
  app.on('window-all-closed', () => {
    // Stay resident without creating any GUI window
  });
  app.whenReady().then(async () => {
    try {
      await runKiriHelperDaemon(dataRoot, {
        allowUnprivileged: cli.allowUnprivilegedTest,
        onExit: (code) => app.exit(code),
      });
    } catch (err) {
      console.error('Helper daemon failed:', err);
      app.exit(1);
    }
  });
} else if (cli.supervisor) {
  // Handle headless --supervisor mode (used by portable exe background/autostart)
  runSupervisor(dataRoot)
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Supervisor failed:', err);
      process.exit(1);
    });
} else if (cli.snapshot) {
  // Handle read-only headless --snapshot BEFORE mutex or GUI creation
  app.setPath('userData', path.join(app.getPath('appData'), 'kiri-snapshot'));
  app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    try {
      await writeDiagnosticSnapshot(dataRoot, path.resolve(cli.snapshot!));
      app.exit(0);
    } catch (err) {
      console.error('Snapshot generation failed:', err);
      app.exit(1);
    }
  });
} else {
  if (!cli.root) {
    saveRememberedRoot(dataRoot);
  }
  if (cli.instance) {
    app.setPath('userData', path.join(app.getPath('appData'), `kiri-${cli.instance}`));
  }

  let mainWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let isQuitting = false;
  let shownTrayHint = false;
  let activeMutationCount = 0;

  const runSerialized = async <T>(fn: () => Promise<T>): Promise<T> => {
    activeMutationCount += 1;
    try {
      return await fn();
    } finally {
      activeMutationCount = Math.max(0, activeMutationCount - 1);
    }
  };

  const restoreMainWindow = () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.setSkipTaskbar(false);
    mainWindow.show();
    mainWindow.focus();
  };

  const launchElevatedSelf = (): Promise<ActionResponse> => {
    return new Promise((resolve) => {
      const targetExe = String(process.env.PORTABLE_EXECUTABLE_FILE || '').trim() || process.execPath;
      const args: string[] = [];
      if (!app.isPackaged && !process.env.PORTABLE_EXECUTABLE_FILE) {
        args.push(path.resolve(__dirname, '..', '..'));
      }
      args.push('--root', dataRoot, '--wait-for-pid', String(process.pid));
      if (cli.instance) {
        args.push('--instance', cli.instance);
      }

      const escapedArgs = args.map((a) => `'${a.replace(/'/g, "''")}'`).join(', ');
      const psCmd = `Start-Process -FilePath '${targetExe.replace(/'/g, "''")}' -ArgumentList @(${escapedArgs}) -Verb RunAs`;
      const encoded = Buffer.from(psCmd, 'utf16le').toString('base64');

      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true },
        (err) => {
          if (err) {
            resolve({ ok: false, message: '已取消管理员授权，控制台继续以普通权限运行。' });
            return;
          }
          resolve({ ok: true, message: '正在以管理员身份重启…' });
          isQuitting = true;
          setTimeout(() => app.quit(), 150);
        },
      );
    });
  };

  const createMainWindow = () => {
    const iconPath = resolveAssetPath('kiri.png');
    const iconImg = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : undefined;

    mainWindow = new BrowserWindow({
      width: 1140,
      height: 800,
      minWidth: 980,
      minHeight: 680,
      title: 'Kiri',
      show: false,
      backgroundColor: '#FAF8F5',
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: '#FAF8F5',
        symbolColor: '#685E57',
        height: 34,
      },
      icon: iconImg,
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    mainWindow.setMenuBarVisibility(false);
    mainWindow.once('ready-to-show', () => {
      mainWindow?.show();
    });

    const devServerUrl = process.env.KIRI_DEV_URL;
    if (devServerUrl) {
      void mainWindow.loadURL(devServerUrl);
    } else {
      void mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
    }

    mainWindow.on('close', (event) => {
      if (isQuitting) return;
      event.preventDefault();
      mainWindow?.hide();
      mainWindow?.setSkipTaskbar(true);
      if (!shownTrayHint && tray) {
        shownTrayHint = true;
        tray.displayBalloon({
          title: 'Kiri 可狸',
          content: '窗口已最小化到系统托盘，双击图标可重新打开。',
        });
      }
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  };

  const createTray = () => {
    const iconPath = resolveAssetPath('kiri.png');
    const trayIcon = fs.existsSync(iconPath)
      ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
      : nativeImage.createEmpty();

    tray = new Tray(trayIcon);
    tray.setToolTip('Kiri 可狸');
    tray.on('double-click', restoreMainWindow);

    const menu = Menu.buildFromTemplate([
      { label: '显示 Kiri', click: restoreMainWindow },
      { type: 'separator' },
      {
        label: '代理模式',
        submenu: [
          {
            label: '规则分流',
            click: async () => {
              if (activeMutationCount > 0) return;
              await runSerialized(() => setKiriProxyMode(dataRoot, 'Rule'));
            },
          },
          {
            label: '全部直连',
            click: async () => {
              if (activeMutationCount > 0) return;
              await runSerialized(() => setKiriProxyMode(dataRoot, 'Direct'));
            },
          },
          {
            label: '国内代理',
            click: async () => {
              if (activeMutationCount > 0) return;
              await runSerialized(() => setKiriProxyMode(dataRoot, 'Domestic'));
            },
          },
          {
            label: '国外代理',
            click: async () => {
              if (activeMutationCount > 0) return;
              await runSerialized(() => setKiriProxyMode(dataRoot, 'Foreign'));
            },
          },
        ],
      },
      {
        label: '系统代理',
        submenu: [
          {
            label: '开启系统代理',
            click: async () => {
              if (activeMutationCount > 0) return;
              await runSerialized(() => setKiriSystemProxy(dataRoot, true));
            },
          },
          {
            label: '关闭系统代理',
            click: async () => {
              if (activeMutationCount > 0) return;
              await runSerialized(() => setKiriSystemProxy(dataRoot, false));
            },
          },
        ],
      },
      { type: 'separator' },
      {
        label: '启动服务',
        click: async () => {
          restoreMainWindow();
          if (!(await canControlPrivilegedService(dataRoot))) {
            dialog.showMessageBox(mainWindow!, {
              type: 'info',
              title: '需要后台服务或管理员权限',
              message: 'TUN 模式请先点击顶部「安装后台服务」或「管理员重启」；也可关闭 TUN 模式后免提权启动。',
            });
            return;
          }
          if (activeMutationCount > 0) return;
          await runSerialized(() => startKiriService(dataRoot));
        },
      },
      {
        label: '停止服务',
        click: async () => {
          restoreMainWindow();
          if (!(await canControlPrivilegedService(dataRoot))) {
            dialog.showMessageBox(mainWindow!, {
              type: 'info',
              title: '需要后台服务或管理员权限',
              message: '请先点击顶部「安装后台服务」或「管理员重启」。',
            });
            return;
          }
          if (activeMutationCount > 0) return;
          const choice = await dialog.showMessageBox(mainWindow!, {
            type: 'warning',
            title: '确认操作',
            message: '停止服务会中断所有经 Kiri 网关的连接（并自动关闭 Kiri 设置的系统代理）。继续？',
            buttons: ['取消', '确认停止'],
            defaultId: 0,
            cancelId: 0,
          });
          if (choice.response === 1) {
            await runSerialized(() => stopKiriService(dataRoot));
          }
        },
      },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          if (activeMutationCount > 0) {
            restoreMainWindow();
            dialog.showMessageBox(mainWindow!, {
              type: 'info',
              title: '操作进行中',
              message: '当前操作尚未完成，请等待完成后再退出。',
            });
            return;
          }
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
  };

  const registerIpcHandlers = () => {
    ipcMain.handle('kiri:get-dashboard', (_e, forceFull: boolean) =>
      collectDashboardSnapshot(dataRoot, Boolean(forceFull)),
    );
    ipcMain.handle('kiri:start-service', () => runSerialized(() => startKiriService(dataRoot)));
    ipcMain.handle('kiri:stop-service', () => runSerialized(() => stopKiriService(dataRoot)));
    ipcMain.handle('kiri:restart-service', () => runSerialized(() => restartKiriService(dataRoot)));
    ipcMain.handle('kiri:restart-gateway', () => runSerialized(() => restartGatewayWorkerOnly(dataRoot)));
    ipcMain.handle('kiri:set-proxy-mode', (_e, mode: ProxyMode) =>
      runSerialized(() => setKiriProxyMode(dataRoot, mode)),
    );
    ipcMain.handle('kiri:set-tun-enabled', (_e, enabled: boolean) =>
      runSerialized(() => setKiriTunEnabled(dataRoot, Boolean(enabled))),
    );
    ipcMain.handle('kiri:set-system-proxy', (_e, enabled: boolean) =>
      runSerialized(() => setKiriSystemProxy(dataRoot, Boolean(enabled))),
    );
    ipcMain.handle('kiri:enable-autostart', () => runSerialized(() => enableKiriAutostart(dataRoot)));
    ipcMain.handle('kiri:disable-autostart', () => runSerialized(() => disableKiriAutostart(dataRoot)));
    ipcMain.handle('kiri:import-subscription', (_e, url: string) =>
      runSerialized(() => importKiriSubscription(dataRoot, url)),
    );
    ipcMain.handle('kiri:refresh-subscription', () =>
      runSerialized(() => refreshKiriSubscription(dataRoot)),
    );
    ipcMain.handle('kiri:select-node', (_e, tag: string) =>
      runSerialized(() => selectKiriManualNode(dataRoot, tag)),
    );
    ipcMain.handle('kiri:apply-auto-selection', (_e, scope: 'regions' | 'all', scanNow: boolean) =>
      runSerialized(() => applyKiriAutoSelection(dataRoot, scope, Boolean(scanNow))),
    );
    ipcMain.handle('kiri:probe-node-delay', (_e, tag: string) => probeSingleNodeDelay(dataRoot, tag));
    ipcMain.handle(
      'kiri:save-rules',
      (
        _e,
        directDomains: string[],
        foreignDomains: string[],
        domesticUpstream?: Record<string, unknown>,
        domesticDomains?: string[],
        defaultRoute?: DefaultRoute,
      ) =>
        runSerialized(async () =>
          saveKiriRules(dataRoot, directDomains, foreignDomains, domesticUpstream, domesticDomains, defaultRoute),
        ),
    );
    ipcMain.handle(
      'kiri:save-and-apply-rules',
      (
        _e,
        directDomains: string[],
        foreignDomains: string[],
        domesticUpstream?: Record<string, unknown>,
        domesticDomains?: string[],
        defaultRoute?: DefaultRoute,
      ) =>
        runSerialized(() =>
          saveAndApplyKiriRules(
            dataRoot,
            directDomains,
            foreignDomains,
            domesticUpstream,
            domesticDomains,
            defaultRoute,
          ),
        ),
    );
    ipcMain.handle('kiri:test-domestic-upstream', (_e, outbound: Record<string, unknown>) =>
      testDomesticUpstreamConnectivity(dataRoot, outbound),
    );
    ipcMain.handle('kiri:install-helper', () => runSerialized(() => installKiriHelperService(dataRoot)));
    ipcMain.handle('kiri:uninstall-helper', () => runSerialized(() => uninstallKiriHelperService(dataRoot)));
    ipcMain.handle('kiri:restart-elevated', () => launchElevatedSelf());
  };

  app.whenReady().then(async () => {
    if (cli.waitForPid > 0) {
      await waitForProcessExit(cli.waitForPid, 15_000);
    }

    const gotLock = app.requestSingleInstanceLock();
    if (!gotLock) {
      dialog.showMessageBoxSync({
        type: 'info',
        title: 'Kiri',
        message: 'Kiri 控制台已经在运行。\n\n请在任务栏或系统托盘中找到已打开的窗口。',
      });
      app.quit();
      return;
    }

    app.on('second-instance', () => {
      restoreMainWindow();
    });

    registerIpcHandlers();
    createMainWindow();
    createTray();
  });

  app.on('window-all-closed', () => {
    if (isQuitting) {
      app.quit();
    }
  });
}
