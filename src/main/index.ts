import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Tray } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { appendRotatingLog } from '../core/atomic-fs';
import {
  applyKiriAutoSelection,
  collectDashboardSnapshot,
  disableKiriAutostart,
  enableKiriAutostart,
  ensureKiriServiceRunning,
  importKiriSubscription,
  installKiriHelperService,
  probeNodeDelays,
  probeSingleNodeDelay,
  refreshKiriSubscription,
  restartGatewayWorkerOnly,
  restartKiriService,
  runKiriHelperDaemon,
  saveAndApplyKiriRules,
  saveAndApplyVirtualLan,
  saveKiriRules,
  selectKiriManualNode,
  setKiriProxyMode,
  setKiriSystemProxy,
  setKiriTunEnabled,
  shutdownHelperForUpdate,
  startKiriService,
  stopKiriService,
  testDomesticUpstreamConnectivity,
  uninstallKiriHelperService,
  writeDiagnosticSnapshot,
} from '../core/service-control';
import { loadNodeDelays } from '../core/node-delays';
import { shouldShowMainWindowOnStartup } from '../core/gui-startup';
import { createSerialQueue } from '../core/serial-queue';
import { resolveDataRoot, saveRememberedRoot } from '../core/settings';
import { runSupervisor } from '../core/supervisor';
import { ActionResponse, DefaultRoute, ProxyMode, VirtualLanSettings } from '../shared/types';
import { AppUpdaterController, createAppUpdater } from './updater';

interface CliOptions {
  root: string | null;
  snapshot: string | null;
  supervisor: boolean;
  helper: boolean;
  allowUnprivilegedTest: boolean;
  noUpdateCheck: boolean;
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
    noUpdateCheck: argv.includes('--no-update-check'),
    instance,
    waitForPid,
  };
}

function isPidRunning(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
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
  let appUpdater: AppUpdaterController | null = null;
  let quitRequested = false;
  let quitReady = false;
  let skipStopOnQuit = false;
  let launchStarting = false;
  const runSerialized = createSerialQueue();

  const readStatusFile = (): { phase: string; updatedAt: string } => {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(path.join(dataRoot, 'state', 'status.json'), 'utf-8'),
      ) as { Phase?: unknown; UpdatedAt?: unknown };
      return {
        phase: typeof parsed.Phase === 'string' ? parsed.Phase : '',
        updatedAt: typeof parsed.UpdatedAt === 'string' ? parsed.UpdatedAt : '',
      };
    } catch {
      return { phase: '', updatedAt: '' };
    }
  };

  const settleSoon = <T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(fallback), timeoutMs);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        () => {
          clearTimeout(timer);
          resolve(fallback);
        },
      );
    });

  // 控制台生命周期即网关生命周期：启动时拉起服务，退出前停止服务。
  const requestQuit = () => {
    if (quitRequested || quitReady) return;
    quitRequested = true;
    mainWindow?.hide();
    void (async () => {
      if (!skipStopOnQuit) {
        // 排在已提交的启动/重启动作之后，避免停止信号被随后启动的守护进程忽略。
        const res = await settleSoon(
          runSerialized(() => stopKiriService(dataRoot)),
          30_000,
          { ok: false, message: '等待服务停止超时' },
        );
        appendRotatingLog(
          path.join(dataRoot, 'logs', 'gui.log'),
          res.ok ? 'Action: stopService (on quit)' : `Action: stopService (on quit) failed: ${res.message}`,
        );
      }
      if (tray) {
        tray.destroy();
        tray = null;
      }
      quitReady = true;
      app.quit();
    })();
  };

  const restoreMainWindow = (reason = 'restore') => {
    if (!mainWindow) return;
    const wasVisible = mainWindow.isVisible();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.setSkipTaskbar(false);
    mainWindow.show();
    mainWindow.focus();
    if (!wasVisible) {
      appendRotatingLog(path.join(dataRoot, 'logs', 'gui.log'), `Window shown (${reason})`);
    }
  };

  const launchElevatedSelf = (): Promise<ActionResponse> => {
    return new Promise((resolve) => {
      const targetExe = String(process.env.PORTABLE_EXECUTABLE_FILE || '').trim() || process.execPath;
      const args: string[] = [];
      if (!app.isPackaged && !process.env.PORTABLE_EXECUTABLE_FILE) {
        args.push(path.resolve(__dirname, '..', '..'));
      }
      args.push('--root', dataRoot, '--wait-for-pid', String(process.pid), '--show');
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
          skipStopOnQuit = true;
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
    mainWindow.setSkipTaskbar(true);
    const showOnStartup = shouldShowMainWindowOnStartup(process.argv);
    let startupShown = false;
    const revealOnStartup = (reason: string) => {
      if (!showOnStartup || startupShown || !mainWindow) return;
      startupShown = true;
      restoreMainWindow(`startup-${reason}`);
    };
    // 默认显示主窗口；开机自启/后台启动通过 --hidden 驻留托盘，--show 可强制显示。
    const showFallback = showOnStartup ? setTimeout(() => revealOnStartup('fallback'), 5000) : null;
    showFallback?.unref?.();
    mainWindow.once('ready-to-show', () => {
      if (showFallback) clearTimeout(showFallback);
      if (showOnStartup) {
        revealOnStartup('ready-to-show');
      } else if (mainWindow && !mainWindow.isVisible()) {
        appendRotatingLog(path.join(dataRoot, 'logs', 'gui.log'), 'Window ready (hidden to tray)');
      }
    });
    mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl) => {
      appendRotatingLog(
        path.join(dataRoot, 'logs', 'gui.log'),
        `Window load failed: ${errorCode} ${errorDescription} ${validatedUrl}`,
      );
      revealOnStartup('load-failed');
    });

    const devServerUrl = process.env.KIRI_DEV_URL;
    if (devServerUrl) {
      void mainWindow.loadURL(devServerUrl);
    } else {
      void mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
    }
    if (!showOnStartup) {
      appendRotatingLog(path.join(dataRoot, 'logs', 'gui.log'), 'Window created (hidden to tray)');
    }

    mainWindow.on('close', (event) => {
      if (quitReady) return;
      event.preventDefault();
      if (quitRequested) return;
      // 由渲染进程统一隐藏到托盘。
      mainWindow?.webContents.send('kiri:close-attempt');
      appendRotatingLog(path.join(dataRoot, 'logs', 'gui.log'), 'Window close deferred to renderer');
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  };

  const createTray = () => {
    if (tray) return;
    const iconPath = resolveAssetPath('kiri.ico');
    const icon = fs.existsSync(iconPath)
      ? nativeImage.createFromPath(iconPath)
      : nativeImage.createFromPath(resolveAssetPath('kiri.png'));
    tray = new Tray(icon);
    tray.setToolTip('Kiri');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '打开主界面', click: () => restoreMainWindow('tray-menu') },
        { type: 'separator' },
        { label: '退出 Kiri', click: () => requestQuit() },
      ]),
    );
    tray.on('click', () => restoreMainWindow('tray-click'));
    appendRotatingLog(path.join(dataRoot, 'logs', 'gui.log'), 'Tray created');
  };

  const registerIpcHandlers = () => {
    ipcMain.handle('kiri:get-dashboard', (_e, forceFull: boolean) =>
      collectDashboardSnapshot(dataRoot, Boolean(forceFull), { launchStarting }),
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
    ipcMain.handle('kiri:probe-node-delays', (_e, tags: string[]) => probeNodeDelays(dataRoot, tags));
    ipcMain.handle('kiri:get-node-delays', () => loadNodeDelays(dataRoot));
    ipcMain.handle(
      'kiri:save-rules',
      (
        _e,
        directDomains: string[],
        foreignDomains: string[],
        domesticUpstream?: Record<string, unknown>,
        domesticDomains?: string[],
        defaultRoute?: DefaultRoute,
        sakuraViaDomestic?: boolean,
      ) =>
        runSerialized(async () =>
          saveKiriRules(
            dataRoot,
            directDomains,
            foreignDomains,
            domesticUpstream,
            domesticDomains,
            defaultRoute,
            sakuraViaDomestic,
          ),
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
        sakuraViaDomestic?: boolean,
      ) =>
        runSerialized(() =>
          saveAndApplyKiriRules(
            dataRoot,
            directDomains,
            foreignDomains,
            domesticUpstream,
            domesticDomains,
            defaultRoute,
            sakuraViaDomestic,
          ),
        ),
    );
    ipcMain.handle('kiri:test-domestic-upstream', (_e, outbound: Record<string, unknown>) =>
      testDomesticUpstreamConnectivity(dataRoot, outbound),
    );
    ipcMain.handle('kiri:save-and-apply-lan', (_e, lan: VirtualLanSettings) =>
      runSerialized(() => saveAndApplyVirtualLan(dataRoot, lan)),
    );
    ipcMain.handle('kiri:install-helper', () => runSerialized(() => installKiriHelperService(dataRoot)));
    ipcMain.handle('kiri:uninstall-helper', () => runSerialized(() => uninstallKiriHelperService(dataRoot)));
    ipcMain.handle('kiri:restart-elevated', () => launchElevatedSelf());
    ipcMain.handle('kiri:get-app-info', () => ({
      version: app.getVersion(),
      license: 'GPL-3.0-or-later',
    }));
    ipcMain.handle('kiri:get-update-state', () => appUpdater?.getState());
    ipcMain.handle('kiri:check-updates', () => appUpdater?.checkForUpdates(false));
    ipcMain.handle('kiri:start-update', () =>
      appUpdater ? appUpdater.startUpdateAndInstall() : { ok: false, message: '更新器尚未就绪。' },
    );
    ipcMain.handle('kiri:open-release-page', () =>
      appUpdater ? appUpdater.openReleasePage() : { ok: false, message: '更新器尚未就绪。' },
    );
    ipcMain.on('kiri:hide-window', () => {
      mainWindow?.hide();
      mainWindow?.setSkipTaskbar(true);
      appendRotatingLog(path.join(dataRoot, 'logs', 'gui.log'), 'Window hidden to tray');
    });
  };

  app.whenReady().then(async () => {
    if (cli.waitForPid > 0) {
      await waitForProcessExit(cli.waitForPid, 15_000);
    }

    const gotLock = app.requestSingleInstanceLock();
    if (!gotLock) {
      // 第二个实例只负责唤醒已运行的控制台，退出时不能停止网关。
      skipStopOnQuit = true;
      app.quit();
      return;
    }

    app.on('second-instance', () => {
      restoreMainWindow('second-instance');
    });

    appUpdater = createAppUpdater({
      dataRoot,
      onStateChange: (nextState) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('kiri:update-state', nextState);
        }
      },
      prepareForInstall: async () => {
        quitRequested = true;
        skipStopOnQuit = true;
        const stopRes = await settleSoon(
          runSerialized(() => stopKiriService(dataRoot)),
          30_000,
          { ok: false, message: '等待服务停止超时' },
        );
        appendRotatingLog(
          path.join(dataRoot, 'logs', 'gui.log'),
          stopRes.ok ? 'Action: stopService (for update)' : `Action: stopService (for update) failed: ${stopRes.message}`,
        );
        const helperRes = await settleSoon(
          shutdownHelperForUpdate(dataRoot, {
            restartAfterUpdate: true,
            watchPid: process.pid,
            skipServiceStop: stopRes.ok,
          }),
          8_000,
          {
            ok: false,
            message: '等待后台服务释放超时',
          },
        );
        appendRotatingLog(
          path.join(dataRoot, 'logs', 'gui.log'),
          helperRes.ok
            ? 'Action: shutdownHelper (for update)'
            : `Action: shutdownHelper (for update) warning: ${helperRes.message}`,
        );
        if (tray) {
          tray.destroy();
          tray = null;
        }
        quitReady = true;
      },
    });

    registerIpcHandlers();
    createMainWindow();
    createTray();
    if (!cli.noUpdateCheck) {
      const startupUpdateTimer = setTimeout(() => {
        appendRotatingLog(path.join(dataRoot, 'logs', 'gui.log'), 'Updater: startup check requested');
        void appUpdater?.checkForUpdates(true);
      }, 15_000);
      startupUpdateTimer.unref?.();
    }
    launchStarting = true;
    const statusBeforeLaunch = readStatusFile();
    void runSerialized(() => ensureKiriServiceRunning(dataRoot))
      .then(async (res) => {
        if (!res.ok) {
          appendRotatingLog(path.join(dataRoot, 'logs', 'gui.log'), `Action: startService (on launch) skipped: ${res.message}`);
          if (mainWindow && mainWindow.isVisible()) {
            void dialog.showMessageBox(mainWindow, {
              type: 'warning',
              title: 'Kiri 服务未能启动',
              message: res.message,
            });
          } else if (tray) {
            try {
              tray.displayBalloon({
                iconType: 'warning',
                title: 'Kiri 服务未能启动',
                content: res.message,
              });
            } catch {
              // 托盘气泡不可用时仅记录日志。
            }
          }
          return;
        }
        appendRotatingLog(path.join(dataRoot, 'logs', 'gui.log'), 'Action: startService (on launch)');
        if (res.message === '服务已在运行。') return;
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline && !quitRequested) {
          const status = readStatusFile();
          if (status.updatedAt && status.updatedAt !== statusBeforeLaunch.updatedAt) break;
          await new Promise((r) => setTimeout(r, 300));
        }
      })
      .catch((err) => {
        appendRotatingLog(
          path.join(dataRoot, 'logs', 'gui.log'),
          `Action: startService (on launch) failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        launchStarting = false;
      });
  });

  app.on('before-quit', (event) => {
    if (quitReady) return;
    event.preventDefault();
    requestQuit();
  });

  app.on('window-all-closed', () => {
    if (quitReady) {
      app.quit();
    }
  });
}
