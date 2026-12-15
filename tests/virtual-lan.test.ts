import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatVirtualLanRoute, virtualLanConfigEquals } from '../src/shared/virtual-lan-view';
import { generateSingBoxConfig } from '../src/core/config-generator';
import {
  buildEasyTierConfigToml,
  getEasyTierSpawnArgs,
  normalizeVirtualLanSettings,
  parseEasyTierPeersJson,
  redactEasyTierLogLine,
  validateVirtualLanSettings,
} from '../src/core/easytier';
import { DEFAULT_SETTINGS, loadSettings, updateLocalSettings } from '../src/core/settings';

const tempDirs: string[] = [];

function createTestRoot(virtualLanEnabled: boolean): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-lan-test-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'config', 'settings.json'),
    JSON.stringify(
      {
        ...DEFAULT_SETTINGS,
        TunEnabled: true,
        PhysicalInterface: 'Ethernet',
        DomesticUpstream: {
          type: 'vless',
          server: '106.52.205.122',
          server_port: 443,
          uuid: '11111111-1111-1111-1111-111111111111',
          tls: {
            enabled: true,
            server_name: 'www.microsoft.com',
          },
        },
        VirtualLan: {
          enabled: virtualLanEnabled,
          networkName: 'kiri-lan',
          networkSecret: 'super-secret-key-123',
          hostname: 'test-win',
          ipv4: '',
          subnetCidr: '10.144.144.0/24',
          devName: 'kiri-lan',
          relayPort: 11011,
          remoteAddress: '127.0.0.1',
          remotePort: 11010,
          rpcPort: 15888,
        },
      },
      null,
      2,
    ),
    'utf-8',
  );

  fs.writeFileSync(
    path.join(dir, 'state', 'sakura-outbounds.json'),
    JSON.stringify({
      count: 1,
      outbounds: [
        { type: 'selector', tag: 'sakura', outbounds: ['node-1'] },
        { type: 'trojan', tag: 'node-1', server: '1.2.3.4', server_port: 443, password: 'pw' },
      ],
      names: { 'node-1': 'Node 1' },
      regions: [{ name: '美国', code: 'US', group: 'sakura', count: 1, nodes: ['node-1'] }],
      region_groups: { 美国: { group: 'sakura', nodes: ['node-1'] } },
    }),
    'utf-8',
  );

  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
});

describe('virtual-lan (EasyTier over Reality relay)', () => {
  it('validates and builds stealth relay EasyTier TOML', () => {
    const cfg = validateVirtualLanSettings({
      enabled: true,
      networkName: 'kiri-lan',
      networkSecret: 'my-secret-token',
      hostname: 'my-pc',
      ipv4: '',
    });
    const toml = buildEasyTierConfigToml(cfg);
    expect(toml).toContain('dhcp = true');
    expect(toml).toContain('listeners = []');
    expect(toml).toContain('uri = "tcp://127.0.0.1:11011"');
    expect(toml).toContain('bind_device = false');
    expect(toml).toContain('disable_p2p = true');
    expect(toml).toContain('disable_udp_hole_punching = true');
    expect(toml).toContain('disable_ipv6 = true');
    expect(toml).toContain('private_mode = true');

    const args = getEasyTierSpawnArgs('C:\\kiri\\state\\easytier.toml', 15888);
    expect(args).toContain('--stun-servers');
    expect(args).toContain('--stun-servers-v6');
  });

  it('builds a static IPv4 config once a pinned address is present', () => {
    const explicit = validateVirtualLanSettings({
      enabled: true,
      networkSecret: 'secret-123',
      hostname: 'my-pc',
      ipv4: '10.144.144.9',
      subnetCidr: '10.144.144.0/24',
    });
    expect(explicit.ipv4).toBe('10.144.144.9');
    const toml = buildEasyTierConfigToml(explicit);
    expect(toml).toContain('ipv4 = "10.144.144.9/24"');
    expect(toml).toContain('dhcp = false');
    expect(toml).not.toContain('dhcp = true');

    const subnet16 = normalizeVirtualLanSettings({
      hostname: 'my-pc',
      ipv4: '10.20.3.4',
      subnetCidr: '10.20.0.0/16',
    });
    expect(buildEasyTierConfigToml(subnet16)).toContain('ipv4 = "10.20.3.4/16"');
  });

  it('persists a pinned virtual IP into local settings without losing the network secret', () => {
    const root = createTestRoot(true);
    const settings = loadSettings(root, false);
    const pinned = validateVirtualLanSettings({
      ...settings.VirtualLan,
      ipv4: '10.144.144.2',
    });
    updateLocalSettings(root, { VirtualLan: pinned });

    const reloaded = loadSettings(root, false);
    expect(reloaded.VirtualLan?.ipv4).toBe('10.144.144.2');
    expect(reloaded.VirtualLan?.networkSecret).toBe('super-secret-key-123');
    expect(reloaded.VirtualLan?.enabled).toBe(true);
    expect(buildEasyTierConfigToml(normalizeVirtualLanSettings(reloaded.VirtualLan))).toContain(
      'ipv4 = "10.144.144.2/24"',
    );
  });

  it('redacts the network secret from EasyTier logs', () => {
    expect(redactEasyTierLogLine('network_secret = "super-secret-key-123"')).toBe(
      'network_secret = "***"',
    );
    expect(redactEasyTierLogLine('instance_name = "kiri-lan"')).toBe('instance_name = "kiri-lan"');
  });

  it('rejects weak secrets when enabled and parses peers JSON', () => {
    expect(() =>
      validateVirtualLanSettings({
        ...normalizeVirtualLanSettings({}),
        enabled: true,
        networkSecret: '123',
      }),
    ).toThrow();

    const parsed = parseEasyTierPeersJson(
      JSON.stringify([
        { ipv4: '10.144.144.2', hostname: 'my-pc', cost: 'Local', lat_ms: '-', tunnel_proto: '-' },
        { ipv4: '10.144.144.1', hostname: 'tencent-122', cost: 'relay', lat_ms: '32.45', tunnel_proto: 'tcp' },
      ]),
    );
    expect(parsed.ipv4).toBe('10.144.144.2');
    expect(parsed.peers).toHaveLength(2);
    expect(parsed.peers[1].latencyMs).toBe(32.5);
  });

  it('formats EasyTier route costs into readable labels', () => {
    expect(formatVirtualLanRoute('Local')).toEqual({ label: '本机', hint: null });
    expect(formatVirtualLanRoute('p2p')).toEqual({ label: '直连', hint: 'P2P 直连' });
    expect(formatVirtualLanRoute('relay(2)')).toEqual({
      label: '中转 · 2 跳',
      hint: '经 1 个节点转发',
    });
    expect(formatVirtualLanRoute('relay(3)')).toEqual({
      label: '中转 · 3 跳',
      hint: '经 2 个节点转发',
    });
    expect(formatVirtualLanRoute('relay').label).toBe('中转');
  });

  it('compares virtual LAN configs field by field', () => {
    const base = normalizeVirtualLanSettings({
      enabled: true,
      networkSecret: 'secret-123',
      hostname: 'my-pc',
      ipv4: '10.144.144.2',
    });
    expect(virtualLanConfigEquals(base, { ...base })).toBe(true);
    expect(virtualLanConfigEquals(base, { ...base, ipv4: '10.144.144.3' })).toBe(false);
    expect(virtualLanConfigEquals(base, { ...base, enabled: false })).toBe(false);
    expect(virtualLanConfigEquals(base, null)).toBe(false);
    expect(virtualLanConfigEquals(null, null)).toBe(true);
  });

  it('adds lan-relay-in, priority domestic route, and TUN exclusion when enabled', async () => {
    const root = createTestRoot(true);
    const { configPath } = await generateSingBoxConfig(root, {
      skipAdapterCheck: true,
      directDnsOverride: '223.5.5.5',
    });
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

    const relayIn = cfg.inbounds.find((i: { tag?: string }) => i.tag === 'lan-relay-in');
    expect(relayIn).toBeTruthy();
    expect(relayIn.type).toBe('direct');
    expect(relayIn.listen_port).toBe(11011);
    expect(relayIn.override_address).toBe('127.0.0.1');
    expect(relayIn.override_port).toBe(11010);

    const tunIn = cfg.inbounds.find((i: { tag?: string }) => i.tag === 'tun-in');
    expect(tunIn.route_exclude_address).toContain('10.144.144.0/24');
    expect(tunIn.route_exclude_address).toEqual(
      expect.arrayContaining([
        '127.0.0.0/8',
        '10.0.0.0/8',
        '172.16.0.0/12',
        '192.168.0.0/16',
        '169.254.0.0/16',
        '100.64.0.0/10',
      ]),
    );

    const rules = cfg.route.rules as Array<Record<string, unknown>>;
    const relayRuleIdx = rules.findIndex(
      (r) => Array.isArray(r.inbound) && (r.inbound as string[]).includes('lan-relay-in'),
    );
    const privateRuleIdx = rules.findIndex((r) => r.ip_is_private === true);
    expect(relayRuleIdx).toBeGreaterThan(-1);
    expect(relayRuleIdx).toBeLessThan(privateRuleIdx);
    expect(rules[relayRuleIdx].outbound).toBe('domestic');
  });

  it('omits lan-relay-in when VirtualLan is disabled', async () => {
    const root = createTestRoot(false);
    const { configPath } = await generateSingBoxConfig(root, {
      skipAdapterCheck: true,
      directDnsOverride: '223.5.5.5',
    });
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    const relayIn = cfg.inbounds.find((i: { tag?: string }) => i.tag === 'lan-relay-in');
    expect(relayIn).toBeUndefined();
  });
});
