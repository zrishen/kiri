export type ProxyMode = 'Rule' | 'Direct' | 'Domestic' | 'Foreign';
export type DefaultRoute = 'direct' | 'domestic' | 'foreign' | 'geoip';
export type VirtualLanTransport = 'vless-relay' | 'direct' | 'hysteria2' | 'tuic';
export type VirtualLanDirectProtocol = 'udp' | 'tcp';

export interface VirtualLanSettings {
  enabled: boolean;
  networkName: string;
  networkSecret: string;
  hostname: string;
  ipv4: string;
  subnetCidr: string;
  devName: string;
  relayPort: number;
  remoteAddress: string;
  remotePort: number;
  rpcPort: number;
  transport: VirtualLanTransport;
  directAddress: string;
  directPort: number;
  directProtocol: VirtualLanDirectProtocol;
  proxyAddress: string;
  proxyPort: number;
  proxyPassword: string;
  proxyUuid: string;
  proxySni: string;
  proxyInsecure: boolean;
}

export interface VirtualLanPeer {
  ipv4: string;
  hostname: string;
  cost: string;
  latencyMs: number | null;
  tunnelProto: string;
}

export interface VirtualLanSnapshot {
  enabled: boolean;
  running: boolean;
  pid: number | null;
  binaryPresent: boolean;
  ipv4: string | null;
  hostname: string;
  peers: VirtualLanPeer[];
  error: string | null;
  config: VirtualLanSettings;
}

export interface GatewaySettings {
  PublicPort: number;
  MixedPort: number;
  DnsPort: number;
  ControllerPort: number;
  TunName: string;
  TunEnabled?: boolean;
  TunExcludeAddress?: string[];
  DirectDomains: string[];
  DomesticDomains?: string[];
  ForeignDomains: string[];
  DefaultRoute?: DefaultRoute;
  DomesticUpstream: Record<string, unknown>;
  SakuraViaDomestic?: boolean;
  VirtualLan?: Partial<VirtualLanSettings>;
  PhysicalInterface: string;
  PythonPath?: string;
  SubscriptionUrl: string;
  SakuraRegion: string;
  SakuraNodeSelectionMode: 'auto' | 'manual';
  SakuraAutoScope: 'regions' | 'all';
  SakuraManualNode: string;
  SakuraSelectionRegions: string[];
  SakuraCrossRegionFallback: boolean;
  SakuraFallbackRegions: string[];
  SakuraPreferredFallbackNodes: string[];
  SakuraLatencyIntervalMinutes: number;
  SakuraHealthCheckMinutes: number;
  SakuraMinimumThroughputKBps: number;
  SakuraMinimumEffectiveKBps: number;
  SakuraMinimumBodyKBps: number;
  SakuraMaxFirstByteMs: number;
  SakuraHealthyScore: number;
  SakuraSwitchScoreMargin: number;
  SakuraSwitchRatio: number;
  SakuraStickySeconds: number;
  SakuraRecoveryBackoffSeconds: number;
  SakuraRecoveryMaxSeconds: number;
  SakuraProbeTimeoutSeconds: number;
  SakuraTunValidation: boolean;
  SakuraEndpointRefreshMinutes: number;
  NodeEndpointDnsResolvers: string[];
  SakuraEndpointHistoryPerHost: number;
  SakuraEndpointSuccessRetentionDays: number;
  SakuraEndpointFailureRetentionDays: number;
  SakuraEndpointProbeCandidatesPerNode: number;
  SakuraRejectionSeconds: number;
  SakuraEndpointReloadRecoveryFailures: number;
  SakuraCandidateProbeLimit: number;
  SakuraScanBudgetSeconds: number;
  SakuraRestoreVerifySeconds: number;
}

export interface NodeCatalogEntry {
  tag: string;
  name: string;
  region: string;
  group: string;
}

export interface RegionSummary {
  name: string;
  code: string;
  group: string;
  count: number;
  nodes: string[];
}

export interface NodeDelayResult {
  tag: string;
  status: 'untested' | 'testing' | 'ok' | 'timeout' | 'error';
  delayMs: number | null;
  hint: string;
  timestamp?: string;
}

export interface NodeDelayCacheEntry {
  delayMs: number;
  timestamp: string;
  status: 'ok';
}

export type NodeDelayCache = Record<string, NodeDelayCacheEntry>;

export interface DashboardSnapshot {
  root: string;
  elevated: boolean;
  canControlService: boolean;
  helper: {
    installed: boolean;
    running: boolean;
    pid: number | null;
  };
  collectedAt: string;
  service: {
    phase: string;
    starting: boolean;
    supervisorPid: number | null;
    corePid: number | null;
    gatewayPid: number | null;
    lanPid: number | null;
    updatedAt: string | null;
  };
  ports: {
    publicPort: number;
    mixedPort: number;
    controllerPort: number;
    publicOpen: boolean;
    mixedOpen: boolean;
    controllerOpen: boolean;
  };
  network: {
    tunName: string;
    tunEnabled: boolean;
    tunUp: boolean;
    otherTun: string | null;
    physicalInterface: string;
  };
  systemProxy: {
    enabled: boolean;
    ownedByKiri: boolean;
    server: string | null;
  };
  http: {
    reachable: boolean;
    mode: string | null;
  };
  autostart: {
    installed: boolean;
    enabled: boolean;
    state: string | null;
  };
  mode: {
    proxy: string;
    foreign: string | null;
    region: string | null;
    nodeName: string | null;
    nodeTag: string | null;
    directDomains: number;
    domesticDomains: number;
    foreignDomains: number;
    defaultRoute: DefaultRoute;
    domesticConfigured: boolean;
  };
  node: {
    name: string | null;
    tag: string | null;
    region: string | null;
    health: string | null;
    delayMs: number | null;
    throughputKbps: number | null;
    reasons: string;
    selectionMode: 'auto' | 'manual';
    selectionScope: 'regions' | 'all';
    selectionNode: string;
  };
  subscription: {
    name: string;
    count: number;
    updatedAt: string | null;
    ok: boolean | null;
    error: string | null;
    activeRegion: string | null;
    usedBytes: number | null;
    totalBytes: number | null;
    urlConfigured: boolean;
  };
  catalog: {
    nodes: NodeCatalogEntry[];
    regions: RegionSummary[];
  };
  rules: {
    directDomains: string[];
    domesticDomains: string[];
    foreignDomains: string[];
    defaultRoute: DefaultRoute;
    domesticUpstream: Record<string, unknown>;
    sakuraViaDomestic: boolean;
  };
  virtualLan: VirtualLanSnapshot;
  lastRestart: {
    ok: boolean | null;
    phase: string | null;
    error: string | null;
    finishedAt: string | null;
  };
}

export interface ActionResponse {
  ok: boolean;
  message: string;
}

export interface AppInfo {
  version: string;
  license: string;
}

export type AppUpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error'
  | 'unsupported';

export interface AppUpdateState {
  phase: AppUpdatePhase;
  currentVersion: string;
  availableVersion: string | null;
  releaseUrl: string;
  releaseNotes: string | null;
  progressPercent: number | null;
  transferredBytes: number | null;
  totalBytes: number | null;
  bytesPerSecond: number | null;
  canAutoUpdate: boolean;
  unsupportedReason: string | null;
  message: string;
  checkedAt: string | null;
}

export interface KiriApi {
  getDashboard(forceFull?: boolean): Promise<DashboardSnapshot>;
  startService(): Promise<ActionResponse>;
  stopService(): Promise<ActionResponse>;
  restartService(): Promise<ActionResponse>;
  restartGateway(): Promise<ActionResponse>;
  setProxyMode(mode: ProxyMode): Promise<ActionResponse>;
  setTunEnabled(enabled: boolean): Promise<ActionResponse>;
  setSystemProxy(enabled: boolean): Promise<ActionResponse>;
  enableAutostart(): Promise<ActionResponse>;
  disableAutostart(): Promise<ActionResponse>;
  importSubscription(url: string): Promise<ActionResponse>;
  refreshSubscription(): Promise<ActionResponse>;
  selectNode(tag: string): Promise<ActionResponse>;
  applyAutoSelection(scope: 'regions' | 'all', scanNow: boolean): Promise<ActionResponse>;
  probeNodeDelay(tag: string): Promise<NodeDelayResult>;
  probeNodeDelays(tags: string[]): Promise<NodeDelayResult[]>;
  getNodeDelays(): Promise<NodeDelayCache>;
  saveRules(
    directDomains: string[],
    foreignDomains: string[],
    domesticUpstream?: Record<string, unknown>,
    domesticDomains?: string[],
    defaultRoute?: DefaultRoute,
    sakuraViaDomestic?: boolean,
  ): Promise<ActionResponse>;
  saveAndApplyRules(
    directDomains: string[],
    foreignDomains: string[],
    domesticUpstream?: Record<string, unknown>,
    domesticDomains?: string[],
    defaultRoute?: DefaultRoute,
    sakuraViaDomestic?: boolean,
  ): Promise<ActionResponse>;
  testDomesticUpstream(outbound: Record<string, unknown>): Promise<ActionResponse>;
  saveAndApplyVirtualLan(lan: VirtualLanSettings): Promise<ActionResponse>;
  installHelperService(): Promise<ActionResponse>;
  uninstallHelperService(): Promise<ActionResponse>;
  restartElevated(): Promise<ActionResponse>;
  getAppInfo(): Promise<AppInfo>;
  getUpdateState(): Promise<AppUpdateState>;
  checkForUpdates(): Promise<AppUpdateState>;
  startUpdateAndInstall(): Promise<ActionResponse>;
  openReleasePage(): Promise<ActionResponse>;
  onUpdateState(listener: (state: AppUpdateState) => void): () => void;
  hideWindow(): void;
  onCloseAttempt(listener: () => void): () => void;
}
