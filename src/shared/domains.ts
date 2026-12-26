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
      error: `国内代理 JSON 格式错误：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '国内代理配置必须是 JSON 对象。' };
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
    return { ok: false, error: '国内代理配置缺少必填字段 "type"（例如 vless / trojan）。' };
  }
  if (typeVal.toLowerCase() === 'shadowsocks') {
    return { ok: false, error: '国内代理已不再支持 Shadowsocks，请改用 VLESS 或 Trojan。' };
  }
  if (typeVal === 'selector' || typeVal === 'urltest') {
    return { ok: false, error: 'DomesticUpstream 必须是单条出站对象，不能为 selector 或 urltest。' };
  }

  return { ok: true, value: obj };
}

export interface RuleBundleData {
  direct: string[];
  domestic: string[];
  foreign: string[];
}

export function serializeRuleBundle(bundle: RuleBundleData): string {
  return `${JSON.stringify(
    {
      direct: bundle.direct,
      domestic: bundle.domestic,
      foreign: bundle.foreign,
    },
    null,
    2,
  )}\n`;
}

export function parseRuleBundleImport(rawText: string): {
  ok: boolean;
  bundle?: RuleBundleData;
  error?: string;
} {
  const trimmed = String(rawText ?? '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return { ok: true, bundle: { direct: [], domestic: [], foreign: [] } };
  }

  // Format 1: JSON object { direct, domestic, foreign }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: '导入 JSON 必须是包含 direct / domestic / foreign 的对象。' };
      }
      const readList = (key: string, altKey: string, label: string): string[] => {
        const raw = parsed[key] ?? parsed[altKey];
        if (raw === undefined || raw === null) return [];
        if (typeof raw === 'string') {
          const res = parseDomainLines(raw, label);
          if (!res.ok) throw new Error(res.error);
          return res.domains;
        }
        if (Array.isArray(raw)) {
          return validateDomainList(raw, label);
        }
        throw new Error(`${label}格式不正确。`);
      };
      return {
        ok: true,
        bundle: {
          direct: readList('direct', 'DirectDomains', '直连'),
          domestic: readList('domestic', 'DomesticDomains', '国内代理'),
          foreign: readList('foreign', 'ForeignDomains', '海外代理'),
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: `导入文件解析失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Format 2: Sectioned text ([direct] / [domestic] / [foreign] or Chinese headings)
  const lines = trimmed.split(/\r?\n/);
  const hasSectionHeader = lines.some((line) => /^\s*\[[^\]]+\]\s*$/.test(line));
  if (hasSectionHeader) {
    const buckets: Record<keyof RuleBundleData, string[]> = {
      direct: [],
      domestic: [],
      foreign: [],
    };
    const seen: Record<keyof RuleBundleData, Set<string>> = {
      direct: new Set(),
      domestic: new Set(),
      foreign: new Set(),
    };
    let current: keyof RuleBundleData | null = null;
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i].trim();
      if (!raw || raw.startsWith('#')) continue;
      const sectionMatch = raw.match(/^\[([^\]]+)\]$/);
      if (sectionMatch) {
        const key = sectionMatch[1].trim().toLowerCase();
        if (key === 'direct' || key === '直连') current = 'direct';
        else if (key === 'domestic' || key === '国内' || key === '国内代理' || key === '国内中转') current = 'domestic';
        else if (key === 'foreign' || key === '海外' || key === '海外代理' || key === '国外代理' || key === '海外中转') current = 'foreign';
        else return { ok: false, error: `第 ${i + 1} 行未知分组：${raw}` };
        continue;
      }
      if (!current) {
        return { ok: false, error: `第 ${i + 1} 行缺少分组标题（[direct] / [domestic] / [foreign]）。` };
      }
      const normalized = normalizeSingleDomain(raw);
      if (!normalized) {
        return { ok: false, error: `第 ${i + 1} 行不是有效域名：${raw}` };
      }
      if (!seen[current].has(normalized)) {
        seen[current].add(normalized);
        buckets[current].push(normalized);
      }
    }
    return { ok: true, bundle: buckets };
  }

  // Format 3: Plain domain list -> import into foreign list
  const plain = parseDomainLines(trimmed, '导入名单');
  if (!plain.ok) {
    return { ok: false, error: plain.error };
  }
  return {
    ok: true,
    bundle: { direct: [], domestic: [], foreign: plain.domains },
  };
}
