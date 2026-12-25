import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatVirtualLanRoute, virtualLanConfigEquals } from '../src/shared/virtual-lan-view';
import { generateSingBoxConfig } from '../src/core/config-generator';
import {
  buildEasyTierConfigToml,
  buildEasyTierPeerUri,
  getEasyTierSpawnArgs,
  normalizeVirtualLanSettings,
  parseEasyTierPeersJson,
  planVirtualLanRuntime,
  redactEasyTierLogLine,
  validateVirtualLanSettings,
  virtualLanNeedsDomestic,
  virtualLanUsesRelay,
} from '../src/core/easytier';
import { DEFAULT_SETTINGS, loadSettings, updateLocalSettings } from '../src/core/settings';
import { saveAndApplyVirtualLan } from '../src/core/service-control';
import { buildLanRelayConfig, hashLanRelayConfig, writeLanRelayConfig } from '../src/core/lan-relay';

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
  it('keeps legacy configs on the vless-relay transport and fills direct defaults', () => {
    const legacy = normalizeVirtualLanSettings({
      enabled: true,
      networkName: 'kiri-lan',
      networkSecret: 'secret-123',
      hostname: 'my-pc',
    });
    expect(legacy.transport).toBe('vless-relay');
    expect(legacy.directAddress).toBe('106.52.205.122');
    expect(legacy.directPort).toBe(11010);
    expect(legacy.directProtocol).toBe('udp');
    expect(virtualLanUsesRelay(legacy)).toBe(true);
    expect(buildEasyTierPeerUri(legacy)).toBe('tcp://127.0.0.1:11011');
    expect(buildEasyTierConfigToml(legacy)).toContain('uri = "tcp://127.0.0.1:11011"');
    expect(buildEasyTierConfigToml(legacy)).not.toContain('106.52.205.122');

    const root = createTestRoot(true);
    const loaded = loadSettings(root, false);
    expect(loaded.VirtualLan?.transport).toBe('vless-relay');
    expect(loaded.VirtualLan?.directAddress).toBe('106.52.205.122');
  });

  it('builds direct EasyTier TOML pointing at the configured server endpoint', () => {
    const cfg = validateVirtualLanSettings({
      enabled: true,
      networkName: 'kiri-lan',
      networkSecret: 'my-secret-token',
      hostname: 'my-pc',
      ipv4: '10.144.144.3',
      subnetCidr: '10.144.144.0/24',
      devName: 'kiri-lan',
      transport: 'direct',
      directAddress: '106.52.205.122',
      directPort: 11010,
      directProtocol: 'udp',
    });
    expect(virtualLanUsesRelay(cfg)).toBe(false);
    expect(buildEasyTierPeerUri(cfg)).toBe('udp://106.52.205.122:11010');
    const toml = buildEasyTierConfigToml(cfg);
    expect(toml).toContain('uri = "udp://106.52.205.122:11010"');
    expect(toml).not.toContain('tcp://127.0.0.1:11011');
    expect(toml).toContain('listeners = []');
    expect(toml).toContain('ipv4 = "10.144.144.3/24"');
    expect(toml).toContain('dev_name = "kiri-lan"');
    expect(toml).toContain('network_name = "kiri-lan"');
    expect(toml).toContain('network_secret = "my-secret-token"');
    expect(toml).toContain('disable_p2p = true');
    expect(toml).toContain('disable_udp_hole_punching = true');
    expect(toml).toContain('disable_ipv6 = true');
    expect(toml).toContain('private_mode = true');

    const custom = validateVirtualLanSettings({
      ...cfg,
      directAddress: 'vpn.example.com',
      directPort: 12010,
      directProtocol: 'tcp',
    });
    expect(buildEasyTierPeerUri(custom)).toBe('tcp://vpn.example.com:12010');
    expect(buildEasyTierConfigToml(custom)).toContain('uri = "tcp://vpn.example.com:12010"');
  });

  it('validates direct transport fields and rejects invalid values', () => {
    const base = normalizeVirtualLanSettings({
      enabled: true,
      networkSecret: 'secret-123',
      hostname: 'my-pc',
      transport: 'direct',
    });
    expect(() =>
      validateVirtualLanSettings({
        ...base,
        directAddress: 'bad address',
      }),
    ).toThrow(/地址/);
    expect(() =>
      validateVirtualLanSettings({
        ...base,
        transport: 'carrier-pigeon' as unknown as typeof base.transport,
      }),
    ).toThrow(/传输模式/);
    expect(() =>
      validateVirtualLanSettings({
        ...base,
        directProtocol: 'quic' as unknown as typeof base.directProtocol,
      }),
    ).toThrow(/协议/);
    expect(
      validateVirtualLanSettings({
        ...base,
        directAddress: '106.52.205.122',
        directPort: 11010,
        directProtocol: 'udp',
      }).directAddress,
    ).toBe('106.52.205.122');
  });

  it('plans direct mode without domestic proxy or lan-relay and restores relay mode', () => {
    const direct = normalizeVirtualLanSettings({
      enabled: true,
      networkSecret: 'secret-123',
      hostname: 'my-pc',
      transport: 'direct',
    });
    const directPlan = planVirtualLanRuntime(direct, {
      hasDomestic: false,
      elevated: true,
      coreAllowed: false,
    });
    expect(directPlan).toEqual({
      direct: true,
      wantLan: true,
      wantLanRelay: false,
      wantEasyTier: true,
    });

    const relay = normalizeVirtualLanSettings({
      ...direct,
      transport: 'vless-relay',
    });
    expect(
      planVirtualLanRuntime(relay, {
        hasDomestic: false,
        elevated: true,
        coreAllowed: true,
      }),
    ).toMatchObject({ wantLan: false, wantLanRelay: false, wantEasyTier: false });
    expect(
      planVirtualLanRuntime(relay, {
        hasDomestic: true,
        elevated: true,
        coreAllowed: true,
      }),
    ).toEqual({
      direct: false,
      wantLan: true,
      wantLanRelay: true,
      wantEasyTier: true,
    });
    expect(
      planVirtualLanRuntime(relay, {
        hasDomestic: true,
        elevated: true,
        coreAllowed: false,
      }),
    ).toMatchObject({ wantLan: true, wantLanRelay: false, wantEasyTier: false });
  });

  it('refuses to build a lan-relay config in direct mode and restores relay fallback', () => {
    const root = createTestRoot(true);
    const settings = loadSettings(root, false);
    const directSettings = {
      ...settings,
      VirtualLan: { ...settings.VirtualLan, transport: 'direct' as const },
    };
    expect(() => buildLanRelayConfig(root, directSettings)).toThrow(/直连模式/);

    const fallbackSettings = {
      ...settings,
      VirtualLan: { ...settings.VirtualLan, transport: 'vless-relay' as const },
    };
    const relay = buildLanRelayConfig(root, fallbackSettings);
    expect(relay.inbounds).toEqual([
      {
        type: 'direct',
        tag: 'lan-relay-in',
        listen: '127.0.0.1',
        listen_port: 11011,
        override_address: '127.0.0.1',
        override_port: 11010,
      },
    ]);
    expect(
      buildEasyTierConfigToml(normalizeVirtualLanSettings(fallbackSettings.VirtualLan)),
    ).toContain('uri = "tcp://127.0.0.1:11011"');
  });

  it('persists direct transport fields through settings.local.json', async () => {
    const root = createTestRoot(false);
    const settings = loadSettings(root, false);
    const cfg = validateVirtualLanSettings({
      ...settings.VirtualLan,
      enabled: false,
      networkSecret: 'secret-123',
      transport: 'direct',
      directAddress: '106.52.205.122',
      directPort: 11010,
      directProtocol: 'udp',
    });
    const res = await saveAndApplyVirtualLan(root, cfg);
    expect(res.ok).toBe(true);
    const local = JSON.parse(
      fs.readFileSync(path.join(root, 'config', 'settings.local.json'), 'utf-8'),
    );
    expect(local.VirtualLan).toMatchObject({
      transport: 'direct',
      directAddress: '106.52.205.122',
      directPort: 11010,
      directProtocol: 'udp',
    });
    const reloaded = loadSettings(root, false);
    expect(reloaded.VirtualLan?.transport).toBe('direct');
    expect(buildEasyTierConfigToml(normalizeVirtualLanSettings(reloaded.VirtualLan))).toContain(
      'uri = "udp://106.52.205.122:11010"',
    );

    const invalid = await saveAndApplyVirtualLan(root, {
      ...cfg,
      directAddress: 'not a host',
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.message).toContain('地址');
  });

  it('keeps TUN exclusion and no lan-relay inbound in direct mode', async () => {
    const root = createTestRoot(false);
    const settings = loadSettings(root, false);
    updateLocalSettings(root, {
      VirtualLan: validateVirtualLanSettings({
        ...settings.VirtualLan,
        enabled: true,
        networkSecret: 'secret-123',
        transport: 'direct',
      }),
    });
    const { configPath } = await generateSingBoxConfig(root, {
      skipAdapterCheck: true,
      directDnsOverride: '223.5.5.5',
    });
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    const relayIn = cfg.inbounds.find((i: { tag?: string }) => i.tag === 'lan-relay-in');
    expect(relayIn).toBeUndefined();
    const tunIn = cfg.inbounds.find((i: { tag?: string }) => i.tag === 'tun-in');
    expect(tunIn.route_exclude_address).toContain('10.144.144.0/24');
  });

  it('fills hysteria2/tuic defaults for legacy configs while keeping vless-relay as the default', () => {
    const legacy = normalizeVirtualLanSettings({
      enabled: true,
      networkSecret: 'secret-123',
      hostname: 'my-pc',
    });
    expect(legacy.transport).toBe('vless-relay');
    expect(legacy.proxyAddress).toBe('106.52.205.122');
    expect(legacy.proxyPort).toBe(443);
    expect(legacy.proxyPassword).toBe('');
    expect(legacy.proxyUuid).toBe('');
    expect(legacy.proxySni).toBe('www.tencent.com');
    expect(legacy.proxyInsecure).toBe(true);

    const hy2 = normalizeVirtualLanSettings({
      enabled: true,
      networkSecret: 'secret-123',
      hostname: 'my-pc',
      transport: 'hysteria2',
    });
    expect(hy2.proxyPort).toBe(443);
    expect(hy2.proxyAddress).toBe('106.52.205.122');
    expect(hy2.proxySni).toBe('www.tencent.com');
    expect(hy2.proxyInsecure).toBe(true);

    const tuic = normalizeVirtualLanSettings({
      enabled: true,
      networkSecret: 'secret-123',
      hostname: 'my-pc',
      transport: 'tuic',
    });
    expect(tuic.proxyPort).toBe(8443);
    expect(tuic.proxyAddress).toBe('106.52.205.122');
    expect(tuic.proxySni).toBe('www.tencent.com');
    expect(tuic.proxyInsecure).toBe(true);

    const custom = normalizeVirtualLanSettings({
      ...tuic,
      proxyPort: 9443,
      proxyAddress: 'vpn.example.com',
      proxySni: 'edge.example.com',
      proxyInsecure: false,
    });
    expect(custom.proxyPort).toBe(9443);
    expect(custom.proxyAddress).toBe('vpn.example.com');
    expect(custom.proxySni).toBe('edge.example.com');
    expect(custom.proxyInsecure).toBe(false);

    const root = createTestRoot(true);
    const loaded = loadSettings(root, false);
    expect(loaded.VirtualLan?.proxyAddress).toBe('106.52.205.122');
    expect(loaded.VirtualLan?.proxyPort).toBe(443);
    expect(loaded.VirtualLan?.proxySni).toBe('www.tencent.com');
    expect(loaded.VirtualLan?.proxyInsecure).toBe(true);
  });

  it('validates hysteria2 and tuic required fields and defaults', () => {
    const base = normalizeVirtualLanSettings({
      enabled: true,
      networkName: 'kiri-lan',
      networkSecret: 'secret-123',
      hostname: 'my-pc',
      transport: 'hysteria2',
      proxyPassword: 'hy2-secret',
    });
    expect(() => validateVirtualLanSettings({ ...base, proxyPassword: '' })).toThrow(/密码/);
    expect(() => validateVirtualLanSettings({ ...base, proxyPassword: 'bad\npw' })).toThrow(
      /控制字符/,
    );
    expect(() => validateVirtualLanSettings({ ...base, proxyAddress: 'bad address' })).toThrow(
      /地址/,
    );
    expect(() => validateVirtualLanSettings({ ...base, proxySni: 'bad sni' })).toThrow(/SNI/);
    const hy2 = validateVirtualLanSettings({
      ...base,
      proxyAddress: '106.52.205.122',
      proxyPort: 443,
      proxySni: 'www.tencent.com',
    });
    expect(hy2.transport).toBe('hysteria2');
    expect(hy2.proxyPort).toBe(443);
    expect(hy2.proxyInsecure).toBe(true);

    const tuicBase = normalizeVirtualLanSettings({ ...base, transport: 'tuic' });
    expect(tuicBase.proxyPort).toBe(8443);
    expect(() => validateVirtualLanSettings({ ...tuicBase, proxyPassword: '' })).toThrow(/密码/);
    expect(() => validateVirtualLanSettings({ ...tuicBase, proxyUuid: '' })).toThrow(/UUID/);
    expect(() => validateVirtualLanSettings({ ...tuicBase, proxyUuid: 'not-a-uuid' })).toThrow(
      /UUID/,
    );
    const tuic = validateVirtualLanSettings({
      ...tuicBase,
      proxyUuid: '11111111-1111-1111-1111-111111111111',
      proxyPassword: 'tuic-secret',
      proxyInsecure: false,
    });
    expect(tuic.proxyUuid).toBe('11111111-1111-1111-1111-111111111111');
    expect(tuic.proxyPort).toBe(8443);
    expect(tuic.proxyInsecure).toBe(false);
  });

  it('keeps EasyTier on the local lan-relay peer in hysteria2 and tuic modes', () => {
    const hy2 = validateVirtualLanSettings({
      enabled: true,
      networkName: 'kiri-lan',
      networkSecret: 'secret-123',
      hostname: 'my-pc',
      ipv4: '10.144.144.3',
      subnetCidr: '10.144.144.0/24',
      devName: 'kiri-lan',
      transport: 'hysteria2',
      proxyPassword: 'hy2-secret',
    });
    expect(virtualLanUsesRelay(hy2)).toBe(true);
    expect(virtualLanNeedsDomestic(hy2)).toBe(false);
    expect(buildEasyTierPeerUri(hy2)).toBe('tcp://127.0.0.1:11011');
    const toml = buildEasyTierConfigToml(hy2);
    expect(toml).toContain('uri = "tcp://127.0.0.1:11011"');
    expect(toml).toContain('listeners = []');
    expect(toml).toContain('ipv4 = "10.144.144.3/24"');
    expect(toml).toContain('dev_name = "kiri-lan"');
    expect(toml).toContain('network_name = "kiri-lan"');
    expect(toml).toContain('network_secret = "secret-123"');
    expect(toml).toContain('disable_p2p = true');
    expect(toml).toContain('disable_udp_hole_punching = true');
    expect(toml).toContain('disable_ipv6 = true');
    expect(toml).toContain('private_mode = true');

    const tuic = validateVirtualLanSettings({
      ...hy2,
      transport: 'tuic',
      proxyUuid: '11111111-1111-1111-1111-111111111111',
    });
    expect(virtualLanUsesRelay(tuic)).toBe(true);
    expect(virtualLanNeedsDomestic(tuic)).toBe(false);
    expect(buildEasyTierPeerUri(tuic)).toBe('tcp://127.0.0.1:11011');
    expect(buildEasyTierConfigToml(tuic)).toContain('uri = "tcp://127.0.0.1:11011"');
  });

  it('builds hysteria2 lan-relay config without depending on domestic upstream', () => {
    const root = createTestRoot(true);
    const settings = loadSettings(root, false);
    const hy2Lan = validateVirtualLanSettings({
      ...settings.VirtualLan,
      transport: 'hysteria2',
      proxyAddress: '106.52.205.122',
      proxyPort: 443,
      proxyPassword: 'hy2-secret',
      proxySni: 'www.tencent.com',
      proxyInsecure: true,
    });
    const hy2Settings = {
      ...settings,
      DomesticUpstream: {},
      VirtualLan: hy2Lan,
    };
    const relay = buildLanRelayConfig(root, hy2Settings) as {
      inbounds: Array<Record<string, unknown>>;
      outbounds: Array<Record<string, unknown>>;
      route: { rules: Array<Record<string, unknown>>; final: string };
    };
    expect(relay.inbounds).toEqual([
      {
        type: 'direct',
        tag: 'lan-relay-in',
        listen: '127.0.0.1',
        listen_port: 11011,
        override_address: '127.0.0.1',
        override_port: 11010,
      },
    ]);
    expect(relay.outbounds).toHaveLength(2);
    expect(relay.outbounds[0]).toMatchObject({ type: 'direct', tag: 'direct' });
    const hy2Outbound = relay.outbounds[1];
    expect(hy2Outbound).toMatchObject({
      type: 'hysteria2',
      tag: 'lan-proxy',
      server: '106.52.205.122',
      server_port: 443,
      password: 'hy2-secret',
      up_mbps: 30,
      down_mbps: 100,
      tls: {
        enabled: true,
        server_name: 'www.tencent.com',
        insecure: true,
        alpn: ['h3'],
      },
    });
    expect(hy2Outbound).not.toHaveProperty('uuid');
    expect(relay.route).toEqual({
      auto_detect_interface: true,
      rules: [{ inbound: ['lan-relay-in'], action: 'route', outbound: 'lan-proxy' }],
      final: 'direct',
      default_domain_resolver: { server: 'china-dns' },
    });
    expect(relay.outbounds.some((o) => o.tag === 'domestic')).toBe(false);
    expect(JSON.stringify(relay)).not.toContain('11111111-1111-1111-1111-111111111111');

    const hash = hashLanRelayConfig(relay as unknown as Record<string, unknown>);
    expect(hashLanRelayConfig(buildLanRelayConfig(root, hy2Settings))).toBe(hash);
    const changed = buildLanRelayConfig(root, {
      ...hy2Settings,
      VirtualLan: { ...hy2Lan, proxyPassword: 'other-secret' },
    });
    expect(hashLanRelayConfig(changed)).not.toBe(hash);
  });

  it('builds tuic lan-relay config without depending on domestic upstream', () => {
    const root = createTestRoot(true);
    const settings = loadSettings(root, false);
    const tuicLan = validateVirtualLanSettings({
      ...settings.VirtualLan,
      transport: 'tuic',
      proxyAddress: '106.52.205.122',
      proxyPort: 8443,
      proxyPassword: 'tuic-secret',
      proxyUuid: '22222222-2222-2222-2222-222222222222',
      proxySni: 'www.tencent.com',
      proxyInsecure: false,
    });
    const tuicSettings = {
      ...settings,
      DomesticUpstream: {},
      VirtualLan: tuicLan,
    };
    const relay = buildLanRelayConfig(root, tuicSettings) as {
      inbounds: Array<Record<string, unknown>>;
      outbounds: Array<Record<string, unknown>>;
      route: { rules: Array<Record<string, unknown>>; final: string };
    };
    expect(relay.inbounds).toEqual([
      {
        type: 'direct',
        tag: 'lan-relay-in',
        listen: '127.0.0.1',
        listen_port: 11011,
        override_address: '127.0.0.1',
        override_port: 11010,
      },
    ]);
    expect(relay.outbounds).toHaveLength(2);
    const tuicOutbound = relay.outbounds[1];
    expect(tuicOutbound).toMatchObject({
      type: 'tuic',
      tag: 'lan-proxy',
      server: '106.52.205.122',
      server_port: 8443,
      uuid: '22222222-2222-2222-2222-222222222222',
      password: 'tuic-secret',
      congestion_control: 'bbr',
      udp_relay_mode: 'native',
      tls: {
        enabled: true,
        server_name: 'www.tencent.com',
        insecure: false,
        alpn: ['h3'],
      },
    });
    expect(relay.route.rules).toEqual([
      { inbound: ['lan-relay-in'], action: 'route', outbound: 'lan-proxy' },
    ]);
    expect(relay.route.final).toBe('direct');
    expect(relay.outbounds.some((o) => o.tag === 'domestic')).toBe(false);
    expect(JSON.stringify(relay)).not.toContain('106.52.205.122:443');

    expect(() =>
      buildLanRelayConfig(root, {
        ...tuicSettings,
        VirtualLan: { ...tuicLan, proxyPassword: '' },
      }),
    ).toThrow(/密码/);
    expect(() =>
      buildLanRelayConfig(root, {
        ...tuicSettings,
        VirtualLan: { ...tuicLan, proxyUuid: 'bad-uuid' },
      }),
    ).toThrow(/UUID/);
  });

  it('plans hysteria2/tuic runtime without domestic proxy and switches modes cleanly', () => {
    const hy2 = normalizeVirtualLanSettings({
      enabled: true,
      networkSecret: 'secret-123',
      hostname: 'my-pc',
      transport: 'hysteria2',
      proxyPassword: 'hy2-secret',
    });
    expect(planVirtualLanRuntime(hy2, { hasDomestic: false, elevated: true, coreAllowed: true })).toEqual({
      direct: false,
      wantLan: true,
      wantLanRelay: true,
      wantEasyTier: true,
    });
    expect(
      planVirtualLanRuntime(hy2, { hasDomestic: false, elevated: true, coreAllowed: false }),
    ).toMatchObject({ wantLan: true, wantLanRelay: false, wantEasyTier: false });

    const tuic = normalizeVirtualLanSettings({
      ...hy2,
      transport: 'tuic',
      proxyUuid: '11111111-1111-1111-1111-111111111111',
    });
    expect(planVirtualLanRuntime(tuic, { hasDomestic: false, elevated: true, coreAllowed: true })).toEqual({
      direct: false,
      wantLan: true,
      wantLanRelay: true,
      wantEasyTier: true,
    });

    const direct = normalizeVirtualLanSettings({ ...hy2, transport: 'direct' });
    expect(
      planVirtualLanRuntime(direct, { hasDomestic: false, elevated: true, coreAllowed: false }),
    ).toEqual({ direct: true, wantLan: true, wantLanRelay: false, wantEasyTier: true });

    const vless = normalizeVirtualLanSettings({ ...hy2, transport: 'vless-relay' });
    expect(
      planVirtualLanRuntime(vless, { hasDomestic: false, elevated: true, coreAllowed: true }),
    ).toMatchObject({ wantLan: false, wantLanRelay: false, wantEasyTier: false });
    expect(
      planVirtualLanRuntime(vless, { hasDomestic: true, elevated: true, coreAllowed: true }),
    ).toEqual({ direct: false, wantLan: true, wantLanRelay: true, wantEasyTier: true });

    // Relay configs switch per transport and the vless-relay fallback stays intact.
    const root = createTestRoot(true);
    const settings = loadSettings(root, false);
    const hy2Relay = buildLanRelayConfig(root, { ...settings, DomesticUpstream: {}, VirtualLan: hy2 });
    const tuicRelay = buildLanRelayConfig(root, { ...settings, DomesticUpstream: {}, VirtualLan: tuic });
    const vlessRelay = buildLanRelayConfig(root, settings);
    expect(hashLanRelayConfig(hy2Relay)).not.toBe(hashLanRelayConfig(tuicRelay));
    expect(hashLanRelayConfig(tuicRelay)).not.toBe(hashLanRelayConfig(vlessRelay));
    expect((vlessRelay.outbounds as Array<Record<string, unknown>>).some((o) => o.tag === 'domestic')).toBe(true);
  });

  it('persists hysteria2/tuic fields through settings.local.json', async () => {
    const root = createTestRoot(false);
    const settings = loadSettings(root, false);
    const cfg = validateVirtualLanSettings({
      ...settings.VirtualLan,
      enabled: false,
      networkSecret: 'secret-123',
      transport: 'tuic',
      proxyAddress: '106.52.205.122',
      proxyPort: 8443,
      proxyPassword: 'tuic-secret',
      proxyUuid: '33333333-3333-3333-3333-333333333333',
      proxySni: 'www.tencent.com',
      proxyInsecure: false,
    });
    const res = await saveAndApplyVirtualLan(root, cfg);
    expect(res.ok).toBe(true);
    const local = JSON.parse(
      fs.readFileSync(path.join(root, 'config', 'settings.local.json'), 'utf-8'),
    );
    expect(local.VirtualLan).toMatchObject({
      transport: 'tuic',
      proxyAddress: '106.52.205.122',
      proxyPort: 8443,
      proxyPassword: 'tuic-secret',
      proxyUuid: '33333333-3333-3333-3333-333333333333',
      proxySni: 'www.tencent.com',
      proxyInsecure: false,
    });
    const reloaded = loadSettings(root, false);
    expect(reloaded.VirtualLan?.transport).toBe('tuic');
    expect(reloaded.VirtualLan?.proxyPort).toBe(8443);

    const invalid = await saveAndApplyVirtualLan(root, { ...cfg, proxyUuid: 'bad-uuid' });
    expect(invalid.ok).toBe(false);
    expect(invalid.message).toContain('UUID');
  });

  it('escapes TOML control characters and rejects newlines in validated fields', () => {
    const cfg = normalizeVirtualLanSettings({
      enabled: true,
      networkName: 'kiri-lan',
      networkSecret: 'sec"\nsecret2',
      hostname: 'host"\r\nx',
    });
    const toml = buildEasyTierConfigToml(cfg);
    expect(toml).toContain('hostname = "host\\"\\r\\nx"');
    expect(toml).toContain('network_secret = "sec\\"\\nsecret2"');

    expect(() =>
      validateVirtualLanSettings({ ...cfg, networkSecret: 'secret-123\n[flags]' }),
    ).toThrow(/控制字符|换行/);
    expect(() =>
      validateVirtualLanSettings({ ...cfg, networkSecret: 'secret-123', hostname: 'bad\nhost' }),
    ).toThrow(/控制字符|换行/);
    expect(redactEasyTierLogLine('network_secret = "abc\\"def"')).toBe('network_secret = "***"');
  });

  it('rejects virtual LAN ports that collide with Kiri gateway ports', async () => {
    const root = createTestRoot(false);
    const cfg = normalizeVirtualLanSettings({
      ...DEFAULT_SETTINGS.VirtualLan,
      enabled: false,
      networkSecret: 'secret-123',
      relayPort: DEFAULT_SETTINGS.PublicPort,
    });
    const res = await saveAndApplyVirtualLan(root, cfg);
    expect(res.ok).toBe(false);
    expect(res.message).toContain('端口');
  });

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
    expect(virtualLanConfigEquals(base, { ...base, transport: 'direct' })).toBe(false);
    expect(virtualLanConfigEquals(base, { ...base, directAddress: '1.2.3.4' })).toBe(false);
    expect(virtualLanConfigEquals(base, { ...base, directPort: 12010 })).toBe(false);
    expect(virtualLanConfigEquals(base, { ...base, directProtocol: 'tcp' })).toBe(false);
    expect(virtualLanConfigEquals(base, { ...base, proxyAddress: '1.2.3.4' })).toBe(false);
    expect(virtualLanConfigEquals(base, { ...base, proxyPort: 8443 })).toBe(false);
    expect(virtualLanConfigEquals(base, { ...base, proxyPassword: 'other' })).toBe(false);
    expect(virtualLanConfigEquals(base, { ...base, proxyUuid: '11111111-1111-1111-1111-111111111111' })).toBe(false);
    expect(virtualLanConfigEquals(base, { ...base, proxySni: 'other.example.com' })).toBe(false);
    expect(virtualLanConfigEquals(base, { ...base, proxyInsecure: false })).toBe(false);
    expect(virtualLanConfigEquals(base, null)).toBe(false);
    expect(virtualLanConfigEquals(null, null)).toBe(true);
  });

  it('keeps lan-relay-in out of the main core config while excluding the virtual LAN subnet from TUN', async () => {
    const root = createTestRoot(true);
    const { configPath } = await generateSingBoxConfig(root, {
      skipAdapterCheck: true,
      directDnsOverride: '223.5.5.5',
    });
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

    const relayIn = cfg.inbounds.find((i: { tag?: string }) => i.tag === 'lan-relay-in');
    expect(relayIn).toBeUndefined();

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
    expect(
      rules.some((r) => Array.isArray(r.inbound) && (r.inbound as string[]).includes('lan-relay-in')),
    ).toBe(false);
  });

  it('builds a dedicated relay config that survives main core reloads', () => {
    const root = createTestRoot(true);
    const settings = loadSettings(root, false);
    const relay = buildLanRelayConfig(root, settings) as {
      inbounds: Array<Record<string, unknown>>;
      outbounds: Array<Record<string, unknown>>;
      route: { rules: Array<Record<string, unknown>>; final: string };
      dns: { servers: Array<Record<string, unknown>> };
    };

    expect(relay.inbounds).toEqual([
      {
        type: 'direct',
        tag: 'lan-relay-in',
        listen: '127.0.0.1',
        listen_port: 11011,
        override_address: '127.0.0.1',
        override_port: 11010,
      },
    ]);
    const domestic = relay.outbounds.find((o) => o.tag === 'domestic')!;
    expect(domestic.server).toBe('106.52.205.122');
    expect(domestic.bind_interface).toBe('Ethernet');
    expect(domestic.domain_resolver).toEqual({ server: 'china-dns' });
    expect(relay.route.rules).toEqual([
      { inbound: ['lan-relay-in'], action: 'route', outbound: 'domestic' },
    ]);
    expect(relay.route.final).toBe('direct');
    expect(relay.dns.servers[0]).toMatchObject({
      server: '223.5.5.5',
      server_port: 53,
      detour: 'direct',
    });

    const hash = hashLanRelayConfig(relay as unknown as Record<string, unknown>);
    expect(
      hashLanRelayConfig(buildLanRelayConfig(root, settings)),
    ).toBe(hash);
    const changed = buildLanRelayConfig(root, {
      ...settings,
      VirtualLan: { ...settings.VirtualLan, relayPort: 12011 },
    });
    expect(hashLanRelayConfig(changed)).not.toBe(hash);

    const written = writeLanRelayConfig(root, settings, { skipSingBoxCheck: true });
    expect(written.hash).toBe(hash);
    expect(fs.existsSync(written.configPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(written.configPath, 'utf-8')).inbounds[0].listen_port).toBe(11011);
  });

  it('rejects selector/urltest domestic upstream for the dedicated relay', () => {
    const root = createTestRoot(true);
    const settings = loadSettings(root, false);
    expect(() =>
      buildLanRelayConfig(root, {
        ...settings,
        DomesticUpstream: { type: 'selector', outbounds: [] },
      }),
    ).toThrow(/国内代理只支持单条服务器配置/);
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
