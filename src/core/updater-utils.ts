import fs from 'node:fs';
import path from 'node:path';
import { AppUpdateState } from '../shared/types';

export const GITHUB_OWNER = 'zrishen';
export const GITHUB_REPO = 'kiri';
export const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;
export const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;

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
    return { supported: false, reason: '仅 Windows 安装版支持应用内一键更新。' };
  }
  if (!input.isPackaged) {
    return { supported: false, reason: '当前为开发模式，可检测版本并前往 GitHub 发布页。' };
  }
  if (String(input.portableExecutableFile || '').trim()) {
    return {
      supported: false,
      reason: '当前为便携版，不支持原地覆盖更新；请改用安装版或前往发布页下载。',
    };
  }
  const hasConfig =
    typeof input.hasAppUpdateYml === 'boolean'
      ? input.hasAppUpdateYml
      : Boolean(input.resourcesPath && fs.existsSync(path.join(input.resourcesPath, 'app-update.yml')));
  if (!hasConfig) {
    return {
      supported: false,
      reason: '当前为未安装解压目录，请通过安装包（Kiri-Setup）安装后使用一键更新。',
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
    return '暂未找到已发布的线上版本。';
  }
  if (lower.includes('sha512') || lower.includes('checksum') || lower.includes('hash')) {
    return '更新包完整性校验失败，请稍后重试。';
  }
  if (
    lower.includes('err_connection') ||
    lower.includes('err_timed_out') ||
    lower.includes('err_proxy') ||
    lower.includes('err_name_not_resolved') ||
    lower.includes('etimedout') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('enotfound') ||
    lower.includes('network') ||
    lower.includes('eof')
  ) {
    return '连接 GitHub Releases 失败，请检查网络或代理状态后重试。';
  }
  if (lower.includes('403') || lower.includes('rate limit')) {
    return 'GitHub 接口请求频率受限，请稍后再试。';
  }
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  if (!singleLine) return '更新过程发生未知错误。';
  return singleLine.length > 120 ? `${singleLine.slice(0, 120)}…` : singleLine;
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
