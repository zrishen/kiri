import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface RendererUrlPolicy {
  devServerUrl?: string | null;
  indexFilePath: string;
}

export function isAllowedRendererUrl(rawUrl: string, policy: RendererUrlPolicy): boolean {
  try {
    const target = new URL(rawUrl);
    if (policy.devServerUrl) {
      const dev = new URL(policy.devServerUrl);
      if (
        (target.protocol === 'http:' || target.protocol === 'https:') &&
        target.origin === dev.origin
      ) {
        return true;
      }
    }
    if (target.protocol !== 'file:') return false;
    const indexUrl = pathToFileURL(path.resolve(policy.indexFilePath));
    return target.pathname.toLowerCase() === indexUrl.pathname.toLowerCase();
  } catch {
    return false;
  }
}

const PROXY_MODES = new Set(['Rule', 'Direct', 'Domestic', 'Foreign']);
const DEFAULT_ROUTES = new Set(['direct', 'domestic', 'foreign', 'geoip']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSmallObject(value: unknown, maxBytes = 262_144): boolean {
  if (!isPlainObject(value)) return false;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8') <= maxBytes;
  } catch {
    return false;
  }
}

function isStringArray(value: unknown, maxItems: number, maxLength = 1024): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maxItems &&
    value.every((item) => typeof item === 'string' && item.length <= maxLength)
  );
}

function isShortString(value: unknown, maxLength = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function validateNoArgs(args: unknown[]): string | null {
  return args.length === 0 ? null : '无效的 IPC 参数。';
}

function validateBooleanArg(args: unknown[]): string | null {
  return args.length === 1 && typeof args[0] === 'boolean' ? null : '无效的 IPC 参数。';
}

function validateRulesArgs(args: unknown[]): string | null {
  if (args.length < 2 || args.length > 6) return '无效的规则参数。';
  const [direct, foreign, domesticUpstream, domesticDomains, defaultRoute, sakuraViaDomestic] = args;
  if (!isStringArray(direct, 50_000) || !isStringArray(foreign, 50_000)) {
    return '无效的域名列表。';
  }
  if (domesticUpstream !== undefined && !isSmallObject(domesticUpstream)) {
    return '无效的国内代理配置。';
  }
  if (domesticDomains !== undefined && !isStringArray(domesticDomains, 50_000)) {
    return '无效的国内代理域名列表。';
  }
  if (
    defaultRoute !== undefined &&
    (typeof defaultRoute !== 'string' || !DEFAULT_ROUTES.has(defaultRoute))
  ) {
    return '无效的兜底路由。';
  }
  if (sakuraViaDomestic !== undefined && typeof sakuraViaDomestic !== 'boolean') {
    return '无效的节点拨号选项。';
  }
  return null;
}

export function validateRendererIpcArgs(channel: string, args: unknown[]): string | null {
  switch (channel) {
    case 'kiri:get-dashboard':
      return args.length <= 1 && (args[0] === undefined || typeof args[0] === 'boolean')
        ? null
        : '无效的 IPC 参数。';
    case 'kiri:start-service':
    case 'kiri:stop-service':
    case 'kiri:restart-service':
    case 'kiri:restart-gateway':
    case 'kiri:enable-autostart':
    case 'kiri:disable-autostart':
    case 'kiri:refresh-subscription':
    case 'kiri:get-node-delays':
    case 'kiri:install-helper':
    case 'kiri:uninstall-helper':
    case 'kiri:restart-elevated':
    case 'kiri:get-app-info':
    case 'kiri:get-update-state':
    case 'kiri:check-updates':
    case 'kiri:start-update':
    case 'kiri:open-release-page':
    case 'kiri:hide-window':
      return validateNoArgs(args);
    case 'kiri:set-proxy-mode':
      return args.length === 1 && typeof args[0] === 'string' && PROXY_MODES.has(args[0])
        ? null
        : '无效的代理模式。';
    case 'kiri:set-tun-enabled':
    case 'kiri:set-system-proxy':
      return validateBooleanArg(args);
    case 'kiri:import-subscription':
      return args.length === 1 && typeof args[0] === 'string' && args[0].length <= 8192
        ? null
        : '无效的订阅地址。';
    case 'kiri:select-node':
    case 'kiri:probe-node-delay':
      return args.length === 1 && isShortString(args[0]) ? null : '无效的节点标识。';
    case 'kiri:apply-auto-selection':
      return args.length === 2 &&
        (args[0] === 'regions' || args[0] === 'all') &&
        typeof args[1] === 'boolean'
        ? null
        : '无效的自动选线参数。';
    case 'kiri:probe-node-delays':
      return args.length === 1 && isStringArray(args[0], 1000, 512)
        ? null
        : '无效的节点测速列表。';
    case 'kiri:save-rules':
    case 'kiri:save-and-apply-rules':
      return validateRulesArgs(args);
    case 'kiri:test-domestic-upstream':
      return args.length === 1 && isSmallObject(args[0]) ? null : '无效的国内代理配置。';
    case 'kiri:save-and-apply-lan':
      return args.length === 1 && isSmallObject(args[0]) ? null : '无效的虚拟局域网配置。';
    default:
      return '未知的 IPC 通道。';
  }
}
