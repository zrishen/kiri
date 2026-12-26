import type { MenuItemConstructorOptions } from 'electron';
import type { DashboardSnapshot, ProxyMode } from '../shared/types';

export interface TrayMenuState {
  proxyMode: ProxyMode;
  systemProxyOn: boolean;
  lanEnabled: boolean;
  lanRunning: boolean;
  domesticConfigured: boolean;
  foreignAvailable: boolean;
  busy: boolean;
}

export interface TrayMenuActions {
  onOpenWindow(): void;
  onToggleSystemProxy(nextEnabled: boolean): void;
  onToggleVirtualLan(nextEnabled: boolean): void;
  onSelectProxyMode(mode: ProxyMode): void;
  onQuit(): void;
}

export const DEFAULT_TRAY_MENU_STATE: TrayMenuState = {
  proxyMode: 'Rule',
  systemProxyOn: false,
  lanEnabled: false,
  lanRunning: false,
  domesticConfigured: false,
  foreignAvailable: false,
  busy: false,
};

export function normalizeTrayProxyMode(raw?: string | null): ProxyMode {
  switch (String(raw || '').trim().toLowerCase()) {
    case 'direct':
      return 'Direct';
    case 'domestic':
      return 'Domestic';
    case 'foreign':
    case 'global':
      return 'Foreign';
    default:
      return 'Rule';
  }
}

export function trayStateFromSnapshot(
  snap: DashboardSnapshot,
  busy = false,
): TrayMenuState {
  return {
    proxyMode: normalizeTrayProxyMode(snap.mode.proxy),
    systemProxyOn: Boolean(snap.systemProxy.ownedByKiri),
    lanEnabled: Boolean(snap.virtualLan.enabled),
    lanRunning: Boolean(snap.virtualLan.running),
    domesticConfigured: Boolean(snap.mode.domesticConfigured),
    foreignAvailable: (snap.subscription.count ?? 0) > 0,
    busy,
  };
}

export function trayMenuStateEquals(a: TrayMenuState, b: TrayMenuState): boolean {
  return (
    a.proxyMode === b.proxyMode &&
    a.systemProxyOn === b.systemProxyOn &&
    a.lanEnabled === b.lanEnabled &&
    a.lanRunning === b.lanRunning &&
    a.domesticConfigured === b.domesticConfigured &&
    a.foreignAvailable === b.foreignAvailable &&
    a.busy === b.busy
  );
}

export function buildTrayMenuTemplate(
  state: TrayMenuState,
  actions: TrayMenuActions,
): MenuItemConstructorOptions[] {
  const modes: Array<{ mode: ProxyMode; label: string; enabled: boolean }> = [
    { mode: 'Rule', label: '规则', enabled: true },
    { mode: 'Direct', label: '直连', enabled: true },
    { mode: 'Domestic', label: '国内代理', enabled: state.domesticConfigured },
    { mode: 'Foreign', label: '海外代理', enabled: state.foreignAvailable },
  ];

  return [
    { label: '打开主界面', click: () => actions.onOpenWindow() },
    { type: 'separator' },
    {
      label: '系统代理',
      type: 'checkbox',
      checked: state.systemProxyOn,
      enabled: !state.busy,
      click: () => actions.onToggleSystemProxy(!state.systemProxyOn),
    },
    {
      label: '虚拟局域网',
      type: 'checkbox',
      checked: state.lanEnabled,
      enabled: !state.busy,
      click: () => actions.onToggleVirtualLan(!state.lanEnabled),
    },
    {
      label: '代理模式',
      enabled: !state.busy,
      submenu: modes.map((item) => ({
        label: item.label,
        type: 'radio',
        checked: state.proxyMode === item.mode,
        enabled: !state.busy && item.enabled,
        click: () => actions.onSelectProxyMode(item.mode),
      })),
    },
    { type: 'separator' },
    { label: '退出 Kiri', click: () => actions.onQuit() },
  ];
}
