import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildHelperRespawnScript } from '../src/core/service-control';
import {
  callHelperAction,
  getHelperStatePath,
  HelperShutdownInfo,
  pingHelper,
  startHelperServer,
} from '../src/core/service-helper';
import {
  compareSemver,
  createInitialUpdateState,
  detectAutoUpdateSupport,
  formatUpdateError,
  normalizeReleaseNotes,
  resolveUpdateInstallAction,
  resolveUpdaterProxyMode,
} from '../src/core/updater-utils';
import { formatUpdateSettingsSummary } from '../src/shared/update-view';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Ignore transient Windows temp lock
    }
  }
});

describe('updater-utils', () => {
  it('compares semantic versions with optional v prefix and prereleases', () => {
    expect(compareSemver('1.0.1', '1.0.0')).toBeGreaterThan(0);
    expect(compareSemver('v1.2.0', '1.1.9')).toBeGreaterThan(0);
    expect(compareSemver('2.0.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0', 'v1.0.0')).toBe(0);
    expect(compareSemver('1.0.0', '1.0.1')).toBeLessThan(0);
    expect(compareSemver('1.1.0', '1.1.0-beta.1')).toBeGreaterThan(0);
    expect(compareSemver('1.1.0-beta.2', '1.1.0-beta.1')).toBeGreaterThan(0);
  });

  it('detects auto-update support across dev, portable, unpacked, and NSIS installed modes', () => {
    expect(
      detectAutoUpdateSupport({
        platform: 'win32',
        isPackaged: false,
      }).supported,
    ).toBe(false);

    expect(
      detectAutoUpdateSupport({
        platform: 'win32',
        isPackaged: true,
        portableExecutableFile: 'D:\\Tools\\Kiri.exe',
        hasAppUpdateYml: true,
      }).supported,
    ).toBe(false);

    expect(
      detectAutoUpdateSupport({
        platform: 'win32',
        isPackaged: true,
        hasAppUpdateYml: false,
      }).supported,
    ).toBe(false);

    expect(
      detectAutoUpdateSupport({
        platform: 'linux',
        isPackaged: true,
        hasAppUpdateYml: true,
      }).supported,
    ).toBe(false);

    expect(
      detectAutoUpdateSupport({
        platform: 'win32',
        isPackaged: true,
        hasAppUpdateYml: true,
      }),
    ).toEqual({ supported: true, reason: null });
  });

  it('normalizes release notes and formats friendly error messages', () => {
    expect(normalizeReleaseNotes('  修复节点测速  ')).toBe('修复节点测速');
    expect(
      normalizeReleaseNotes([
        { version: '1.0.2', note: '新增一键更新' },
        { version: '1.0.1', note: '修复路由' },
      ]),
    ).toBe('v1.0.2\n新增一键更新\n\nv1.0.1\n修复路由');
    expect(normalizeReleaseNotes('')).toBeNull();

    expect(formatUpdateError(new Error('HTTP 404 Not Found: latest.yml'))).toContain('暂未找到');
    expect(formatUpdateError(new Error('sha512 checksum mismatch'))).toContain('完整性校验失败');
    expect(formatUpdateError(new Error('ERR_CONNECTION_RESET'))).toContain('网络或代理');
    expect(formatUpdateError(new Error('API rate limit exceeded 403'))).toContain('频率受限');
  });

  it('uses direct physical NIC when TUN, system proxy and proxy env are all off', () => {
    // 即使本地网关仍在监听，未启用系统代理/代理环境变量时更新请求也不应借道本地代理。
    expect(
      resolveUpdaterProxyMode({
        systemProxyEnabled: false,
        systemProxyOwnedByKiri: false,
        localGatewayPortOpen: true,
        hasProxyEnv: false,
      }),
    ).toBe('direct');

    expect(
      resolveUpdaterProxyMode({
        systemProxyEnabled: false,
        systemProxyOwnedByKiri: false,
        localGatewayPortOpen: false,
        hasProxyEnv: false,
      }),
    ).toBe('direct');
  });

  it('follows explicit system proxy or proxy environment when enabled', () => {
    expect(
      resolveUpdaterProxyMode({
        systemProxyEnabled: true,
        systemProxyOwnedByKiri: false,
        localGatewayPortOpen: false,
        hasProxyEnv: false,
      }),
    ).toBe('system');

    expect(
      resolveUpdaterProxyMode({
        systemProxyEnabled: true,
        systemProxyOwnedByKiri: true,
        localGatewayPortOpen: true,
        hasProxyEnv: false,
      }),
    ).toBe('system');

    expect(
      resolveUpdaterProxyMode({
        systemProxyEnabled: false,
        systemProxyOwnedByKiri: false,
        localGatewayPortOpen: true,
        hasProxyEnv: true,
      }),
    ).toBe('system');
  });

  it('avoids a stale Kiri system proxy when the local gateway is not listening', () => {
    expect(
      resolveUpdaterProxyMode({
        systemProxyEnabled: true,
        systemProxyOwnedByKiri: true,
        localGatewayPortOpen: false,
        hasProxyEnv: false,
      }),
    ).toBe('direct');

    expect(
      resolveUpdaterProxyMode({
        systemProxyEnabled: true,
        systemProxyOwnedByKiri: true,
        localGatewayPortOpen: false,
        hasProxyEnv: true,
      }),
    ).toBe('system');
  });

  it('creates initial update state matching support mode', () => {
    const supported = createInitialUpdateState('1.0.0', { supported: true, reason: null });
    expect(supported.phase).toBe('idle');
    expect(supported.canAutoUpdate).toBe(true);
    expect(supported.currentVersion).toBe('1.0.0');

    const portable = createInitialUpdateState('1.0.0', {
      supported: false,
      reason: '便携版不支持原地覆盖更新',
    });
    expect(portable.canAutoUpdate).toBe(false);
    expect(portable.message).toContain('便携版');
  });

  it('rechecks latest version before downloading or installing a cached update', () => {
    expect(
      resolveUpdateInstallAction(
        { phase: 'available', availableVersion: '1.0.9' },
        { phase: 'available', availableVersion: '1.0.10', message: '发现新版本 v1.0.10' },
      ),
    ).toEqual({ action: 'download', version: '1.0.10', message: '开始下载更新' });

    expect(
      resolveUpdateInstallAction(
        { phase: 'downloaded', availableVersion: '1.0.9' },
        { phase: 'available', availableVersion: '1.0.10', message: '发现新版本 v1.0.10' },
      ),
    ).toEqual({ action: 'download', version: '1.0.10', message: '开始下载更新' });

    expect(
      resolveUpdateInstallAction(
        { phase: 'downloaded', availableVersion: '1.0.10' },
        { phase: 'available', availableVersion: '1.0.10', message: '发现新版本 v1.0.10' },
      ),
    ).toEqual({ action: 'install-downloaded', version: '1.0.10', message: '正在安装' });

    expect(
      resolveUpdateInstallAction(
        { phase: 'downloaded', availableVersion: '1.0.10' },
        { phase: 'error', availableVersion: null, message: '网络或代理异常，请重试' },
      ),
    ).toEqual({ action: 'install-downloaded', version: '1.0.10', message: '正在安装' });

    expect(
      resolveUpdateInstallAction(
        { phase: 'available', availableVersion: '1.0.9' },
        { phase: 'not-available', availableVersion: null, message: '当前已是最新版本' },
      ).action,
    ).toBe('not-available');

    expect(
      resolveUpdateInstallAction(
        { phase: 'available', availableVersion: '1.0.9' },
        { phase: 'error', availableVersion: null, message: '网络或代理异常，请重试' },
      ),
    ).toEqual({ action: 'error', version: null, message: '网络或代理异常，请重试' });
  });

  it('keeps update settings copy free of repeated version and progress text', () => {
    const base = createInitialUpdateState('1.0.4', { supported: true, reason: null });
    const available = formatUpdateSettingsSummary(
      { ...base, phase: 'available', availableVersion: '1.0.5' },
      '1.0.4',
    );
    expect(available.badge).toBe('新版本 v1.0.5');
    expect(available.description).not.toContain('1.0.5');
    expect(available.description).not.toContain('更新');
    expect(available.description).toContain('自动重启');

    const downloading = formatUpdateSettingsSummary(
      { ...base, phase: 'downloading', availableVersion: '1.0.5', progressPercent: 42 },
      '1.0.4',
    );
    expect(downloading.badge).toBe('新版本 v1.0.5');
    expect(downloading.description).not.toContain('1.0.5');
    expect(downloading.description).not.toContain('%');
    expect(downloading.description).not.toContain('…');
    expect(downloading.description).not.toContain('GitHub');

    const downloaded = formatUpdateSettingsSummary(
      { ...base, phase: 'downloaded', availableVersion: '1.0.5' },
      '1.0.4',
    );
    expect(downloaded.badge).toBe('新版本 v1.0.5');
    expect(downloaded.description).not.toContain('1.0.5');

    const manual = formatUpdateSettingsSummary(
      { ...base, phase: 'available', availableVersion: '1.0.5', canAutoUpdate: false },
      '1.0.4',
    );
    expect(manual.description).toContain('发布页');
    expect(manual.description).not.toContain('1.0.5');

    const latest = formatUpdateSettingsSummary(
      { ...base, phase: 'not-available', message: '当前已是最新版本' },
      '1.0.4',
    );
    expect(latest.badge).toBe('最新');
    expect(latest.description).toBe('已是最新版本');

    const failed = formatUpdateSettingsSummary(
      { ...base, phase: 'error', message: '网络或代理异常，请重试' },
      '1.0.4',
    );
    expect(failed.badge).toBe('失败');
    expect(failed.description).toBe('网络或代理异常，请重试');

    expect(formatUpdateSettingsSummary(null, '1.0.4').description).toBe('当前 v1.0.4');
  });
});

describe('helper shutdown for update', () => {
  it('stops service and exits helper without calling uninstall', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-update-helper-'));
    tempDirs.push(root);

    const stopMock = vi.fn(async () => ({ ok: true, message: '服务已停止。' }));
    const uninstallMock = vi.fn(async () => ({ ok: true, message: '已卸载' }));
    let shutdownInfo: HelperShutdownInfo | null = null;

    const handle = await startHelperServer({
      root,
      allowUnprivileged: true,
      onShutdownComplete: (info) => {
        shutdownInfo = info;
      },
      handlers: {
        start: async () => ({ ok: true, message: 'ok' }),
        stop: stopMock,
        restart: async () => ({ ok: true, message: 'ok' }),
        enableAutostart: async () => ({ ok: true, message: 'ok' }),
        disableAutostart: async () => ({ ok: true, message: 'ok' }),
        saveAndApplyRules: async () => ({ ok: true, message: 'ok' }),
        setTunEnabled: async () => ({ ok: true, message: 'ok' }),
        uninstall: uninstallMock,
      },
    });

    try {
      expect((await pingHelper(root, 500)).running).toBe(true);
      const res = await callHelperAction(
        root,
        '/action/shutdown',
        { restartAfterUpdate: true, watchPid: 12345 },
        5_000,
      );
      expect(res.ok).toBe(true);
      expect(stopMock).toHaveBeenCalledTimes(1);
      expect(uninstallMock).not.toHaveBeenCalled();

      const deadline = Date.now() + 3_000;
      while (!shutdownInfo && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(shutdownInfo).toEqual({ restartAfterUpdate: true, watchPid: 12345 });
      expect(fs.existsSync(getHelperStatePath(root))).toBe(false);
      expect((await pingHelper(root, 300)).running).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it('keeps the helper alive and reports failure when stopping the service fails', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-update-helper-fail-'));
    tempDirs.push(root);
    const stopMock = vi.fn(async () => ({ ok: false, message: 'stop timed out' }));
    let shutdownInfo: HelperShutdownInfo | null = null;
    const handle = await startHelperServer({
      root,
      allowUnprivileged: true,
      onShutdownComplete: (info) => {
        shutdownInfo = info;
      },
      handlers: {
        start: async () => ({ ok: true, message: 'ok' }),
        stop: stopMock,
        restart: async () => ({ ok: true, message: 'ok' }),
        enableAutostart: async () => ({ ok: true, message: 'ok' }),
        disableAutostart: async () => ({ ok: true, message: 'ok' }),
        saveAndApplyRules: async () => ({ ok: true, message: 'ok' }),
        setTunEnabled: async () => ({ ok: true, message: 'ok' }),
        uninstall: async () => ({ ok: true, message: 'ok' }),
      },
    });
    try {
      const res = await callHelperAction(
        root,
        '/action/shutdown',
        { restartAfterUpdate: true, watchPid: 9999 },
        5_000,
      );
      expect(res.ok).toBe(false);
      expect(res.message).toContain('stop timed out');
      expect((await pingHelper(root, 300)).running).toBe(true);
      expect(shutdownInfo).toBeNull();
      expect(fs.existsSync(getHelperStatePath(root))).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it('skips the duplicate service stop during helper shutdown for update', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-update-helper-skip-'));
    tempDirs.push(root);
    const stopMock = vi.fn(async () => ({ ok: true, message: 'stopped' }));
    let shutdownInfo: HelperShutdownInfo | null = null;
    const handle = await startHelperServer({
      root,
      allowUnprivileged: true,
      onShutdownComplete: (info) => {
        shutdownInfo = info;
      },
      handlers: {
        start: async () => ({ ok: true, message: 'ok' }),
        stop: stopMock,
        restart: async () => ({ ok: true, message: 'ok' }),
        enableAutostart: async () => ({ ok: true, message: 'ok' }),
        disableAutostart: async () => ({ ok: true, message: 'ok' }),
        saveAndApplyRules: async () => ({ ok: true, message: 'ok' }),
        setTunEnabled: async () => ({ ok: true, message: 'ok' }),
        uninstall: async () => ({ ok: true, message: 'ok' }),
      },
    });
    try {
      const res = await callHelperAction(
        root,
        '/action/shutdown',
        { restartAfterUpdate: true, watchPid: 4321, skipStop: true },
        5_000,
      );
      expect(res.ok).toBe(true);
      expect(stopMock).not.toHaveBeenCalled();
      const deadline = Date.now() + 3_000;
      while (!shutdownInfo && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(shutdownInfo).toEqual({ restartAfterUpdate: true, watchPid: 4321 });
    } finally {
      await handle.close();
    }
  });

  it('builds a hidden two-phase helper respawn script for zero-UAC updates', () => {
    const script = buildHelperRespawnScript('KiriHelper', 'Kiri', 30, 90, {
      watchPid: 12345,
      statePath: 'C:\\root\\state\\helper.json',
      logPath: 'C:\\root\\logs\\helper.log',
      sinceMs: 1_700_000_000_000,
    });
    expect(script).toContain('$watchPid = 12345');
    expect(script).toContain('$since = [DateTimeOffset]::FromUnixTimeMilliseconds(1700000000000).LocalDateTime');
    expect(script).toContain("$statePath = 'C:\\root\\state\\helper.json'");
    expect(script).toContain("$logPath = 'C:\\root\\logs\\helper.log'");
    expect(script).toContain("Get-Process -Id $watchPid");
    expect(script).toContain("Get-Process -Name 'Kiri'");
    expect(script).toContain("Start-ScheduledTask -TaskName 'KiriHelper'");
    expect(script).toContain('while ((Get-Date) -lt $startDeadline)');
    // Retry the existing scheduled task only after confirming the new GUI exists,
    // and stop once a freshly started helper writes its state file.
    expect(script.indexOf('new GUI detected=')).toBeLessThan(
      script.indexOf("Start-ScheduledTask -TaskName 'KiriHelper'"),
    );
    expect(script.indexOf('Test-Path -LiteralPath $statePath')).toBeLessThan(
      script.indexOf("Start-ScheduledTask -TaskName 'KiriHelper'"),
    );
  });

  it('keeps the process-name fallback when no watch pid is supplied', () => {
    const script = buildHelperRespawnScript('KiriHelper', 'Kiri', 30, 90);
    expect(script).toContain('$watchPid = 0');
    expect(script).toContain("if (-not (Get-Process -Name 'Kiri'");
    expect(script).toContain("Start-ScheduledTask -TaskName 'KiriHelper'");
  });
});
