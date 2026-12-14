const INVALID_DOMAIN_CHARS = /[\s/\\:?#@,;="'<>|*]/;

// Probe host pinned to the foreign selector by a built-in route rule so the
// health check measures the current node, not the Rule-mode domestic fallback.
export const HEALTH_CHECK_DOWNLOAD_DOMAIN = 'speed.cloudflare.com';

export interface ParsedDomainResult {
  ok: boolean;
  domains: string[];
  error?: string;
}

export function normalizeSingleDomain(raw: string): string | null {
  const normalized = String(raw ?? '').trim().replace(/^\.+|\.+$/g, '').toLowerCase();
  if (!normalized) {
    return null;
  }
  if (
    normalized.length > 253 ||
    INVALID_DOMAIN_CHARS.test(normalized) ||
    normalized.includes('..') ||
    normalized.startsWith('-') ||
    normalized.endsWith('-')
  ) {
    return null;
  }
  return normalized;
}

export function parseDomainLines(text: string, label: string): ParsedDomainResult {
  const seen = new Set<string>();
  const domains: string[] = [];
  const lines = String(text ?? '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i].trim();
    if (!rawLine || rawLine.startsWith('#')) {
      continue;
    }
    const normalized = normalizeSingleDomain(rawLine);
    if (!normalized) {
      return {
        ok: false,
        domains: [],
        error: `${label}第 ${i + 1} 行不是有效域名：${rawLine}`,
      };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      domains.push(normalized);
    }
  }

  return { ok: true, domains };
}

export function validateDomainList(items: unknown[], label: string): string[] {
  if (!Array.isArray(items)) {
    throw new Error(`${label} must be an array of domain strings.`);
  }
  const seen = new Set<string>();
  const domains: string[] = [];
  for (const item of items) {
    const raw = String(item ?? '').trim();
    if (!raw) {
      throw new Error(`${label} contains an empty domain.`);
    }
    const normalized = normalizeSingleDomain(raw);
    if (!normalized) {
      throw new Error(`${label} contains an invalid domain: ${raw}`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      domains.push(normalized);
    }
  }
  return domains;
}

export function countActiveLines(text: string): number {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#')).length;
}

export function parseDomesticUpstreamJson(rawText: string): {
  ok: boolean;
  value?: Record<string, unknown>;
  error?: string;
} {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed || trimmed === '{}') {
    return { ok: true, value: {} };
  }

  // Strip optional trailing comma and support bare `"DomesticUpstream": { ... }` snippets
  const withoutTrailingComma = trimmed.replace(/,\s*$/, '');
  const candidate = /^["']?DomesticUpstream["']?\s*:/i.test(withoutTrailingComma)
    ? `{${withoutTrailingComma}}`
    : withoutTrailingComma;

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    return {
      ok: false,
      error: `国内中转 JSON 格式错误：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '国内中转配置必须是 JSON 对象。' };
  }

  let obj = parsed as Record<string, unknown>;
  if (
    'DomesticUpstream' in obj &&
    obj.DomesticUpstream &&
    typeof obj.DomesticUpstream === 'object' &&
    !Array.isArray(obj.DomesticUpstream)
  ) {
    obj = obj.DomesticUpstream as Record<string, unknown>;
  }

  if (Object.keys(obj).length === 0) {
    return { ok: true, value: {} };
  }

  const typeVal = String(obj.type || '').trim();
  if (!typeVal) {
    return { ok: false, error: '国内中转配置缺少必填字段 "type"（例如 vless / trojan / shadowsocks）。' };
  }
  if (typeVal === 'selector' || typeVal === 'urltest') {
    return { ok: false, error: 'DomesticUpstream 必须是单条出站对象，不能为 selector 或 urltest。' };
  }

  return { ok: true, value: obj };
}
