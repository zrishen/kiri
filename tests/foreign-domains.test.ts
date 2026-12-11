import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from '../src/core/atomic-fs';
import { generateSingBoxConfig } from '../src/core/config-generator';
import { DEFAULT_SETTINGS } from '../src/core/settings';

const NEW_DEFAULTS = [
  'googlevideo.com',
  'ytimg.com',
  'ggpht.com',
  'youtu.be',
  'oaistatic.com',
  'oaiusercontent.com',
  'githubassets.com',
  'api.githubcopilot.com',
  'vscode-cdn.net',
  'update.code.visualstudio.com',
  'substrate.office.com',
  'openai.azure.com',
  'cognitiveservices.azure.com',
  'copilot.microsoft.com',
  'speed.cloudflare.com',
];

const roots: string[] = [];

function writeRoot(foreignDomains: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-foreign-domains-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  writeJsonAtomic(path.join(root, 'config', 'settings.json'), {
    PublicPort: 58802,
    MixedPort: 52564,
    DnsPort: 52565,
    ControllerPort: 52566,
    TunEnabled: false,
    PhysicalInterface: '',
    DirectDomains: [],
    ForeignDomains: foreignDomains,
    DomesticUpstream: {},
  });
  writeJsonAtomic(path.join(root, 'state', 'sakura-outbounds.json'), {
    version: 2,
    updated_at: '2026-01-01T00:00:00Z',
    count: 1,
    entries: 1,
    outbounds: [
      {
        type: 'trojan',
        tag: 'sakura-000',
        server: '198.51.100.5',
        server_port: 443,
        password: 'test',
        tls: { enabled: true, server_name: 'node.test', insecure: false },
      },
      {
        type: 'selector',
        tag: 'sakura',
        outbounds: ['sakura-000'],
        default: 'sakura-000',
        interrupt_exist_connections: false,
      },
    ],
    names: { 'sakura-000': 'Test Node' },
    regions: [],
    region_groups: {},
    active_region: '美国',
  });
  return root;
}

async function generate(root: string): Promise<string> {
  const result = await generateSingBoxConfig(root, {
    skipSingBoxCheck: true,
    skipAdapterCheck: true,
    skipEndpointRefresh: true,
    directDnsOverride: '192.168.1.1',
  });
  return fs.readFileSync(result.configPath, 'utf-8');
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('default foreign domain merge', () => {
  it('contains the expanded built-in defaults', () => {
    for (const domain of NEW_DEFAULTS) {
      expect(DEFAULT_SETTINGS.ForeignDomains).toContain(domain);
    }
  });

  it('merges defaults with user domains without duplicates or lost entries', async () => {
    const root = writeRoot(['custom.example.com', 'chatgpt.com']);
    const cfg = JSON.parse(await generate(root)) as {
      route: { rules: Array<{ domain_suffix?: string[]; outbound?: string }> };
      dns: { rules: Array<{ domain_suffix?: string[]; server?: string }> };
    };
    const routeRule = cfg.route.rules.find(
      (rule) =>
        rule.outbound === 'sakura' &&
        Array.isArray(rule.domain_suffix) &&
        rule.domain_suffix.includes('custom.example.com'),
    );
    expect(routeRule).toBeTruthy();
    const domains = routeRule?.domain_suffix ?? [];
    for (const domain of NEW_DEFAULTS) {
      expect(domains).toContain(domain);
    }
    expect(domains).toContain('custom.example.com');
    expect(domains.filter((domain) => domain === 'chatgpt.com')).toHaveLength(1);
    expect(new Set(domains).size).toBe(domains.length);

    const dnsRule = cfg.dns.rules.find(
      (rule) =>
        rule.server === 'remote-dns' &&
        Array.isArray(rule.domain_suffix) &&
        rule.domain_suffix.includes('custom.example.com'),
    );
    expect(dnsRule?.domain_suffix).toEqual(domains);
  });

  it('applies the defaults when the user list is empty', async () => {
    const root = writeRoot([]);
    const cfg = JSON.parse(await generate(root)) as {
      route: { rules: Array<{ domain_suffix?: string[]; outbound?: string }> };
    };
    const routeRule = cfg.route.rules.find(
      (rule) =>
        rule.outbound === 'sakura' &&
        Array.isArray(rule.domain_suffix) &&
        rule.domain_suffix.includes('oaistatic.com'),
    );
    expect(routeRule).toBeTruthy();
  });
});
