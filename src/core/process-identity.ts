import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

export function isPidAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // On Windows, signaling an elevated process from a non-elevated GUI throws EPERM,
    // which confirms the process is alive (ESRCH means it no longer exists).
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function readProcessCommandLine(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const script = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { [Console]::Out.Write([string]$p.CommandLine) }`;
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        {
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
          timeout: 5000,
        },
      ).trim();
      return out || null;
    }
    if (process.platform === 'linux') {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8');
      const out = raw.split('\0').filter(Boolean).join(' ').trim();
      return out || null;
    }
    const out = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function isKiriSupervisorCommandLine(commandLine: string | null | undefined): boolean {
  const cmd = String(commandLine || '');
  if (!cmd) return false;
  if (/(?:^|[\s"'\\/])supervisor\.js(?=$|[\s"'])/i.test(cmd)) return true;
  if (/(?:^|[\s"'])--supervisor(?=$|[\s"'])/i.test(cmd)) return true;
  return false;
}
