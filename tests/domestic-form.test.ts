import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSettings } from '../src/core/settings';
import { saveKiriRules } from '../src/core/service-control';
import {
  buildDomesticOutbound,
  emptyDomesticForm,
  parseDomesticForm,
  VLESS_UUID_PATTERN,
} from '../src/shared/domestic-form';

const UUID = '6f1c2f0e-6a4b-4c8e-9d3a-1b2c3d4e5f60';

describe('国内代理表单', () => {
  it('从 VLESS + WebSocket + TLS 配置解析并保留未知字段', () => {
    const result = parseDomesticForm({
      type: 'vless',
      tag: 'domestic',
      server: '1.2.3.4',
      server_port: 443,
      uuid: UUID,
      flow: 'xtls-rprx-vision',
      tls: { enabled: true, server_name: 'example.com', utls: { enabled: true } },
      transport: { type: 'ws', path: '/ws', headers: { Host: 'example.com', 'X-Test': '1' } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.form.protocol).toBe('vless');
    expect(result.form.server).toBe('1.2.3.4');
    expect(result.form.serverPort).toBe('443');
    expect(result.form.credential).toBe(UUID);
    expect(result.form.tlsEnabled).toBe(true);
    expect(result.form.serverName).toBe('example.com');
    expect(result.form.transportType).toBe('ws');
    expect(result.form.transportPath).toBe('/ws');
    expect(result.form.transportHost).toBe('example.com');
    expect(result.form.extra.top).toEqual({ tag: 'domestic', flow: 'xtls-rprx-vision' });
    expect(result.form.extra.tls).toEqual({ utls: { enabled: true } });
    expect(result.form.extra.transport).toEqual({ headers: { 'X-Test': '1' } });
  });

  it('表单构建出的配置可再次解析且字段一致', () => {
    const form = {
      ...emptyDomesticForm(),
      protocol: 'vless' as const,
      server: '1.2.3.4',
      serverPort: '8443',
      credential: UUID,
      tlsEnabled: true,
      serverName: 'example.com',
      transportType: 'ws',
      transportPath: '/ws',
      transportHost: 'cdn.example.com',
    };
    const built = buildDomesticOutbound(form);
    expect(built.errors).toEqual({});
    expect(built.value).toMatchObject({
      type: 'vless',
      server: '1.2.3.4',
      server_port: 8443,
      uuid: UUID,
      tls: { enabled: true, server_name: 'example.com' },
      transport: { type: 'ws', path: '/ws', headers: { Host: 'cdn.example.com' } },
    });
    const reparsed = parseDomesticForm(built.value);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    expect(reparsed.form).toMatchObject({
      protocol: 'vless',
      server: '1.2.3.4',
      serverPort: '8443',
      credential: UUID,
      tlsEnabled: true,
      serverName: 'example.com',
      transportType: 'ws',
      transportPath: '/ws',
      transportHost: 'cdn.example.com',
    });
  });

  it('空表单输出空对象，便于清除现有配置', () => {
    const built = buildDomesticOutbound(emptyDomesticForm());
    expect(built).toEqual({ value: {}, errors: {} });
  });

  it('Trojan 表单构建与解析保持字段一致', () => {
    const built = buildDomesticOutbound({
      ...emptyDomesticForm(),
      protocol: 'trojan',
      server: '5.6.7.8',
      serverPort: '443',
      credential: 'secret',
      tlsEnabled: true,
      serverName: 'trojan.example.com',
      transportType: 'ws',
      transportPath: '/t',
    });
    expect(built.errors).toEqual({});
    expect(built.value).toEqual({
      type: 'trojan',
      server: '5.6.7.8',
      server_port: 443,
      password: 'secret',
      tls: { enabled: true, server_name: 'trojan.example.com' },
      transport: { type: 'ws', path: '/t' },
    });
    const reparsed = parseDomesticForm(built.value);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    expect(reparsed.form).toMatchObject({
      protocol: 'trojan',
      server: '5.6.7.8',
      serverPort: '443',
      credential: 'secret',
      tlsEnabled: true,
      serverName: 'trojan.example.com',
      transportType: 'ws',
      transportPath: '/t',
    });
  });

  it('旧配置残留 Shadowsocks 时温和降级并提示改用 VLESS 或 Trojan', () => {
    const parsed = parseDomesticForm({
      type: 'shadowsocks',
      server: '5.6.7.8',
      server_port: 8388,
      method: 'aes-256-gcm',
      password: 'secret',
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('Shadowsocks');
    expect(parsed.error).toContain('VLESS');
    expect(parsed.error).toContain('Trojan');
  });

  it('字段级校验覆盖缺 UUID、端口与服务器', () => {
    const built = buildDomesticOutbound({
      ...emptyDomesticForm(),
      protocol: 'vless',
      server: '',
      serverPort: 'abc',
      credential: 'not-a-uuid',
    });
    expect(built.errors.server).toBeTruthy();
    expect(built.errors.serverPort).toContain('数字');
    expect(built.errors.credential).toContain('UUID');
    expect(VLESS_UUID_PATTERN.test('not-a-uuid')).toBe(false);
  });

  it('端口范围与路径格式校验', () => {
    const built = buildDomesticOutbound({
      ...emptyDomesticForm(),
      protocol: 'vless',
      server: 'example.com',
      serverPort: '70000',
      credential: UUID,
      transportType: 'ws',
      transportPath: 'ws',
    });
    expect(built.errors.serverPort).toContain('1-65535');
    expect(built.errors.transportPath).toContain('/');
  });

  it('不支持的协议要求使用 JSON 模式', () => {
    const parsed = parseDomesticForm({ type: 'wireguard', server: 'x', server_port: 443 });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain('JSON');
  });

  it('保存后可从磁盘重新读取 VLESS 表单字段（模拟重启控制台）', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-domestic-form-'));
    try {
      const built = buildDomesticOutbound({
        ...emptyDomesticForm(),
        protocol: 'vless',
        server: '1.2.3.4',
        serverPort: '8443',
        credential: UUID,
        tlsEnabled: true,
        serverName: 'example.com',
        transportType: 'ws',
        transportPath: '/ws',
        transportHost: 'cdn.example.com',
      });
      expect(built.errors).toEqual({});

      const saved = saveKiriRules(tempRoot, [], [], built.value, [], 'direct');
      expect(saved.ok).toBe(true);

      const reloaded = loadSettings(tempRoot, false);
      expect(reloaded.DomesticUpstream).toMatchObject({
        type: 'vless',
        server: '1.2.3.4',
        server_port: 8443,
        uuid: UUID,
        tls: { enabled: true, server_name: 'example.com' },
        transport: { type: 'ws', path: '/ws', headers: { Host: 'cdn.example.com' } },
      });
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
