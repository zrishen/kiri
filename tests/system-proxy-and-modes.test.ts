import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeJsonAtomic } from '../src/core/atomic-fs';
import { generateSingBoxConfig, normalizeDefaultRoute, normalizeProxyMode } from '../src/core/config-generator';
import {
  collectDashboardSnapshot,
  saveKiriRules,
  setKiriProxyMode,
  setKiriTunEnabled,
} from '../src/core/service-control';
import {
  chooseProxyOverride,
  isProxyServerOwnedByKiri,
  parseWindowsRegProxyOutput,
} from '../src/core/system-proxy';
import { parseDomesticUpstreamJson } from '../src/shared/domains';

describe('system-proxy parsing, 4-mode config, and non-elevated proxy-only TUN toggle', () => {
  it('parses Windows Internet Settings registry output and isolates foreign system proxies', () => {
    const kiriReg = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:8799
`;
    expect(parseWindowsRegProxyOutput(kiriReg, 8799)).toEqual({
      enabled: true,
      ownedByKiri: true,
      server: '127.0.0.1:8799',
    });

    const foreignReg = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
`;
    expect(parseWindowsRegProxyOutput(foreignReg, 8799)).toEqual({
      enabled: true,
      ownedByKiri: false,
      server: '127.0.0.1:7897',
    });

    const disabledReg = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:8799
`;
    expect(parseWindowsRegProxyOutput(disabledReg, 8799)).toEqual({
      enabled: false,
      ownedByKiri: false,
      server: '127.0.0.1:8799',
    });

    expect(isProxyServerOwnedByKiri('http=127.0.0.1:8799;https=127.0.0.1:8799', 8799)).toBe(true);
    expect(isProxyServerOwnedByKiri('http=127.0.0.1:7897;https=127.0.0.1:7897', 8799)).toBe(false);
  });

  it('preserves an existing proxy bypass list instead of overwriting it', () => {
    expect(chooseProxyOverride('*.corp.local;localhost')).toBe('*.corp.local;localhost');
    expect(chooseProxyOverride('   ')).toContain('localhost');
    expect(chooseProxyOverride(null)).toContain('localhost');
  });

  it('normalizes all 4 proxy modes and aliases', () => {
    expect(normalizeProxyMode('Rule')).toBe('Rule');
    expect(normalizeProxyMode('direct')).toBe('Direct');
    expect(normalizeProxyMode('Domestic')).toBe('Domestic');
    expect(normalizeProxyMode('Foreign')).toBe('Foreign');
    expect(normalizeProxyMode('Global')).toBe('Foreign');
    expect(normalizeProxyMode('')).toBe('Rule');
  });

  it('generates 4-mode routing & DNS rules with private IP protection and proxy-only mode when TunEnabled=false', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-4mode-test-'));
    try {
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), {
        PublicPort: 58796,
        MixedPort: 52556,
        ControllerPort: 52546,
        DnsPort: 52557,
        TunEnabled: false,
        PhysicalInterface: '',
        DirectDomains: [],
        ForeignDomains: [],
        DomesticUpstream: {},
      });
      writeJsonAtomic(path.join(tempRoot, 'state', 'sakura-outbounds.json'), {
        version: 2,
        updated_at: new Date().toISOString(),
        count: 1,
        entries: 1,
        outbounds: [
          {
            type: 'trojan',
            tag: 'sakura-000',
            server: '198.51.100.5',
            server_port: 443,
            password: 'test',
            domain_resolver: 'china-dns',
            tls: { enabled: true, server_name: 'node.test', insecure: false },
          },
          { type: 'selector', tag: 'sakura', outbounds: ['sakura-000'], default: 'sakura-000', interrupt_exist_connections: false },
        ],
        names: { 'sakura-000': 'Test Node' },
        regions: [],
        region_groups: {},
        active_region: '美国',
      });

      const gen = await generateSingBoxConfig(tempRoot, {
        skipSingBoxCheck: true,
        skipAdapterCheck: true,
        skipEndpointRefresh: true,
        directDnsOverride: '192.168.1.1',
      });
      const cfg = JSON.parse(fs.readFileSync(gen.configPath, 'utf-8'));

      // No TUN inbound when TunEnabled=false
      expect(cfg.inbounds.some((i: { type: string }) => i.type === 'tun')).toBe(false);
      expect(cfg.inbounds.some((i: { type: string }) => i.type === 'mixed')).toBe(true);

      // remote-dns always included even when ForeignDomains is empty
      expect(cfg.dns.servers.some((s: { tag: string }) => s.tag === 'remote-dns')).toBe(true);
      expect(cfg.dns.rules.some((r: { clash_mode?: string; server?: string }) => r.clash_mode === 'Foreign' && r.server === 'remote-dns')).toBe(true);
      expect(cfg.dns.rules.some((r: { clash_mode?: string; server?: string }) => r.clash_mode === 'Domestic' && r.server === 'china-dns')).toBe(true);

      // Private IP rule precedes sniff and Domestic/Foreign clash_mode rules
      const rules = cfg.route.rules as Array<{
        action?: string;
        ip_is_private?: boolean;
        clash_mode?: string;
        outbound?: string;
      }>;
      const privIdx = rules.findIndex((r) => r.ip_is_private === true);
      const sniffIdx = rules.findIndex((r) => r.action === 'sniff');
      const foreignIdx = rules.findIndex((r) => r.clash_mode === 'Foreign');
      const domesticIdx = rules.findIndex((r) => r.clash_mode === 'Domestic');
      expect(privIdx).toBeGreaterThanOrEqual(0);
      expect(privIdx).toBeLessThan(sniffIdx);
      expect(privIdx).toBeLessThan(foreignIdx);
      expect(privIdx).toBeLessThan(domesticIdx);
      expect(rules[foreignIdx].outbound).toBe('sakura');
      expect(cfg.route.final).toBe('direct');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('validates Domestic mode requirement and unlocks non-elevated service control when TUN is disabled', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-tunoff-test-'));
    try {
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), {
        PublicPort: 58795,
        MixedPort: 52558,
        ControllerPort: 52548,
        DnsPort: 52559,
        TunName: 'kiri-shadow-tun',
        TunEnabled: true,
        DomesticUpstream: {},
      });

      const domesticFail = await setKiriProxyMode(tempRoot, 'Domestic');
      expect(domesticFail.ok).toBe(false);

      const foreignOk = await setKiriProxyMode(tempRoot, 'Foreign');
      expect(foreignOk.ok).toBe(true);
      expect(fs.readFileSync(path.join(tempRoot, 'state', 'proxy-mode.txt'), 'utf-8').trim()).toBe('Foreign');

      const tunOff = await setKiriTunEnabled(tempRoot, false);
      expect(tunOff.ok).toBe(true);

      const snap = await collectDashboardSnapshot(tempRoot, false);
      expect(snap.network.tunEnabled).toBe(false);
      expect(snap.canControlService).toBe(true);
      expect(snap.mode.proxy).toBe('Foreign');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('parses DomesticUpstream JSON from bare objects, wrapped objects, or property snippets', () => {
    const bare = parseDomesticUpstreamJson('{"type":"vless","server":"198.51.100.1","server_port":443}');
    expect(bare.ok).toBe(true);
    expect(bare.value?.type).toBe('vless');

    const snippet = parseDomesticUpstreamJson('"DomesticUpstream": { "type": "vless", "server": "198.51.100.2" },');
    expect(snippet.ok).toBe(true);
    expect(snippet.value?.server).toBe('198.51.100.2');

    const wrapped = parseDomesticUpstreamJson('{"DomesticUpstream":{"type":"trojan","server":"198.51.100.3"}}');
    expect(wrapped.ok).toBe(true);
    expect(wrapped.value?.type).toBe('trojan');

    expect(parseDomesticUpstreamJson('{}').value).toEqual({});
    expect(parseDomesticUpstreamJson('{"type":"shadowsocks","server":"198.51.100.4"}').ok).toBe(false);
    expect(parseDomesticUpstreamJson('{"type":"selector"}').ok).toBe(false);
    expect(parseDomesticUpstreamJson('not json').ok).toBe(false);
  });

  it('supports 3 domain whitelists, 4 fallback routes including offline GeoIP, and china-dns Trojan resolver', async () => {
    expect(normalizeDefaultRoute('direct', true)).toBe('direct');
    expect(normalizeDefaultRoute('foreign', false)).toBe('foreign');
    expect(normalizeDefaultRoute('domestic', true)).toBe('domestic');
    expect(normalizeDefaultRoute('domestic', false)).toBe('direct');
    expect(normalizeDefaultRoute('geoip', true)).toBe('geoip');
    expect(normalizeDefaultRoute('geoip', false)).toBe('foreign');

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-3whitelist-test-'));
    try {
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), {
        PublicPort: 58794,
        MixedPort: 52554,
        ControllerPort: 52544,
        DnsPort: 52555,
        TunEnabled: false,
        PhysicalInterface: '',
        DirectDomains: ['qq.com'],
        DomesticDomains: ['corp.cn'],
        ForeignDomains: ['google.com'],
        DefaultRoute: 'foreign',
        DomesticUpstream: {
          type: 'vless',
          server: '203.0.113.10',
          server_port: 443,
          uuid: '00000000-0000-0000-0000-000000000000',
        },
      });
      writeJsonAtomic(path.join(tempRoot, 'state', 'sakura-outbounds.json'), {
        version: 2,
        updated_at: new Date().toISOString(),
        count: 1,
        entries: 1,
        outbounds: [
          {
            type: 'trojan',
            tag: 'sakura-000',
            server: 'node.example.net',
            server_port: 443,
            password: 'test',
            tls: { enabled: true, server_name: 'node.example.net', insecure: false },
          },
          { type: 'selector', tag: 'sakura', outbounds: ['sakura-000'], default: 'sakura-000', interrupt_exist_connections: false },
        ],
        names: { 'sakura-000': 'Test Node' },
        regions: [],
        region_groups: {},
        active_region: '美国',
      });
      // Plant a stale runtime IP cache and confirm config-generator ignores it
      writeJsonAtomic(path.join(tempRoot, 'state', 'sakura-outbounds.runtime.json'), {
        version: 2,
        updated_at: '2020-01-01T00:00:00Z',
        count: 1,
        entries: 1,
        outbounds: [
          {
            type: 'trojan',
            tag: 'sakura-000',
            server: '198.51.100.99',
            server_port: 443,
            password: 'stale',
            tls: { enabled: true, server_name: 'stale.test', insecure: false },
          },
          { type: 'selector', tag: 'sakura', outbounds: ['sakura-000'], default: 'sakura-000' },
        ],
        names: { 'sakura-000': 'Stale Node' },
        regions: [],
        region_groups: {},
        active_region: '美国',
      });

      const gen = await generateSingBoxConfig(tempRoot, {
        skipSingBoxCheck: true,
        skipAdapterCheck: true,
        directDnsOverride: '192.168.1.1',
      });
      const cfg = JSON.parse(fs.readFileSync(gen.configPath, 'utf-8'));

      // Selectable fallback to foreign proxy + remote-dns
      expect(cfg.route.final).toBe('sakura');
      expect(cfg.dns.final).toBe('remote-dns');
      expect(cfg.route.default_domain_resolver).toEqual({ server: 'china-dns' });

      // Trojan outbound must keep fresh domain (ignoring stale runtime IP cache) and use china-dns
      const trojan = cfg.outbounds.find((o: { tag?: string }) => o.tag === 'sakura-000');
      expect(trojan.server).toBe('node.example.net');
      expect(trojan.domain_resolver).toEqual({ server: 'china-dns' });

      // All 3 domain whitelists present in route rules & DNS rules
      const routeRules = cfg.route.rules as Array<{
        action?: string;
        server?: string;
        domain_suffix?: string[];
        outbound?: string;
      }>;
      expect(routeRules.some((r) => r.domain_suffix?.includes('qq.com') && r.outbound === 'direct')).toBe(true);
      expect(routeRules.some((r) => r.domain_suffix?.includes('corp.cn') && r.outbound === 'domestic')).toBe(true);
      expect(routeRules.some((r) => r.domain_suffix?.includes('google.com') && r.outbound === 'sakura')).toBe(true);
      expect(routeRules.some((r) => r.action === 'resolve' && r.server === 'remote-dns')).toBe(true);

      // Direct fallback should NOT force remote-dns resolution for unmatched domestic domains.
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.local.json'), {
        DirectDomains: ['qq.com'],
        DomesticDomains: ['corp.cn'],
        ForeignDomains: ['google.com'],
        DefaultRoute: 'direct',
      });
      const genDirect = await generateSingBoxConfig(tempRoot, {
        skipSingBoxCheck: true,
        skipAdapterCheck: true,
        directDnsOverride: '192.168.1.1',
      });
      const cfgDirect = JSON.parse(fs.readFileSync(genDirect.configPath, 'utf-8'));
      expect(cfgDirect.route.final).toBe('direct');
      expect(
        (cfgDirect.route.rules as Array<{ action?: string }>).some((r) => r.action === 'resolve'),
      ).toBe(false);

      const dnsRules = cfg.dns.rules as Array<{ domain_suffix?: string[]; server?: string }>;
      expect(dnsRules.some((r) => r.domain_suffix?.includes('corp.cn') && r.server === 'china-dns')).toBe(true);
      expect(dnsRules.some((r) => r.domain_suffix?.includes('google.com') && r.server === 'remote-dns')).toBe(true);

      // saveKiriRules persists all 3 lists + DefaultRoute and dashboard snapshot reflects them
      const saved = saveKiriRules(tempRoot, ['bilibili.com'], ['openai.com'], undefined, ['internal.cn'], 'direct');
      expect(saved.ok).toBe(true);
      const snap = await collectDashboardSnapshot(tempRoot, false);
      expect(snap.rules.directDomains).toEqual(['bilibili.com']);
      expect(snap.rules.domesticDomains).toEqual(['internal.cn']);
      expect(snap.rules.foreignDomains).toEqual(['openai.com']);
      expect(snap.rules.defaultRoute).toBe('direct');
      expect(snap.mode.domesticDomains).toBe(1);
      expect(snap.mode.defaultRoute).toBe('direct');

      // 4th fallback: GeoIP chooses domestic for CN IPs, overseas for the rest
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.local.json'), {
        DirectDomains: ['qq.com'],
        DomesticDomains: ['corp.cn'],
        ForeignDomains: ['google.com'],
        DefaultRoute: 'geoip',
      });
      const genAuto = await generateSingBoxConfig(tempRoot, {
        skipSingBoxCheck: true,
        skipAdapterCheck: true,
        directDnsOverride: '192.168.1.1',
      });
      const cfgAuto = JSON.parse(fs.readFileSync(genAuto.configPath, 'utf-8'));
      expect(cfgAuto.route.final).toBe('sakura');
      expect(cfgAuto.dns.final).toBe('remote-dns');
      const geoIpRuleSetPath = path.join(tempRoot, 'state', 'rule-sets', 'geoip-cn.json');
      expect(cfgAuto.route.rule_set).toEqual([
        {
          type: 'local',
          tag: 'geoip-cn',
          format: 'source',
          path: geoIpRuleSetPath,
        },
      ]);
      // Offline: the rule-set is generated from embedded data, with no URL.
      const geoIpRuleSet = JSON.parse(fs.readFileSync(geoIpRuleSetPath, 'utf-8'));
      expect(geoIpRuleSet.version).toBe(1);
      expect(geoIpRuleSet.rules).toHaveLength(1);
      expect(geoIpRuleSet.rules[0].ip_cidr.length).toBeGreaterThan(7000);
      expect(geoIpRuleSet.rules[0].ip_cidr).toContain('1.0.1.0/24');
      expect(JSON.stringify(cfgAuto.route.rule_set)).not.toContain('url');
      const autoRules = cfgAuto.route.rules as Array<{
        action?: string;
        rule_set?: string[];
        domain_suffix?: string[];
        outbound?: string;
      }>;
      const resolveIndex = autoRules.findIndex((rule) => rule.action === 'resolve');
      const geoipIndex = autoRules.findIndex((rule) => rule.rule_set?.includes('geoip-cn'));
      expect(resolveIndex).toBeGreaterThanOrEqual(0);
      expect(geoipIndex).toBeGreaterThan(resolveIndex);
      expect(autoRules[geoipIndex]?.outbound).toBe('domestic');
      expect(autoRules.some((rule) => rule.domain_suffix?.includes('qq.com'))).toBe(true);
      expect(autoRules.some((rule) => rule.domain_suffix?.includes('corp.cn'))).toBe(true);
      expect(autoRules.some((rule) => rule.domain_suffix?.includes('google.com'))).toBe(true);

      const savedAuto = saveKiriRules(tempRoot, [], [], undefined, [], 'geoip');
      expect(savedAuto.ok).toBe(true);
      const snapAuto = await collectDashboardSnapshot(tempRoot, false);
      expect(snapAuto.rules.defaultRoute).toBe('geoip');
      expect(snapAuto.mode.defaultRoute).toBe('geoip');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
