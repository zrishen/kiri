import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GatewaySettings } from '../shared/types';
import { protectSecretFile, readJsonSafe, readTextSafe, writeJsonAtomic, writeTextAtomic } from './atomic-fs';
import { DEFAULT_VIRTUAL_LAN, normalizeVirtualLanSettings } from './easytier';
import { detectDefaultPhysicalInterface } from './network';

export const DEFAULT_SETTINGS: GatewaySettings = {
  PublicPort: 8799,
  MixedPort: 12550,
  DnsPort: 12553,
  ControllerPort: 12540,
  TunName: 'tun',
  TunEnabled: false,
  TunExcludeAddress: [],
  DirectDomains: [],
  DomesticDomains: [],
  ForeignDomains: [
    'chatgpt.com',
    'openai.com',
    'google.com',
    'googleapis.com',
    'gstatic.com',
    'github.com',
    'githubusercontent.com',
    'anthropic.com',
    'claude.ai',
    'youtube.com',
    'x.com',
    'twitter.com',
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
  ],
  DomesticUpstream: {},
  SakuraViaDomestic: false,
  VirtualLan: { ...DEFAULT_VIRTUAL_LAN },
  PhysicalInterface: '',
  SubscriptionUrl: '',
  SakuraRegion: '美国',
  SakuraNodeSelectionMode: 'auto',
  SakuraAutoScope: 'regions',
  SakuraManualNode: '',
  SakuraSelectionRegions: ['美国', '新加坡', '日本'],
  SakuraCrossRegionFallback: true,
  SakuraFallbackRegions: ['新加坡'],
  SakuraPreferredFallbackNodes: [],
  SakuraLatencyIntervalMinutes: 60,
  SakuraHealthCheckMinutes: 5,
  SakuraMinimumThroughputKBps: 50,
  SakuraMinimumEffectiveKBps: 15,
  SakuraMinimumBodyKBps: 30,
  SakuraMaxFirstByteMs: 3000,
  SakuraHealthyScore: 0.43,
  SakuraSwitchScoreMargin: 0.08,
  SakuraSwitchRatio: 1.15,
  SakuraStickySeconds: 600,
  SakuraRecoveryBackoffSeconds: 60,
  SakuraRecoveryMaxSeconds: 1800,
  SakuraProbeTimeoutSeconds: 12,
  SakuraTunValidation: true,
  SakuraEndpointRefreshMinutes: 60,
  NodeEndpointDnsResolvers: ['223.5.5.5', '119.29.29.29', '114.114.114.114'],
  SakuraEndpointHistoryPerHost: 24,
  SakuraEndpointSuccessRetentionDays: 30,
  SakuraEndpointFailureRetentionDays: 7,
  SakuraEndpointProbeCandidatesPerNode: 8,
  SakuraRejectionSeconds: 300,
  SakuraEndpointReloadRecoveryFailures: 2,
  SakuraCandidateProbeLimit: 20,
  SakuraScanBudgetSeconds: 180,
  SakuraRestoreVerifySeconds: 15,
};

function getSavedRootFile(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'kiri', 'root.txt');
}

function getLegacySavedRootFile(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'local-gateway-gui', 'root.txt');
}

export function isValidDataRoot(dir: string): boolean {
  try {
    return fs.existsSync(path.join(dir, 'config', 'settings.json'));
  } catch {
    return false;
  }
}

export function saveRememberedRoot(root: string): void {
  try {
    writeTextAtomic(getSavedRootFile(), path.resolve(root));
  } catch {
    // Non-fatal convenience persistence
  }
}

export function resolveDataRoot(explicitRoot?: string | null): string {
  if (explicitRoot && explicitRoot.trim()) {
    const resolved = path.resolve(explicitRoot.trim());
    ensureRootInitialized(resolved);
    return resolved;
  }

  // Portable exe location check (e.g. PORTABLE_EXECUTABLE_DIR from electron-builder)
  const candidates: string[] = [];
  const walkUp = (startDir: string) => {
    let cursor = path.resolve(startDir);
    for (let i = 0; i < 6; i += 1) {
      candidates.push(cursor);
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  };
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    walkUp(process.env.PORTABLE_EXECUTABLE_DIR);
  }
  walkUp(process.cwd());
  walkUp(path.dirname(process.execPath));
  walkUp(__dirname);

  for (const candidate of candidates) {
    if (isValidDataRoot(candidate)) {
      return path.resolve(candidate);
    }
  }

  for (const savedFile of [getSavedRootFile(), getLegacySavedRootFile()]) {
    const saved = readTextSafe(savedFile, '').trim();
    if (saved && isValidDataRoot(saved)) {
      return path.resolve(saved);
    }
  }

  // Fallback for truly standalone portable execution on a clean PC:
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const standaloneDir = process.env.PORTABLE_EXECUTABLE_DIR
    ? path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'kiri-data')
    : path.join(localAppData, 'kiri', 'workspace');
  ensureRootInitialized(standaloneDir);
  return standaloneDir;
}

export function ensureRootInitialized(root: string): void {
  for (const sub of ['config', 'state', 'logs', 'work']) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  const settingsPath = path.join(root, 'config', 'settings.json');
  if (!fs.existsSync(settingsPath)) {
    writeJsonAtomic(settingsPath, DEFAULT_SETTINGS);
  }
}

export function resolveSingBoxBinary(root: string): string {
  const candidates: string[] = [
    path.join(root, 'bin', 'sing-box.exe'),
  ];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'bin', 'sing-box.exe'));
  }
  candidates.push(path.join(path.dirname(process.execPath), 'resources', 'bin', 'sing-box.exe'));
  candidates.push(path.resolve(__dirname, '..', '..', 'bin', 'sing-box.exe'));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(root, 'bin', 'sing-box.exe');
}

export function loadSettings(root: string, autoDetectInterface = true): GatewaySettings {
  const basePath = path.join(root, 'config', 'settings.json');
  const localPath = path.join(root, 'config', 'settings.local.json');
  const base = readJsonSafe<Partial<GatewaySettings>>(basePath, {});
  const local = readJsonSafe<Partial<GatewaySettings>>(localPath, {});

  const merged: GatewaySettings = {
    ...DEFAULT_SETTINGS,
    ...base,
    ...local,
  };

  if (!Array.isArray(merged.DirectDomains)) merged.DirectDomains = [];
  if (!Array.isArray(merged.TunExcludeAddress)) {
    merged.TunExcludeAddress = [];
  } else {
    merged.TunExcludeAddress = merged.TunExcludeAddress
      .filter((item) => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim());
  }
  if (!Array.isArray(merged.ForeignDomains)) merged.ForeignDomains = [...DEFAULT_SETTINGS.ForeignDomains];
  if (!merged.DomesticUpstream || typeof merged.DomesticUpstream !== 'object' || Array.isArray(merged.DomesticUpstream)) {
    merged.DomesticUpstream = {};
  }
  merged.VirtualLan = normalizeVirtualLanSettings({
    ...(base.VirtualLan || {}),
    ...(local.VirtualLan || {}),
  });

  if (!merged.PhysicalInterface && autoDetectInterface) {
    merged.PhysicalInterface = detectDefaultPhysicalInterface(merged.TunName) || '';
  }

  return merged;
}

export function readLocalSettingsObject(root: string): Record<string, unknown> {
  const localPath = path.join(root, 'config', 'settings.local.json');
  if (!fs.existsSync(localPath)) {
    return {};
  }
  const raw = fs.readFileSync(localPath, 'utf-8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('config/settings.local.json must contain a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

export function updateLocalSettings(root: string, patch: Record<string, unknown>): void {
  const localPath = path.join(root, 'config', 'settings.local.json');
  const existing = readLocalSettingsObject(root);
  const updated = { ...existing, ...patch };
  writeJsonAtomic(localPath, updated);
  protectSecretFile(localPath);
}
