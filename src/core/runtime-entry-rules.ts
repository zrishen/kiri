/**
 * Provider entry mapping rules.
 *
 * The subscription hands out consumer-facing hostnames (Sclass-*, ddrr*, 36d)
 * while the runtime client connects through the provider's stable entry
 * hostnames (iepl*, z1/z2/dd). These rules let Kiri rebuild and refresh the
 * runtime entry table from any fresh subscription, including on new installs.
 *
 * Matching is intentionally conservative: unknown subscription hosts are left
 * untouched so custom providers and tests keep their existing behavior.
 */

const RUNTIME_ENTRY_RULES: Record<string, string> = {
  'sclass-01.catcat321.com': 'iepl02.ioioioioioio.com',
  'sclass-c2.catcat321.com': 'iepl1.ioioioioioio.com',
  'ddrr1.tube-cat.com': 'z1.ioioioioioio.com',
  'ddrr2.tube-cat.com': 'z2.ioioioioioio.com',
  '36d.catcat321.com': 'dd.ioioioioioio.com',
};

// Sclass-C2 lines split across the provider's three IEPL entry hosts. These
// nodes use the iepl003 endpoint; the rest of Sclass-C2 use iepl1 above.
const IEPL003_NODE_NAMES = new Set([
  '香港-IEPL 01',
  '香港-IEPL 03',
  '香港-进阶IEPL 03',
  '新加坡-IEPL 01',
  '新加坡-进阶IEPL 03',
  '台湾-IEPL 03',
  '台湾-进阶IEPL 01',
  '台湾-进阶IEPL 02',
  '韩国家宽-IEPL 01',
  '韩国家宽-IEPL 02',
  '土耳其-IEPL 02',
  '美国-进阶IEPL 01',
]);

function normalizeNodeName(name: string): string {
  return String(name || '')
    .trim()
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .trim();
}

export function resolveRuntimeEntryServer(
  nodeName: string,
  subscriptionServer: string | null | undefined,
): string | null {
  const host = String(subscriptionServer || '').trim().toLowerCase();
  if (!host) return null;
  const mapped = RUNTIME_ENTRY_RULES[host];
  if (!mapped) return null;
  if (host === 'sclass-c2.catcat321.com' && IEPL003_NODE_NAMES.has(normalizeNodeName(nodeName))) {
    return 'iepl003.ioioioioioio.com';
  }
  return mapped;
}
