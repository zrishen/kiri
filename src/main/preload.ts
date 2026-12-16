import { contextBridge, ipcRenderer } from 'electron';
import { KiriApi } from '../shared/types';

const api: KiriApi = {
  getDashboard: (forceFull = false) => ipcRenderer.invoke('kiri:get-dashboard', forceFull),
  startService: () => ipcRenderer.invoke('kiri:start-service'),
  stopService: () => ipcRenderer.invoke('kiri:stop-service'),
  restartService: () => ipcRenderer.invoke('kiri:restart-service'),
  restartGateway: () => ipcRenderer.invoke('kiri:restart-gateway'),
  setProxyMode: (mode) => ipcRenderer.invoke('kiri:set-proxy-mode', mode),
  setTunEnabled: (enabled) => ipcRenderer.invoke('kiri:set-tun-enabled', enabled),
  setSystemProxy: (enabled) => ipcRenderer.invoke('kiri:set-system-proxy', enabled),
  enableAutostart: () => ipcRenderer.invoke('kiri:enable-autostart'),
  disableAutostart: () => ipcRenderer.invoke('kiri:disable-autostart'),
  importSubscription: (url) => ipcRenderer.invoke('kiri:import-subscription', url),
  refreshSubscription: () => ipcRenderer.invoke('kiri:refresh-subscription'),
  selectNode: (tag) => ipcRenderer.invoke('kiri:select-node', tag),
  applyAutoSelection: (scope, scanNow) => ipcRenderer.invoke('kiri:apply-auto-selection', scope, scanNow),
  probeNodeDelay: (tag) => ipcRenderer.invoke('kiri:probe-node-delay', tag),
  probeNodeDelays: (tags) => ipcRenderer.invoke('kiri:probe-node-delays', tags),
  getNodeDelays: () => ipcRenderer.invoke('kiri:get-node-delays'),
  saveRules: (
    directDomains,
    foreignDomains,
    domesticUpstream,
    domesticDomains,
    defaultRoute,
    sakuraViaDomestic,
  ) =>
    ipcRenderer.invoke(
      'kiri:save-rules',
      directDomains,
      foreignDomains,
      domesticUpstream,
      domesticDomains,
      defaultRoute,
      sakuraViaDomestic,
    ),
  saveAndApplyRules: (
    directDomains,
    foreignDomains,
    domesticUpstream,
    domesticDomains,
    defaultRoute,
    sakuraViaDomestic,
  ) =>
    ipcRenderer.invoke(
      'kiri:save-and-apply-rules',
      directDomains,
      foreignDomains,
      domesticUpstream,
      domesticDomains,
      defaultRoute,
      sakuraViaDomestic,
    ),
  testDomesticUpstream: (outbound) => ipcRenderer.invoke('kiri:test-domestic-upstream', outbound),
  saveAndApplyVirtualLan: (lan) => ipcRenderer.invoke('kiri:save-and-apply-lan', lan),
  installHelperService: () => ipcRenderer.invoke('kiri:install-helper'),
  uninstallHelperService: () => ipcRenderer.invoke('kiri:uninstall-helper'),
  restartElevated: () => ipcRenderer.invoke('kiri:restart-elevated'),
  getAppInfo: () => ipcRenderer.invoke('kiri:get-app-info'),
  getUpdateState: () => ipcRenderer.invoke('kiri:get-update-state'),
  checkForUpdates: () => ipcRenderer.invoke('kiri:check-updates'),
  startUpdateAndInstall: () => ipcRenderer.invoke('kiri:start-update'),
  openReleasePage: () => ipcRenderer.invoke('kiri:open-release-page'),
  onUpdateState: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: Parameters<typeof listener>[0]) => listener(state);
    ipcRenderer.on('kiri:update-state', wrapped);
    return () => {
      ipcRenderer.removeListener('kiri:update-state', wrapped);
    };
  },
  hideWindow: () => ipcRenderer.send('kiri:hide-window'),
  onCloseAttempt: (listener) => {
    const wrapped = () => listener();
    ipcRenderer.on('kiri:close-attempt', wrapped);
    return () => {
      ipcRenderer.removeListener('kiri:close-attempt', wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('kiri', api);
