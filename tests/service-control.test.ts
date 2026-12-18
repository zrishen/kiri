import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { writeJsonAtomic } from '../src/core/atomic-fs';
import {
  buildAutostartTaskScript,
  buildBackgroundTaskScript,
  collectDashboardSnapshot,
  getGuiLaunchSpec,
  getSupervisorLaunchSpec,
  isPidAlive,
  isDomesticProbeStatusOk,
  saveKiriRules,
  writeDiagnosticSnapshot,
} from '../src/core/service-control';

describe('service-control', () => {
  it('selects ELECTRON_RUN_AS_NODE for unpacked builds and --supervisor for portable exe', () => {
    const unpacked = getSupervisorLaunchSpec(
      'D:\\code\\kiri',
      {},
      'D:\\Apps\\Kiri\\Kiri.exe',
      'D:\\Apps\\Kiri\\resources\\app.asar\\dist\\core\\supervisor.js',
    );
    expect(unpacked.mode).toBe('node');
    expect(unpacked.executable).toBe('D:\\Apps\\Kiri\\Kiri.exe');
    expect(unpacked.args).toEqual([
      'D:\\Apps\\Kiri\\resources\\app.asar\\dist\\core\\supervisor.js',
      '--root',
      'D:\\code\\kiri',
    ]);
    expect(unpacked.env.ELECTRON_RUN_AS_NODE).toBe('1');

    const portable = getSupervisorLaunchSpec(
      'D:\\code\\kiri',
      { PORTABLE_EXECUTABLE_FILE: 'D:\\Portable\\Kiri.exe' },
      'C:\\Temp\\random\\Kiri.exe',
      'C:\\Temp\\random\\resources\\app.asar\\dist\\core\\supervisor.js',
    );
    expect(portable.mode).toBe('portable');
    expect(portable.executable).toBe('D:\\Portable\\Kiri.exe');
    expect(portable.args).toEqual(['--supervisor', '--root', 'D:\\code\\kiri']);
  });

  it('builds a console launch spec for autostart without supervisor or node mode', () => {
    const portable = getGuiLaunchSpec(
      'D:\\code\\kiri',
      { PORTABLE_EXECUTABLE_FILE: 'D:\\Portable\\Kiri.exe' },
      'C:\\Temp\\random\\Kiri.exe',
      'C:\\Temp\\random\\resources\\app.asar',
    );
    expect(portable.executable).toBe('D:\\Portable\\Kiri.exe');
    expect(portable.args).toEqual(['--root', 'D:\\code\\kiri', '--hidden']);

    const unpacked = getGuiLaunchSpec(
      'D:\\code\\kiri',
      {},
      'D:\\Apps\\Kiri\\Kiri.exe',
      'D:\\Apps\\Kiri\\resources\\app.asar',
    );
    expect(unpacked.executable).toBe('D:\\Apps\\Kiri\\Kiri.exe');
    expect(unpacked.args).toEqual(['--root', 'D:\\code\\kiri', '--hidden']);

    const dev = getGuiLaunchSpec('D:\\code\\kiri', {}, 'D:\\electron\\electron.exe', 'D:\\code\\kiri');
    expect(dev.executable).toBe('D:\\electron\\electron.exe');
    expect(dev.args).toEqual(['D:\\code\\kiri', '--root', 'D:\\code\\kiri', '--hidden']);

    const manual = getGuiLaunchSpec(
      'D:\\code\\kiri',
      {},
      'D:\\Apps\\Kiri\\Kiri.exe',
      'D:\\Apps\\Kiri\\resources\\app.asar',
      false,
    );
    expect(manual.args).toEqual(['--root', 'D:\\code\\kiri']);
  });

  it('registers autostart against the console window instead of the headless supervisor', () => {
    const script = buildAutostartTaskScript('D:\\code\\kiri', {
      executable: 'D:\\Portable\\Kiri.exe',
      args: ['--root', 'D:\\code\\kiri', '--hidden'],
    });
    expect(script).toContain("Register-ScheduledTask -TaskName 'KiriService'");
    expect(script).toContain(
      "-Execute 'D:\\Portable\\Kiri.exe' -Argument '\"--root\" \"D:\\code\\kiri\" \"--hidden\"' -WorkingDirectory 'D:\\code\\kiri'",
    );
    expect(script).not.toContain('--supervisor');
    expect(script).not.toContain('ELECTRON_RUN_AS_NODE');
  });

  it('registers a boot-time SYSTEM background supervisor task without UAC', () => {
    const spec = getSupervisorLaunchSpec(
      'D:\\code\\kiri',
      {},
      'D:\\Apps\\Kiri\\Kiri.exe',
      'D:\\Apps\\Kiri\\resources\\app.asar\\dist\\core\\supervisor.js',
    );
    const script = buildBackgroundTaskScript('D:\\code\\kiri', spec);
    expect(script).toContain("Register-ScheduledTask -TaskName 'KiriBackground'");
    expect(script).toContain('New-ScheduledTaskTrigger -AtStartup');
    expect(script).toContain(
      "-UserId 'NT AUTHORITY\\SYSTEM' -LogonType ServiceAccount -RunLevel Highest",
    );
    const encoded = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(script)?.[1];
    expect(encoded).toBeTruthy();
    const inner = Buffer.from(encoded!, 'base64').toString('utf16le');
    expect(inner).toContain("$env:ELECTRON_RUN_AS_NODE = '1'");
    expect(inner).toContain("Start-Process -FilePath 'D:\\Apps\\Kiri\\Kiri.exe'");
    expect(inner).toContain(
      "-ArgumentList '\"D:\\Apps\\Kiri\\resources\\app.asar\\dist\\core\\supervisor.js\" \"--root\" \"D:\\code\\kiri\"'",
    );
    expect(inner).toContain('-WorkingDirectory \'D:\\code\\kiri\' -WindowStyle Hidden -PassThru -Wait');
    expect(inner).not.toContain('--supervisor');

    const portableSpec = getSupervisorLaunchSpec(
      'D:\\code\\kiri',
      { PORTABLE_EXECUTABLE_FILE: 'D:\\Portable\\Kiri.exe' },
      'C:\\Temp\\random\\Kiri.exe',
      'C:\\Temp\\random\\resources\\app.asar\\dist\\core\\supervisor.js',
    );
    const portableScript = buildBackgroundTaskScript('D:\\code\\kiri', portableSpec);
    const portableEncoded = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(portableScript)?.[1];
    const portableInner = Buffer.from(portableEncoded!, 'base64').toString('utf16le');
    expect(portableInner).toContain("Start-Process -FilePath 'D:\\Portable\\Kiri.exe'");
    expect(portableInner).toContain("-ArgumentList '\"--supervisor\" \"--root\" \"D:\\code\\kiri\"'");
    expect(portableInner).not.toContain('ELECTRON_RUN_AS_NODE');
  });

  it('treats only 2xx/3xx responses as a successful domestic proxy probe', () => {
    expect(isDomesticProbeStatusOk(204)).toBe(true);
    expect(isDomesticProbeStatusOk(200)).toBe(true);
    expect(isDomesticProbeStatusOk(302)).toBe(true);
    expect(isDomesticProbeStatusOk(403)).toBe(false);
    expect(isDomesticProbeStatusOk(407)).toBe(false);
    expect(isDomesticProbeStatusOk(500)).toBe(false);
  });

  it('validates and saves routing rules into settings.local.json', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-rules-test-'));
    try {
      const okRes = saveKiriRules(tempRoot, ['Example.COM', 'qq.com'], ['google.com']);
      expect(okRes.ok).toBe(true);

      const saved = JSON.parse(fs.readFileSync(path.join(tempRoot, 'config', 'settings.local.json'), 'utf-8'));
      expect(saved.DirectDomains).toEqual(['example.com', 'qq.com']);
      expect(saved.ForeignDomains).toEqual(['google.com']);

      const badDomain = saveKiriRules(tempRoot, ['https://bad.test'], ['google.com']);
      expect(badDomain.ok).toBe(false);

      const badDomestic = saveKiriRules(tempRoot, [], ['google.com'], { type: 'selector', outbounds: [] });
      expect(badDomestic.ok).toBe(false);

      const viaWithoutDomestic = saveKiriRules(
        tempRoot,
        [],
        ['google.com'],
        undefined,
        undefined,
        undefined,
        true,
      );
      expect(viaWithoutDomestic.ok).toBe(false);
      expect(viaWithoutDomestic.message).toContain('国内代理');

      const domestic = {
        type: 'vless',
        server: '203.0.113.10',
        server_port: 443,
        uuid: '00000000-0000-0000-0000-000000000000',
      };
      const viaEnabled = saveKiriRules(tempRoot, [], ['google.com'], domestic, [], 'direct', true);
      expect(viaEnabled.ok).toBe(true);
      let savedWithVia = JSON.parse(
        fs.readFileSync(path.join(tempRoot, 'config', 'settings.local.json'), 'utf-8'),
      );
      expect(savedWithVia.SakuraViaDomestic).toBe(true);

      const viaDisabled = saveKiriRules(tempRoot, [], ['google.com'], undefined, [], 'direct', false);
      expect(viaDisabled.ok).toBe(true);
      savedWithVia = JSON.parse(
        fs.readFileSync(path.join(tempRoot, 'config', 'settings.local.json'), 'utf-8'),
      );
      expect(savedWithVia.SakuraViaDomestic).toBe(false);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('hides runtime entry overrides from the node catalog while keeping subscription nodes', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-catalog-test-'));
    try {
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), {
        PublicPort: 58813,
        MixedPort: 52563,
        DnsPort: 52564,
        ControllerPort: 52543,
        TunEnabled: false,
        PhysicalInterface: '',
      });
      writeJsonAtomic(path.join(tempRoot, 'state', 'sakura-outbounds.json'), {
        version: 2,
        updated_at: new Date().toISOString(),
        count: 1,
        entries: 1,
        outbounds: [
          {
            type: 'trojan',
            tag: 'sakura-000',
            server: '198.51.100.5',
            server_port: 443,
            password: 'test',
            tls: { enabled: true, server_name: 'node.test', insecure: false },
          },
          { type: 'selector', tag: 'sakura', outbounds: ['sakura-000'], default: 'sakura-000', interrupt_exist_connections: false },
        ],
        names: { 'sakura-000': 'Test Node' },
        regions: [{ name: '美国', code: 'us', group: 'sakura-region-us', count: 1, nodes: ['sakura-000'] }],
        region_groups: {
          美国: { name: '美国', code: 'us', group: 'sakura-region-us', count: 1, nodes: ['sakura-000'] },
        },
        active_region: '美国',
      });
      writeJsonAtomic(path.join(tempRoot, 'state', 'runtime-outbounds.json'), {
        updated_at: new Date().toISOString(),
        region: '运行时',
        group: 'runtime',
        names: { 'runtime-000': 'Test Node' },
        nodes: [
          {
            type: 'trojan',
            tag: 'runtime-000',
            server: 'rt.example.net',
            server_port: 8443,
            password: 'test',
            tls: { enabled: true, server_name: 'node.test' },
          },
        ],
      });

      const snap = await collectDashboardSnapshot(tempRoot, false);
      expect(snap.catalog.nodes.map((node) => node.tag)).toEqual(['sakura-000']);
      expect(snap.catalog.regions.some((region) => region.name === '运行时')).toBe(false);
      expect(snap.rules.sakuraViaDomestic).toBe(false);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('exposes health-check throughput and latency together on the active node', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-node-health-test-'));
    try {
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), {
        PublicPort: 58799,
        MixedPort: 52550,
        DnsPort: 52553,
        ControllerPort: 52540,
        TunEnabled: false,
        PhysicalInterface: '',
      });
      writeJsonAtomic(path.join(tempRoot, 'state', 'sakura-selection.json'), {
        tag: 'sakura-000',
        name: 'Test Node',
      });
      writeJsonAtomic(path.join(tempRoot, 'state', 'sakura-health.json'), {
        last_health: {
          tag: 'sakura-000',
          health: 'healthy',
          effective_throughput_kbps: 388,
          latency_ms: 42,
        },
      });

      const snap = await collectDashboardSnapshot(tempRoot, false);
      expect(snap.node.tag).toBe('sakura-000');
      expect(snap.node.throughputKbps).toBe(388);
      expect(snap.node.delayMs).toBe(42);

      writeJsonAtomic(path.join(tempRoot, 'state', 'sakura-health.json'), {
        last_health: {
          tag: 'sakura-000',
          health: 'healthy',
          effective_throughput_kbps: 388,
        },
      });
      const stale = await collectDashboardSnapshot(tempRoot, false);
      expect(stale.node.delayMs).toBeNull();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('writes diagnostic snapshot in an isolated shadow directory without mutating production', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-snap-test-'));
    try {
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), {
        PublicPort: 58799,
        MixedPort: 52550,
        DnsPort: 52553,
        ControllerPort: 52540,
        TunName: 'kiri-shadow-tun',
      });
      const outPath = path.join(tempRoot, 'snapshot.json');
      await writeDiagnosticSnapshot(tempRoot, outPath);
      const snap = JSON.parse(fs.readFileSync(outPath, 'utf-8'));
      expect(snap.root).toBe(tempRoot);
      expect(snap.ports.publicOpen).toBe(false);
      expect(snap.http.reachable).toBe(false);
      expect(snap.network.tunUp).toBe(false);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('reports launch-starting state in the dashboard snapshot', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiri-starting-test-'));
    try {
      writeJsonAtomic(path.join(tempRoot, 'config', 'settings.json'), {
        PublicPort: 58799,
        MixedPort: 52550,
        DnsPort: 52553,
        ControllerPort: 52540,
        TunName: 'kiri-shadow-tun',
      });
      const idle = await collectDashboardSnapshot(tempRoot, false);
      expect(idle.service.starting).toBe(false);
      const starting = await collectDashboardSnapshot(tempRoot, false, { launchStarting: true });
      expect(starting.service.starting).toBe(true);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('treats EPERM from process.kill(pid, 0) as alive for elevated child processes on Windows', () => {
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid: number) => {
      if (pid === 42424) {
        const err = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
        throw err;
      }
      const err = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      throw err;
    });
    try {
      expect(isPidAlive(42424)).toBe(true);
      expect(isPidAlive(99999)).toBe(false);
      expect(isPidAlive(0)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});
