import path from 'node:path';
import { formatLocalIsoTimestamp, readJsonSafe, readTextSafe, stableStringify, writeJsonAtomic } from './atomic-fs';
import { normalizeProxyMode } from './config-generator';
import { ControllerClient } from './controller-client';
import { loadSettings } from './settings';
import { loadRuntimeOutbounds } from './runtime-outbounds';
import { OutboundsPayload } from './subscription';
import { GatewaySettings } from '../shared/types';

export class StatusMonitor {
  private readonly root: string;
  private settings: GatewaySettings;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastWrittenFingerprint = '';
  private lastWrittenAt = 0;

  constructor(root: string, settings: GatewaySettings) {
    this.root = root;
    this.settings = settings;
  }

  async tick(): Promise<Record<string, unknown>> {
    this.settings = loadSettings(this.root, false);
    const secret = readTextSafe(path.join(this.root, 'state', 'controller-secret.txt'), '').trim();
    const outbounds = readJsonSafe<OutboundsPayload | null>(
      path.join(this.root, 'state', 'sakura-outbounds.json'),
      null,
    );
    const runtime = loadRuntimeOutbounds(this.root);
    const selection = readJsonSafe<Record<string, unknown>>(
      path.join(this.root, 'state', 'sakura-selection.json'),
      {},
    );
    const nodeSelection = readJsonSafe<{ mode?: string; scope?: string; node?: string }>(
      path.join(this.root, 'state', 'node-selection.json'),
      {},
    );
    const savedProxyMode = readTextSafe(path.join(this.root, 'state', 'proxy-mode.txt'), '').trim();

    let mode = normalizeProxyMode(savedProxyMode);
    let coreEmbedded = false;
    let activeRegionGroup: string | null = null;
    let activeNodeTag: string | null = null;

    if (secret) {
      const client = new ControllerClient(this.settings.ControllerPort, secret);
      try {
        const [sakuraProxy, configs] = await Promise.all([
          client.getProxy('sakura', 1500),
          client.getConfigs(1500),
        ]);
        if (configs?.mode) {
          mode = normalizeProxyMode(configs.mode);
        }
        if (sakuraProxy && ['selector', 'urltest'].includes(String(sakuraProxy.type || '').toLowerCase())) {
          coreEmbedded = true;
          const now = sakuraProxy.now || '';
          if (now.startsWith('sakura-region-')) {
            activeRegionGroup = now;
            const groupProxy = await client.getProxy(now, 1500);
            activeNodeTag = groupProxy?.now || null;
          } else if (now) {
            const maybeGroup = await client.getProxy(now, 1500);
            if (maybeGroup && Array.isArray(maybeGroup.all) && maybeGroup.all.length > 0) {
              activeNodeTag = maybeGroup.now || null;
            } else {
              activeNodeTag = now;
            }
          }
        }
      } catch {
        // Controller not reachable yet
      }
    }

    const fileHasNodes = Boolean(outbounds && Number(outbounds.count ?? 0) > 0);
    const embeddedState =
      coreEmbedded && fileHasNodes
        ? 'ready'
        : fileHasNodes
          ? 'file-only'
          : coreEmbedded
            ? 'core-only'
            : 'unavailable';

    let regionName: string | null = null;
    if (outbounds?.region_groups) {
      if (activeRegionGroup) {
        const match = Object.values(outbounds.region_groups).find((r) => r.group === activeRegionGroup);
        regionName = match?.name ?? null;
      }
      if (!regionName && activeNodeTag) {
        const match = Object.values(outbounds.region_groups).find((r) => r.nodes.includes(activeNodeTag!));
        regionName = match?.name ?? null;
        activeRegionGroup = activeRegionGroup || match?.group || null;
      }
    }
    if (!regionName && runtime && activeNodeTag) {
      const runtimeNode = runtime.nodes.find((node) => node.tag === activeNodeTag);
      if (runtimeNode) {
        regionName = runtime.region;
        activeRegionGroup = runtime.group;
      }
    }
    if (!regionName && typeof selection.region === 'string') {
      regionName = selection.region;
    }

    const finalNodeTag = activeNodeTag || (typeof selection.tag === 'string' ? selection.tag : null);
    const nodeName =
      (finalNodeTag && (outbounds?.names?.[finalNodeTag] || runtime?.names?.[finalNodeTag])) ||
      (typeof selection.name === 'string' ? selection.name : null);

    let selMode: 'auto' | 'manual' =
      this.settings.SakuraNodeSelectionMode === 'manual' ? 'manual' : 'auto';
    if (nodeSelection.mode === 'manual' || nodeSelection.mode === 'auto') {
      selMode = nodeSelection.mode;
    }
    const selScope: 'regions' | 'all' =
      nodeSelection.scope === 'all' || nodeSelection.scope === 'regions'
        ? nodeSelection.scope
        : this.settings.SakuraAutoScope === 'all'
          ? 'all'
          : 'regions';
    let manualNode = String(
      (typeof nodeSelection.node === 'string' && nodeSelection.node.trim()) ||
        (nodeSelection.mode === 'auto' ? '' : this.settings.SakuraManualNode || ''),
    ).trim();
    if (selMode === 'manual' && !manualNode) {
      selMode = 'auto';
      manualNode = '';
    }

    const corePayload = {
      mode,
      foreign: 'subscription',
      embedded_state: embeddedState,
      nodes: Number(outbounds?.count ?? 0),
      region: regionName,
      region_group: activeRegionGroup,
      node: finalNodeTag,
      node_name: nodeName,
      selection_mode: selMode,
      auto_scope: selScope,
      manual_node: manualNode || null,
      delay: typeof selection.delay === 'number' ? selection.delay : null,
      direct_domains: (this.settings.DirectDomains || []).filter(Boolean).length,
      foreign_domains: (this.settings.ForeignDomains || []).filter(Boolean).length,
      domestic_configured: Boolean(
        this.settings.DomesticUpstream && String(this.settings.DomesticUpstream.type || '').trim(),
      ),
    };
    const payload = {
      ...corePayload,
      updated_at: formatLocalIsoTimestamp(),
    };

    const fingerprint = stableStringify(corePayload);
    const now = Date.now();
    if (fingerprint !== this.lastWrittenFingerprint || now - this.lastWrittenAt >= 15_000) {
      writeJsonAtomic(path.join(this.root, 'state', 'mode.json'), payload);
      this.lastWrittenFingerprint = fingerprint;
      this.lastWrittenAt = now;
    }
    return payload;
  }

  start(intervalMs = 1500): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        await this.tick();
      } catch {
        // Keep monitor alive
      }
      if (this.running) {
        this.timer = setTimeout(loop, intervalMs);
      }
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
