import { describe, expect, it, vi } from 'vitest';
import {
  buildTrayMenuTemplate,
  normalizeTrayProxyMode,
  trayMenuStateEquals,
  TrayMenuState,
} from '../src/main/tray-menu';

describe('system tray dynamic menu', () => {
  it('builds toggleable system proxy, virtual LAN, and proxy mode submenu items', () => {
    const actions = {
      onOpenWindow: vi.fn(),
      onToggleSystemProxy: vi.fn(),
      onToggleVirtualLan: vi.fn(),
      onSelectProxyMode: vi.fn(),
      onQuit: vi.fn(),
    };
    const state: TrayMenuState = {
      proxyMode: 'Foreign',
      systemProxyOn: true,
      lanEnabled: false,
      lanRunning: false,
      domesticConfigured: false,
      foreignAvailable: true,
      busy: false,
    };

    const items = buildTrayMenuTemplate(state, actions);
    expect(items.map((item) => item.label ?? item.type)).toEqual([
      '打开主界面',
      'separator',
      '系统代理',
      '虚拟局域网',
      '代理模式',
      'separator',
      '退出 Kiri',
    ]);

    const sysProxyItem = items[2];
    expect(sysProxyItem.type).toBe('checkbox');
    expect(sysProxyItem.checked).toBe(true);
    sysProxyItem.click?.(undefined as never, undefined, undefined as never);
    expect(actions.onToggleSystemProxy).toHaveBeenCalledWith(false);

    const vlanItem = items[3];
    expect(vlanItem.type).toBe('checkbox');
    expect(vlanItem.checked).toBe(false);
    vlanItem.click?.(undefined as never, undefined, undefined as never);
    expect(actions.onToggleVirtualLan).toHaveBeenCalledWith(true);

    const modeMenu = items[4].submenu as Array<{
      label?: string;
      type?: string;
      checked?: boolean;
      enabled?: boolean;
      click?: (...args: unknown[]) => void;
    }>;
    expect(modeMenu.map((m) => m.label)).toEqual(['规则', '直连', '国内代理', '海外代理']);
    expect(modeMenu[2].enabled).toBe(false);
    expect(modeMenu[3].checked).toBe(true);
    expect(modeMenu[3].enabled).toBe(true);
    modeMenu[1].click?.();
    expect(actions.onSelectProxyMode).toHaveBeenCalledWith('Direct');
  });

  it('disables toggle and mode items while a tray action is in flight', () => {
    const items = buildTrayMenuTemplate(
      {
        proxyMode: 'Rule',
        systemProxyOn: false,
        lanEnabled: true,
        lanRunning: true,
        domesticConfigured: true,
        foreignAvailable: true,
        busy: true,
      },
      {
        onOpenWindow: vi.fn(),
        onToggleSystemProxy: vi.fn(),
        onToggleVirtualLan: vi.fn(),
        onSelectProxyMode: vi.fn(),
        onQuit: vi.fn(),
      },
    );
    expect(items[2].enabled).toBe(false);
    expect(items[3].enabled).toBe(false);
    expect(items[4].enabled).toBe(false);
  });

  it('normalizes legacy and mixed-case proxy mode strings', () => {
    expect(normalizeTrayProxyMode('global')).toBe('Foreign');
    expect(normalizeTrayProxyMode('domestic')).toBe('Domestic');
    expect(normalizeTrayProxyMode('direct')).toBe('Direct');
    expect(normalizeTrayProxyMode('')).toBe('Rule');
  });

  it('compares tray menu states field by field to avoid redundant menu rebuilds', () => {
    const base: TrayMenuState = {
      proxyMode: 'Rule',
      systemProxyOn: true,
      lanEnabled: true,
      lanRunning: true,
      domesticConfigured: true,
      foreignAvailable: true,
      busy: false,
    };
    expect(trayMenuStateEquals(base, { ...base })).toBe(true);
    expect(trayMenuStateEquals(base, { ...base, proxyMode: 'Direct' })).toBe(false);
    expect(trayMenuStateEquals(base, { ...base, systemProxyOn: false })).toBe(false);
    expect(trayMenuStateEquals(base, { ...base, lanEnabled: false })).toBe(false);
    expect(trayMenuStateEquals(base, { ...base, busy: true })).toBe(false);
  });
});
