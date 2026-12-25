import fs from 'node:fs';
import path from 'node:path';
import { AppUpdateState } from '../shared/types';

export const GITHUB_OWNER = 'zrishen';
export const GITHUB_REPO = 'kiri';
export const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;
export const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;

export type UpdaterProxyMode = 'system' | 'direct';

export interface UpdaterProxyModeInput {
  systemProxyEnabled: boolean;
  systemProxyOwnedByKiri: boolean;
  localGatewayPortOpen: boolean;
  hasProxyEnv: boolean;
}

/**
 * 决定更新请求使用哪个代理模式。
 * 系统代理和代理环境变量都未启用时直接连接，也就是走物理网卡（若开启 TUN 则由 TUN 透明接管），
 * 不能因为 Kiri 本地网关正在监听就私自借道本地代理。
 */
export function resolveUpdaterProxyMode(input: UpdaterProxyModeInput): UpdaterProxyMode {
  if (input.systemProxyEnabled && input.systemProxyOwnedByKiri && !input.localGatewayPortOpen) {
    return input.hasProxyEnv ? 'system' : 'direct';
  }
  if (input.systemProxyEnabled || input.hasProxyEnv) {
    return 'system';
  }
  return 'direct';
}

export interface AutoUpdateSupport {
  supported: boolean;
  reason: string | null;
}

export interface AutoUpdateSupportInput {
  platform: string;
  isPackaged: boolean;
  portableExecutableFile?: string | null;
  resourcesPath?: string | null;
  hasAppUpdateYml?: boolean;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver {
  const cleaned = String(raw || '').trim().replace(/^v/i, '');
  const [corePart, prePart] = cleaned.split('-', 2);
  const core = corePart.split('.').map((part) => {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
  const prerelease = prePart
    ? prePart
        .split('+')[0]
        .split('.')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  return {
    major: core[0] ?? 0,
    minor: core[1] ?? 0,
    patch: core[2] ?? 0,
    prerelease,
  };
}

/**
 * Compares two semantic version strings (with optional leading "v").
 * Returns > 0 if a > b, < 0 if a < b, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const va = parseSemver(a);
  const vb = parseSemver(b);

  if (va.major !== vb.major) return va.major - vb.major;
  if (va.minor !== vb.minor) return va.minor - vb.minor;
  if (va.patch !== vb.patch) return va.patch - vb.patch;

  // Release version > prerelease version
  if (va.prerelease.length === 0 && vb.prerelease.length === 0) return 0;
  if (va.prerelease.length === 0) return 1;
  if (vb.prerelease.length === 0) return -1;

  const len = Math.max(va.prerelease.length, vb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const pa = va.prerelease[i];
    const pb = vb.prerelease[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa) ? Number.parseInt(pa, 10) : null;
    const nb = /^\d+$/.test(pb) ? Number.parseInt(pb, 10) : null;
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return pa < pb ? -1 : 1;
  }
  return 0;
}

export function detectAutoUpdateSupport(input: AutoUpdateSupportInput): AutoUpdateSupport {
  if (input.platform !== 'win32') {
    return { supported: false, reason: '仅 Windows 安装版支持更新' };
  }
  if (!input.isPackaged) {
    return { supported: false, reason: '开发模式不支持应用内更新' };
  }
  if (String(input.portableExecutableFile || '').trim()) {
    return {
      supported: false,
      reason: '便携版不支持应用内更新',
    };
  }
  const hasConfig =
    typeof input.hasAppUpdateYml === 'boolean'
      ? input.hasAppUpdateYml
      : Boolean(input.resourcesPath && fs.existsSync(path.join(input.resourcesPath, 'app-update.yml')));
  if (!hasConfig) {
    return {
      supported: false,
      reason: '目录版不支持应用内更新',
    };
  }
  return { supported: true, reason: null };
}

export function normalizeReleaseNotes(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .map((item) => {
        if (!item || typeof item !== 'object') return '';
        const rec = item as { version?: unknown; note?: unknown };
        const note = typeof rec.note === 'string' ? rec.note.trim() : '';
        if (!note) return '';
        const ver = typeof rec.version === 'string' && rec.version.trim() ? `v${rec.version.replace(/^v/i, '')}\n` : '';
        return `${ver}${note}`;
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join('\n\n') : null;
  }
  return null;
}

export function formatUpdateError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const lower = raw.toLowerCase();

  if (
    lower.includes('404') ||
    lower.includes('no published versions') ||
    lower.includes('cannot find latest.yml') ||
    lower.includes('not found')
  ) {
    return '暂未找到可用版本';
  }
  if (lower.includes('sha512') || lower.includes('checksum') || lower.includes('hash')) {
    return '更新包完整性校验失败';
  }
  if (
    lower.includes('err_connection') ||
    lower.includes('err_timed_out') ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('err_proxy') ||
    lower.includes('err_name_not_resolved') ||
    lower.includes('etimedout') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('enotfound') ||
    lower.includes('network') ||
    lower.includes('eof')
  ) {
    return '网络或代理异常，请重试';
  }
  if (lower.includes('403') || lower.includes('rate limit')) {
    return '请求频率受限，请稍后重试';
  }
  return '更新失败，请稍后重试';
}

export function createInitialUpdateState(
  currentVersion: string,
  support: AutoUpdateSupport,
): AppUpdateState {
  return {
    phase: 'idle',
    currentVersion,
    availableVersion: null,
    releaseUrl: GITHUB_RELEASES_URL,
    releaseNotes: null,
    progressPercent: null,
    transferredBytes: null,
    totalBytes: null,
    bytesPerSecond: null,
    canAutoUpdate: support.supported,
    unsupportedReason: support.reason,
    message: support.supported ? '尚未检查更新' : support.reason || '当前运行模式不支持应用内覆盖更新',
    checkedAt: null,
  };
}

export interface UpdateInstallDecision {
  action: 'download' | 'install-downloaded' | 'not-available' | 'error';
  version: string | null;
  message: string;
}

export function resolveUpdateInstallAction(
  previous: { phase: string; availableVersion: string | null },
  rechecked: Pick<AppUpdateState, 'phase' | 'availableVersion' | 'message'>,
): UpdateInstallDecision {
  const version = rechecked.availableVersion ?? null;
  if (rechecked.phase === 'available') {
    if (
      previous.phase === 'downloaded' &&
      previous.availableVersion &&
      version &&
      previous.availableVersion === version
    ) {
      return { action: 'install-downloaded', version, message: '正在安装' };
    }
    return { action: 'download', version, message: '开始下载更新' };
  }
  if (previous.phase === 'downloaded' && previous.availableVersion && rechecked.phase === 'error') {
    // 已下载更新允许离线安装；只有重新检查成功并发现更新版本时才改走下载。
    return { action: 'install-downloaded', version: previous.availableVersion, message: '正在安装' };
  }
  if (rechecked.phase === 'not-available') {
    return {
      action: 'not-available',
      version: null,
      message: rechecked.message || '当前已是最新版本。',
    };
  }
  return {
    action: 'error',
    version: null,
    message: rechecked.message || '检查更新失败，请稍后重试。',
  };
}
