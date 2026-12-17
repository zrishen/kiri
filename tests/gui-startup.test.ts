import { describe, expect, it } from 'vitest';
import { shouldShowMainWindowOnStartup } from '../src/core/gui-startup';

describe('gui startup visibility', () => {
  it('shows the main window by default for manual launches and post-update restarts', () => {
    expect(shouldShowMainWindowOnStartup(['Kiri.exe', '--root', 'C:\\data'])).toBe(true);
    expect(shouldShowMainWindowOnStartup(['Kiri.exe', '--updated'])).toBe(true);
  });

  it('stays hidden in the tray when launched with --hidden', () => {
    expect(shouldShowMainWindowOnStartup(['Kiri.exe', '--root', 'C:\\data', '--hidden'])).toBe(false);
  });

  it('lets --show override --hidden for elevated relaunches', () => {
    expect(shouldShowMainWindowOnStartup(['Kiri.exe', '--hidden', '--show'])).toBe(true);
  });
});
