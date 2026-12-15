import { AppUpdateState } from './types';

export interface UpdateSettingsSummary {
  badge: string | null;
  badgeTone: 'accent' | 'ok' | 'danger' | null;
  description: string;
}

function normalizeVersionLabel(raw: string | null | undefined): string | null {
  const trimmed = String(raw ?? '').trim().replace(/^v/i, '');
  return trimmed ? `v${trimmed}` : null;
}

/**
 * Formats the settings card copy for an update state.
 * The badge carries the target version; the description carries only complementary
 * status context so the row does not repeat the same version or progress twice.
 */
export function formatUpdateSettingsSummary(
  state: AppUpdateState | null,
  currentVersion: string,
): UpdateSettingsSummary {
  const versionLabel = currentVersion.trim()
    ? `v${currentVersion.trim().replace(/^v/i, '')}`
    : 'v—';
  if (!state) {
    return { badge: null, badgeTone: null, description: `当前 ${versionLabel}` };
  }
  const target = normalizeVersionLabel(state.availableVersion);
  switch (state.phase) {
    case 'available':
      return {
        badge: target ? `新版本 ${target}` : '有更新',
        badgeTone: 'accent',
        description: state.canAutoUpdate ? '完成后自动重启' : '前往发布页下载',
      };
    case 'downloading':
      return {
        badge: target ? `新版本 ${target}` : '下载中',
        badgeTone: 'accent',
        description: '下载完成后自动安装',
      };
    case 'downloaded':
      return {
        badge: target ? `新版本 ${target}` : '待安装',
        badgeTone: 'accent',
        description: '准备安装',
      };
    case 'installing':
      return {
        badge: target ? `新版本 ${target}` : null,
        badgeTone: target ? 'accent' : null,
        description: '完成后自动重启',
      };
    case 'not-available':
      return {
        badge: '最新',
        badgeTone: 'ok',
        description: '已是最新版本',
      };
    case 'error':
      return { badge: '失败', badgeTone: 'danger', description: state.message };
    case 'checking':
      return { badge: null, badgeTone: null, description: '正在检查更新' };
    case 'idle':
    case 'unsupported':
    default:
      return {
        badge: null,
        badgeTone: null,
        description: state.message || `当前 ${versionLabel}`,
      };
  }
}
