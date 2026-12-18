import { app, session, shell } from 'electron';
import { autoUpdater, ProgressInfo, UpdateInfo } from 'electron-updater';
import path from 'node:path';
import { appendRotatingLog } from '../core/atomic-fs';
import { probeTcpPort } from '../core/network';
import { loadSettings } from '../core/settings';
import { getWindowsSystemProxyAsync } from '../core/system-proxy';
import {
  compareSemver,
  createInitialUpdateState,
  detectAutoUpdateSupport,
  formatUpdateError,
  GITHUB_LATEST_RELEASE_API,
  GITHUB_RELEASES_URL,
  normalizeReleaseNotes,
} from '../core/updater-utils';
import { ActionResponse, AppUpdateState } from '../shared/types';

export interface AppUpdaterOptions {
  dataRoot: string;
  onStateChange: (state: AppUpdateState) => void;
  prepareForInstall: () => Promise<void>;
}

export interface AppUpdaterController {
  getState(): AppUpdateState;
  checkForUpdates(silent?: boolean): Promise<AppUpdateState>;
  startUpdateAndInstall(): Promise<ActionResponse>;
  openReleasePage(): Promise<ActionResponse>;
}

function hasProxyEnv(): boolean {
  return Boolean(
    String(
      process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.HTTP_PROXY ||
        process.env.http_proxy ||
        process.env.ALL_PROXY ||
        process.env.all_proxy ||
        '',
    ).trim(),
  );
}

async function configureSessionProxy(targetSession: Electron.Session, dataRoot: string): Promise<void> {
  try {
    const settings = loadSettings(dataRoot, false);
    const sysProxy = await getWindowsSystemProxyAsync(settings.PublicPort);
    const kiriPortOpen = await probeTcpPort('127.0.0.1', settings.PublicPort, 350);
    // 异常关机可能残留指向 Kiri 网关但网关尚未启动；不要用一个已失效的本地代理做更新检查。
    if (sysProxy.enabled && sysProxy.ownedByKiri && !kiriPortOpen) {
      if (hasProxyEnv()) {
        await targetSession.setProxy({ mode: 'system' });
      } else {
        await targetSession.setProxy({ mode: 'direct' });
      }
      return;
    }
    // 系统代理或显式环境变量已启用时，直接跟随系统代理；
    // 否则若 Kiri 本地网关正在运行且未开启 TUN，自动借道 Kiri 网关访问 GitHub Releases。
    if (sysProxy.enabled || hasProxyEnv()) {
      await targetSession.setProxy({ mode: 'system' });
      return;
    }
    const tunEnabled = settings.TunEnabled !== false;
    if (!tunEnabled && kiriPortOpen) {
      const proxyRules = `http=127.0.0.1:${settings.PublicPort};https=127.0.0.1:${settings.PublicPort}`;
      await targetSession.setProxy({ proxyRules, proxyBypassRules: '<local>' });
      return;
    }
    await targetSession.setProxy({ mode: 'system' });
  } catch {
    // 代理探测失败时不阻塞更新检查
  }
}

export function createAppUpdater(options: AppUpdaterOptions): AppUpdaterController {
  const { dataRoot, onStateChange, prepareForInstall } = options;
  const logPath = path.join(dataRoot, 'logs', 'gui.log');
  const currentVersion = app.getVersion();
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || '';
  const support = detectAutoUpdateSupport({
    platform: process.platform,
    isPackaged: app.isPackaged,
    portableExecutableFile: process.env.PORTABLE_EXECUTABLE_FILE,
    resourcesPath,
  });

  let state: AppUpdateState = createInitialUpdateState(currentVersion, support);
  let checkingPromise: Promise<AppUpdateState> | null = null;
  let installing = false;
  let installWhenDownloaded = false;
  let silentCheckActive = false;

  const log = (msg: string) => {
    appendRotatingLog(logPath, `Updater: ${msg}`);
  };

  const emit = (patch: Partial<AppUpdateState>) => {
    state = { ...state, ...patch };
    onStateChange({ ...state });
  };

  const runInstall = async () => {
    if (installing) return;
    installing = true;
    installWhenDownloaded = false;
    emit({
      phase: 'installing',
      progressPercent: 100,
      message: '正在安装更新',
    });
    log(`Preparing to quit and install v${state.availableVersion || 'unknown'}`);
    try {
      await prepareForInstall();
    } catch (err) {
      log(`prepareForInstall warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      // isSilent=true（NSIS /S 静默覆盖），isForceRunAfter=true（装完自动拉起新版）
      autoUpdater.quitAndInstall(true, true);
    } catch (err) {
      installing = false;
      const formatted = formatUpdateError(err);
      log(`quitAndInstall failed: ${formatted}`);
      emit({
        phase: 'error',
        message: `启动安装程序失败：${formatted}`,
      });
    }
  };

  if (support.supported) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowPrerelease = false;
    autoUpdater.logger = {
      info: (msg: unknown) => log(String(msg)),
      warn: (msg: unknown) => log(`WARN ${String(msg)}`),
      error: (msg: unknown) => log(`ERROR ${String(msg)}`),
      debug: () => undefined,
    };

    autoUpdater.on('checking-for-update', () => {
      if (!silentCheckActive) {
        emit({
          phase: 'checking',
          message: '正在检查更新',
          progressPercent: null,
          transferredBytes: null,
          totalBytes: null,
          bytesPerSecond: null,
        });
      }
    });

    autoUpdater.on('update-available', (info: UpdateInfo) => {
      const ver = String(info.version || '').trim();
      const releaseUrl = ver
        ? `${GITHUB_RELEASES_URL}/tag/v${ver.replace(/^v/i, '')}`
        : GITHUB_RELEASES_URL;
      log(`Update available: v${ver}`);
      emit({
        phase: 'available',
        availableVersion: ver || null,
        releaseUrl,
        releaseNotes: normalizeReleaseNotes(info.releaseNotes),
        progressPercent: null,
        transferredBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        message: ver ? `发现新版本 v${ver}` : '发现新版本',
        checkedAt: new Date().toISOString(),
      });
    });

    autoUpdater.on('update-not-available', () => {
      log(`Already up to date (v${currentVersion})`);
      emit({
        phase: 'not-available',
        availableVersion: null,
        releaseNotes: null,
        progressPercent: null,
        transferredBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        message: '当前已是最新版本',
        checkedAt: new Date().toISOString(),
      });
    });

    autoUpdater.on('download-progress', (progress: ProgressInfo) => {
      const pct = Number.isFinite(progress.percent)
        ? Math.max(0, Math.min(100, Math.round(progress.percent)))
        : null;
      emit({
        phase: 'downloading',
        progressPercent: pct,
        transferredBytes: Number.isFinite(progress.transferred) ? progress.transferred : null,
        totalBytes: Number.isFinite(progress.total) ? progress.total : null,
        bytesPerSecond: Number.isFinite(progress.bytesPerSecond) ? progress.bytesPerSecond : null,
        message: '正在下载更新',
      });
    });

    autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
      const ver = String(info.version || state.availableVersion || '').trim();
      log(`Update downloaded: v${ver}`);
      emit({
        phase: 'downloaded',
        availableVersion: ver || state.availableVersion,
        progressPercent: 100,
        message: '已下载完成，准备安装',
      });
      if (installWhenDownloaded) {
        void runInstall();
      }
    });

    autoUpdater.on('error', (err: Error) => {
      const formatted = formatUpdateError(err);
      log(`Error: ${err?.message || String(err)}`);
      installWhenDownloaded = false;
      if (silentCheckActive && state.phase === 'idle') {
        return;
      }
      emit({
        phase: 'error',
        progressPercent: null,
        transferredBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        message: formatted,
        checkedAt: new Date().toISOString(),
      });
    });
  }

  const checkViaGithubApi = async (silent: boolean): Promise<AppUpdateState> => {
    if (!silent) {
      emit({
        phase: 'checking',
        message: '正在检查更新',
      });
    }
    const checkSession = session.fromPartition('kiri-updater-check');
    await configureSessionProxy(checkSession, dataRoot);
    try {
      const resp = await checkSession.fetch(GITHUB_LATEST_RELEASE_API, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `Kiri/${currentVersion}`,
        },
      });
      if (resp.status === 404) {
        if (!silent) {
          emit({
            phase: 'not-available',
            availableVersion: null,
            message: '暂未找到已发布的线上版本',
            checkedAt: new Date().toISOString(),
          });
        }
        return { ...state };
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as {
        tag_name?: string;
        html_url?: string;
        body?: string;
      };
      const tag = String(data.tag_name || '').trim().replace(/^v/i, '');
      const htmlUrl = String(data.html_url || '').trim() || GITHUB_RELEASES_URL;
      if (tag && compareSemver(tag, currentVersion) > 0) {
        log(`GitHub API detected newer release: v${tag} (auto-update unsupported in current mode)`);
        emit({
          phase: 'available',
          availableVersion: tag,
          releaseUrl: htmlUrl,
          releaseNotes: normalizeReleaseNotes(data.body),
          message: `发现新版本 v${tag}`,
          checkedAt: new Date().toISOString(),
        });
      } else {
        emit({
          phase: 'not-available',
          availableVersion: null,
          releaseUrl: GITHUB_RELEASES_URL,
          releaseNotes: null,
          message: '当前已是最新版本',
          checkedAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      const formatted = formatUpdateError(err);
      log(`Fallback check failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!silent) {
        emit({
          phase: 'error',
          message: formatted,
          checkedAt: new Date().toISOString(),
        });
      }
    }
    return { ...state };
  };

  const checkForUpdates = (silent = false): Promise<AppUpdateState> => {
    if (state.phase === 'downloading' || state.phase === 'installing') {
      return Promise.resolve({ ...state });
    }
    if (checkingPromise) {
      return checkingPromise;
    }

    const run = async (): Promise<AppUpdateState> => {
      silentCheckActive = silent;
      try {
        if (!support.supported) {
          return await checkViaGithubApi(silent);
        }
        await configureSessionProxy(autoUpdater.netSession, dataRoot);
        await autoUpdater.checkForUpdates();
        return { ...state };
      } catch (err) {
        const formatted = formatUpdateError(err);
        log(`checkForUpdates failed: ${err instanceof Error ? err.message : String(err)}`);
        if (!silent) {
          emit({
            phase: 'error',
            message: formatted,
            checkedAt: new Date().toISOString(),
          });
        }
        return { ...state };
      } finally {
        silentCheckActive = false;
      }
    };

    checkingPromise = run().finally(() => {
      checkingPromise = null;
    });
    return checkingPromise;
  };

  const startUpdateAndInstall = async (): Promise<ActionResponse> => {
    if (!support.supported) {
      await shell.openExternal(state.releaseUrl || GITHUB_RELEASES_URL);
      return { ok: true, message: '已打开下载页面' };
    }
    if (state.phase === 'installing') {
      return { ok: true, message: '正在安装' };
    }
    if (state.phase === 'downloading') {
      installWhenDownloaded = true;
      return { ok: true, message: '正在下载更新' };
    }
    if (state.phase === 'downloaded') {
      void runInstall();
      return { ok: true, message: '正在安装' };
    }

    try {
      await configureSessionProxy(autoUpdater.netSession, dataRoot);
      if (state.phase !== 'available') {
        const checked = await checkForUpdates(false);
        if (checked.phase !== 'available') {
          return {
            ok: checked.phase === 'not-available',
            message: checked.message || '当前已是最新版本。',
          };
        }
      }
      installWhenDownloaded = true;
      emit({
        phase: 'downloading',
        progressPercent: 0,
        transferredBytes: 0,
        totalBytes: null,
        bytesPerSecond: null,
        message: '正在下载更新',
      });
      log(`Starting one-click download and install for v${state.availableVersion || 'unknown'}`);
      // 异步触发下载，进度与完成由事件驱动；下载完成后自动进入 runInstall()
      void autoUpdater.downloadUpdate().catch((err) => {
        installWhenDownloaded = false;
        const formatted = formatUpdateError(err);
        log(`downloadUpdate failed: ${err instanceof Error ? err.message : String(err)}`);
        emit({
          phase: 'error',
          progressPercent: null,
          transferredBytes: null,
          totalBytes: null,
          bytesPerSecond: null,
          message: formatted,
        });
      });
      return { ok: true, message: '开始下载更新' };
    } catch (err) {
      installWhenDownloaded = false;
      const formatted = formatUpdateError(err);
      emit({ phase: 'error', message: formatted });
      return { ok: false, message: formatted };
    }
  };

  const openReleasePage = async (): Promise<ActionResponse> => {
    try {
      await shell.openExternal(state.releaseUrl || GITHUB_RELEASES_URL);
      return { ok: true, message: '已打开下载页面' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  };

  return {
    getState: () => ({ ...state }),
    checkForUpdates,
    startUpdateAndInstall,
    openReleasePage,
  };
}
