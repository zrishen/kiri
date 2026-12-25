import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GatewaySettings } from '../shared/types';
import { protectSecretFile, stableStringify } from './atomic-fs';
import {
  isValidProxyUuid,
  normalizeVirtualLanSettings,
  virtualLanUsesRelay,
} from './easytier';
import { resolveSingBoxBinary } from './settings';

const LAN_RELAY_DNS = '223.5.5.5';
const HYSTERIA2_UP_MBPS = 30;
const HYSTERIA2_DOWN_MBPS = 100;

export interface LanRelayConfigWriteOptions {
  skipSingBoxCheck?: boolean;
}

export interface LanRelayConfigResult {
  configPath: string;
  hash: string;
}

export function buildLanRelayConfig(
  root: string,
  settings: GatewaySettings,
): Record<string, unknown> {
  const virtualLan = normalizeVirtualLanSettings(settings.VirtualLan);
  if (!virtualLan.enabled) {
    throw new Error('虚拟局域网未启用。');
  }
  if (!virtualLanUsesRelay(virtualLan)) {
    throw new Error('虚拟局域网直连模式不需要本地中转。');
  }

  const bindIface = String(settings.PhysicalInterface || '').trim();
  const directOutbound: Record<string, unknown> = {
    type: 'direct',
    tag: 'direct',
    domain_resolver: { server: 'china-dns' },
  };
  if (bindIface) {
    directOutbound.bind_interface = bindIface;
  }

  let outboundTag = 'domestic';
  let proxyOutbound: Record<string, unknown>;
  if (virtualLan.transport === 'hysteria2' || virtualLan.transport === 'tuic') {
    if (!virtualLan.proxyPassword) {
      throw new Error('虚拟局域网代理缺少密码。');
    }
    outboundTag = 'lan-proxy';
    if (virtualLan.transport === 'hysteria2') {
      proxyOutbound = {
        type: 'hysteria2',
        tag: 'lan-proxy',
        server: virtualLan.proxyAddress,
        server_port: virtualLan.proxyPort,
        password: virtualLan.proxyPassword,
        up_mbps: HYSTERIA2_UP_MBPS,
        down_mbps: HYSTERIA2_DOWN_MBPS,
        tls: {
          enabled: true,
          server_name: virtualLan.proxySni,
          insecure: virtualLan.proxyInsecure,
          alpn: ['h3'],
        },
        domain_resolver: { server: 'china-dns' },
      };
    } else {
      if (!isValidProxyUuid(virtualLan.proxyUuid)) {
        throw new Error(`TUIC UUID 格式无效：${virtualLan.proxyUuid}`);
      }
      proxyOutbound = {
        type: 'tuic',
        tag: 'lan-proxy',
        server: virtualLan.proxyAddress,
        server_port: virtualLan.proxyPort,
        uuid: virtualLan.proxyUuid,
        password: virtualLan.proxyPassword,
        congestion_control: 'bbr',
        udp_relay_mode: 'native',
        tls: {
          enabled: true,
          server_name: virtualLan.proxySni,
          insecure: virtualLan.proxyInsecure,
          alpn: ['h3'],
        },
        domain_resolver: { server: 'china-dns' },
      };
    }
    if (bindIface) {
      proxyOutbound.bind_interface = bindIface;
    }
  } else {
    const domesticRaw = settings.DomesticUpstream || {};
    const domesticType = String(domesticRaw.type || '').trim();
    if (!domesticType) {
      throw new Error('虚拟局域网缺少国内代理（Reality）配置。');
    }
    if (domesticType === 'selector' || domesticType === 'urltest') {
      throw new Error('国内代理只支持单条服务器配置。');
    }
    proxyOutbound = {
      ...structuredClone(domesticRaw),
      tag: 'domestic',
      domain_resolver: { server: 'china-dns' },
    };
    if (bindIface) {
      proxyOutbound.bind_interface = bindIface;
    }
  }

  return {
    log: {
      level: 'warn',
      timestamp: true,
      output: path.join(root, 'logs', 'lan-relay.log'),
    },
    dns: {
      servers: [
        {
          type: 'udp',
          tag: 'china-dns',
          server: LAN_RELAY_DNS,
          server_port: 53,
          detour: 'direct',
        },
      ],
      final: 'china-dns',
      strategy: 'ipv4_only',
    },
    inbounds: [
      {
        type: 'direct',
        tag: 'lan-relay-in',
        listen: '127.0.0.1',
        listen_port: virtualLan.relayPort,
        override_address: virtualLan.remoteAddress,
        override_port: virtualLan.remotePort,
      },
    ],
    outbounds: [directOutbound, proxyOutbound],
    route: {
      auto_detect_interface: true,
      rules: [
        {
          inbound: ['lan-relay-in'],
          action: 'route',
          outbound: outboundTag,
        },
      ],
      final: 'direct',
      default_domain_resolver: { server: 'china-dns' },
    },
  };
}

export function hashLanRelayConfig(config: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(stableStringify(config), 'utf-8').digest('hex');
}

export function writeLanRelayConfig(
  root: string,
  settings: GatewaySettings,
  options: LanRelayConfigWriteOptions = {},
): LanRelayConfigResult {
  const config = buildLanRelayConfig(root, settings);
  const text = stableStringify(config);
  const hash = crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
  const targetPath = path.join(root, 'state', 'lan-relay.json');
  const stagingPath = `${targetPath}.stage`;

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
  fs.writeFileSync(stagingPath, text, 'utf-8');

  try {
    if (!options.skipSingBoxCheck) {
      const singBox = resolveSingBoxBinary(root);
      if (!fs.existsSync(singBox)) {
        throw new Error(`未找到内核可执行文件：${singBox}`);
      }
      execFileSync(singBox, ['check', '-D', root, '-c', stagingPath], {
        stdio: 'pipe',
        windowsHide: true,
        timeout: 15_000,
      });
    }
    fs.renameSync(stagingPath, targetPath);
    protectSecretFile(targetPath);
  } finally {
    if (fs.existsSync(stagingPath)) {
      try {
        fs.unlinkSync(stagingPath);
      } catch {
        // Ignore cleanup error
      }
    }
  }

  return { configPath: targetPath, hash };
}
