import { describe, expect, it } from 'vitest';
import { buildRuntimeEntryIndex, resolveNodeEntryOverride } from '../src/core/node-entry-map';
import type { RuntimeNodeOutbound, RuntimeOutboundsPayload } from '../src/core/runtime-outbounds';

type SubscriptionNodeEntry = Parameters<typeof resolveNodeEntryOverride>[0];

const runtimeNode = (overrides: Partial<RuntimeNodeOutbound> = {}): RuntimeNodeOutbound => ({
  type: 'trojan',
  tag: 'runtime-000',
  server: 'iepl003.ioioioioioio.com',
  server_port: 20130,
  password: 'pw',
  tls: { enabled: true, server_name: 'hk.catxstar.com' },
  ...overrides,
});

const subscriptionNode = (overrides: Partial<SubscriptionNodeEntry> = {}): SubscriptionNodeEntry => ({
  name: '台湾-IEPL 03',
  type: 'trojan',
  server: 'Sclass-C2.catcat321.com',
  serverPort: 20130,
  password: 'pw',
  sni: 'hk.catxstar.com',
  ...overrides,
});

const payload = (
  nodes: RuntimeNodeOutbound[],
  names: Record<string, string>,
): RuntimeOutboundsPayload => ({
  updated_at: '2026-12-07T00:00:00.000Z',
  region: '运行时',
  group: 'runtime',
  names,
  nodes,
});

describe('node entry map', () => {
  it('uses the runtime server when both snapshots agree on the port', () => {
    expect(resolveNodeEntryOverride(subscriptionNode(), runtimeNode())).toEqual({
      server: 'iepl003.ioioioioioio.com',
      serverPort: 20130,
      mode: 'port-match',
    });
  });

  it('combines the runtime server with the fresh subscription port for IEPL lines', () => {
    const runtime = runtimeNode({ server: 'iepl1.ioioioioioio.com', server_port: 20200 });
    const subscription = subscriptionNode({ name: '台湾-IEPL 01', serverPort: 20233 });
    expect(resolveNodeEntryOverride(subscription, runtime)).toEqual({
      server: 'iepl1.ioioioioioio.com',
      serverPort: 20233,
      mode: 'iepl-subscription-port',
    });
  });

  it('leaves relay and direct lines alone when their ports rotated and nothing was verified', () => {
    const runtime = runtimeNode({ server: 'z1.ioioioioioio.com', server_port: 59116 });
    const subscription = subscriptionNode({ name: '香港-中转 01', serverPort: 58402 });
    expect(resolveNodeEntryOverride(subscription, runtime)).toBeNull();
  });

  it('prefers a recently verified runtime port even when the subscription port differs', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const runtime = runtimeNode({
      server: 'z1.ioioioioioio.com',
      server_port: 56675,
      source: 'sakura-helper-endpoint',
      verified_at: '2026-12-14T10:00:00Z',
    });
    const subscription = subscriptionNode({ name: '🇭🇰|香港-中转 01', serverPort: 58402 });
    expect(resolveNodeEntryOverride(subscription, runtime, now)).toEqual({
      server: 'z1.ioioioioioio.com',
      serverPort: 56675,
      mode: 'verified-runtime',
    });
  });

  it('stops trusting a verified runtime port after the freshness window', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const runtime = runtimeNode({
      server: 'z1.ioioioioioio.com',
      server_port: 56675,
      verified_at: '2026-12-12T10:00:00Z',
    });
    const subscription = subscriptionNode({ name: '🇭🇰|香港-中转 01', serverPort: 58402 });
    expect(resolveNodeEntryOverride(subscription, runtime, now)).toBeNull();
  });

  it('still rejects a verified runtime node when credentials or SNI disagree', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const runtime = runtimeNode({
      server: 'z1.ioioioioioio.com',
      server_port: 56675,
      verified_at: '2026-12-14T10:00:00Z',
    });
    const name = '🇭🇰|香港-中转 01';
    expect(
      resolveNodeEntryOverride(subscriptionNode({ name, serverPort: 58402, password: 'other' }), runtime, now),
    ).toBeNull();
    expect(
      resolveNodeEntryOverride(
        subscriptionNode({ name, serverPort: 58402, sni: 'other.example.com' }),
        runtime,
        now,
      ),
    ).toBeNull();
  });

  it('rejects mismatched credentials, SNI, type, or invalid ports', () => {
    expect(
      resolveNodeEntryOverride(subscriptionNode({ password: 'other' }), runtimeNode()),
    ).toBeNull();
    expect(
      resolveNodeEntryOverride(subscriptionNode({ sni: 'other.example.com' }), runtimeNode()),
    ).toBeNull();
    expect(
      resolveNodeEntryOverride(subscriptionNode({ type: 'vless' }), runtimeNode()),
    ).toBeNull();
    expect(
      resolveNodeEntryOverride(subscriptionNode({ serverPort: 0 }), runtimeNode()),
    ).toBeNull();
    expect(
      resolveNodeEntryOverride(subscriptionNode(), runtimeNode({ server_port: 70000 })),
    ).toBeNull();
    expect(resolveNodeEntryOverride(subscriptionNode(), undefined)).toBeNull();
  });

  it('drops ambiguous duplicate display names from the index', () => {
    const index = buildRuntimeEntryIndex(
      payload(
        [runtimeNode({ tag: 'runtime-000' }), runtimeNode({ tag: 'runtime-001' })],
        { 'runtime-000': '台湾-IEPL 03', 'runtime-001': '台湾-IEPL 03' },
      ),
    );
    expect(index.has('台湾-IEPL 03')).toBe(false);
  });

  it('indexes unique display names and tolerates a missing payload', () => {
    const index = buildRuntimeEntryIndex(
      payload([runtimeNode()], { 'runtime-000': '台湾-IEPL 03' }),
    );
    expect(index.get('台湾-IEPL 03')?.server).toBe('iepl003.ioioioioioio.com');
    expect(buildRuntimeEntryIndex(null).size).toBe(0);
  });
});
