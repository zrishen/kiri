const INVALID_DOMAIN_CHARS = /[\s/\\:?#@,;="'<>|*]/;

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
