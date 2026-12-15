import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isBundledResourcesDir,
  isInstalledNsisApp,
  resolveDataRoot,
} from '../src/core/settings';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Ignore transient Windows lock
    }
  }
});

describe('resolveDataRoot isolation for NSIS installed app', () => {
  it('never treats Electron resources directory as a valid data root', () => {
    const installDir = makeTempDir('kiri-nsis-install-');
    const resourcesDir = path.join(installDir, 'resources');
    fs.mkdirSync(path.join(resourcesDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(resourcesDir, 'config', 'settings.json'), '{}');
    fs.writeFileSync(path.join(resourcesDir, 'app.asar'), 'stub');
    fs.writeFileSync(path.join(resourcesDir, 'app-update.yml'), 'provider: github\n');

    expect(isBundledResourcesDir(resourcesDir, resourcesDir)).toBe(true);
    expect(isBundledResourcesDir(resourcesDir, '')).toBe(true);
    expect(isBundledResourcesDir(installDir, resourcesDir)).toBe(false);
  });

  it('routes NSIS installed builds to LocalAppData\\kiri\\workspace and migrates v1.0.0 resources config', () => {
    const fakeLocalAppData = makeTempDir('kiri-localappdata-');
    const installDir = makeTempDir('kiri-nsis-app-');
    const resourcesDir = path.join(installDir, 'resources');
    fs.mkdirSync(path.join(resourcesDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(resourcesDir, 'config', 'settings.json'), '{}');
    fs.writeFileSync(
      path.join(resourcesDir, 'config', 'settings.local.json'),
      JSON.stringify({ DefaultRoute: 'foreign' }),
    );
    fs.writeFileSync(path.join(resourcesDir, 'app.asar'), 'stub');
    fs.writeFileSync(path.join(resourcesDir, 'app-update.yml'), 'provider: github\n');

    const exePath = path.join(installDir, 'Kiri.exe');
    expect(isInstalledNsisApp({ LOCALAPPDATA: fakeLocalAppData }, resourcesDir, exePath)).toBe(true);

    const resolved = resolveDataRoot(null, {
      env: { LOCALAPPDATA: fakeLocalAppData },
      resourcesPath: resourcesDir,
      execPath: exePath,
      cwd: installDir,
    });

    const expectedWorkspace = path.join(fakeLocalAppData, 'kiri', 'workspace');
    expect(resolved).toBe(expectedWorkspace);
    expect(fs.existsSync(path.join(expectedWorkspace, 'config', 'settings.json'))).toBe(true);
    expect(
      JSON.parse(fs.readFileSync(path.join(expectedWorkspace, 'config', 'settings.local.json'), 'utf-8')),
    ).toEqual({ DefaultRoute: 'foreign' });

    // Even if a legacy v1.0.0 autostart task passes --root <install>/resources, ignore it and use workspace
    const resolvedFromLegacyFlag = resolveDataRoot(resourcesDir, {
      env: { LOCALAPPDATA: fakeLocalAppData },
      resourcesPath: resourcesDir,
      execPath: exePath,
      cwd: installDir,
    });
    expect(resolvedFromLegacyFlag).toBe(expectedWorkspace);
  });

  it('keeps portable and dev builds out of NSIS-only mode', () => {
    const installDir = makeTempDir('kiri-portable-');
    const resourcesDir = path.join(installDir, 'resources');
    fs.mkdirSync(resourcesDir, { recursive: true });
    fs.writeFileSync(path.join(resourcesDir, 'app-update.yml'), 'provider: github\n');

    expect(
      isInstalledNsisApp(
        { PORTABLE_EXECUTABLE_FILE: 'D:\\Tools\\Kiri.exe' },
        resourcesDir,
        path.join(installDir, 'Kiri.exe'),
      ),
    ).toBe(false);

    expect(
      isInstalledNsisApp({}, resourcesDir, 'D:\\code\\kiri\\node_modules\\electron\\dist\\electron.exe'),
    ).toBe(false);
  });
});
