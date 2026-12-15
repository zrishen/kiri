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

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isBundledResourcesDir(
  dir: string,
  resourcesPath: string = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || '',
): boolean {
  try {
    const resolved = path.resolve(dir);
    if (resourcesPath && normalizePathForCompare(resolved) === normalizePathForCompare(resourcesPath)) {
      return true;
    }
    if (path.basename(resolved).toLowerCase() === 'resources') {
      if (
        fs.existsSync(path.join(resolved, 'app.asar')) ||
        fs.existsSync(path.join(resolved, 'app')) ||
        fs.existsSync(path.join(resolved, 'app-update.yml'))
      ) {
        return true;
      }
    }
  } catch {
    // Ignore filesystem errors
  }
  return false;
}

export function isInstalledNsisApp(
  env: NodeJS.ProcessEnv = process.env,
  resourcesPath: string = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || '',
  execPath: string = process.execPath,
): boolean {
  if (String(env.PORTABLE_EXECUTABLE_FILE || '').trim()) return false;
  if (String(env.PORTABLE_EXECUTABLE_DIR || '').trim()) return false;
  if (path.basename(execPath).toLowerCase() === 'electron.exe') return false;
  if (!resourcesPath) return false;
  try {
    return fs.existsSync(path.join(resourcesPath, 'app-update.yml'));
  } catch {
    return false;
  }
}

export function isValidDataRoot(dir: string): boolean {
  try {
    if (isBundledResourcesDir(dir)) return false;
    return fs.existsSync(path.join(dir, 'config', 'settings.json'));
  } catch {
    return false;
  }
}

export function saveRememberedRoot(root: string): void {
  try {
    if (isBundledResourcesDir(root)) return;
    writeTextAtomic(getSavedRootFile(), path.resolve(root));
  } catch {
    // Non-fatal convenience persistence
  }
}

function migrateLegacyResourcesConfigIfNeeded(workspaceDir: string, resourcesPath: string): void {
  try {
    if (!resourcesPath) return;
    const legacyLocal = path.join(resourcesPath, 'config', 'settings.local.json');
    const targetLocal = path.join(workspaceDir, 'config', 'settings.local.json');
    if (fs.existsSync(legacyLocal) && !fs.existsSync(targetLocal)) {
      fs.mkdirSync(path.dirname(targetLocal), { recursive: true });
      fs.copyFileSync(legacyLocal, targetLocal);
      protectSecretFile(targetLocal);
    }
  } catch {
    // Best-effort migration only
  }
}

export interface ResolveDataRootOptions {
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  execPath?: string;
  cwd?: string;
}

export function resolveDataRoot(explicitRoot?: string | null, options: ResolveDataRootOptions = {}): string {
  const env = options.env ?? process.env;
  const resourcesPath =
    options.resourcesPath ?? ((process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || '');
  const execPath = options.execPath ?? process.execPath;
  const cwd = options.cwd ?? process.cwd();
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');

  if (explicitRoot && explicitRoot.trim()) {
    const resolved = path.resolve(explicitRoot.trim());
    // Ignore stale --root pointing at Electron's bundled resources/ dir (e.g. legacy v1.0.0 KiriService autostart task)
    if (!isBundledResourcesDir(resolved, resourcesPath)) {
      ensureRootInitialized(resolved);
      return resolved;
    }
  }

  // Installed NSIS desktop app: always store user config/state/logs in dedicated user AppData workspace,
  // completely decoupled from both the install directory (which updates overwrite) and any dev checkout.
  if (isInstalledNsisApp(env, resourcesPath, execPath)) {
    const installedWorkspace = path.join(localAppData, 'kiri', 'workspace');
    ensureRootInitialized(installedWorkspace);
    migrateLegacyResourcesConfigIfNeeded(installedWorkspace, resourcesPath);
    return installedWorkspace;
  }

  // Portable exe / dev checkout location check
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
  if (env.PORTABLE_EXECUTABLE_DIR) {
    walkUp(env.PORTABLE_EXECUTABLE_DIR);
  }
  walkUp(cwd);
  walkUp(path.dirname(execPath));
  walkUp(__dirname);

  for (const candidate of candidates) {
    if (!isBundledResourcesDir(candidate, resourcesPath) && isValidDataRoot(candidate)) {
      return path.resolve(candidate);
    }
  }

  for (const savedFile of [getSavedRootFile(), getLegacySavedRootFile()]) {
    const saved = readTextSafe(savedFile, '').trim();
    if (saved && !isBundledResourcesDir(saved, resourcesPath) && isValidDataRoot(saved)) {
      return path.resolve(saved);
    }
  }

  // Fallback for truly standalone portable execution on a clean PC:
  const standaloneDir = env.PORTABLE_EXECUTABLE_DIR
    ? path.join(env.PORTABLE_EXECUTABLE_DIR, 'kiri-data')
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
