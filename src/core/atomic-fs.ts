import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { sanitizeLogLine } from '../shared/sanitize';

export function formatLocalIsoTimestamp(date = new Date()): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const hh = String(Math.floor(absMin / 60)).padStart(2, '0');
  const mm = String(absMin % 60).padStart(2, '0');
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${hh}${mm}`
  );
}

export function stableStringify(value: unknown): string {
  const sortRecursive = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      return input.map(sortRecursive);
    }
    if (input !== null && typeof input === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        const v = (input as Record<string, unknown>)[key];
        if (v !== undefined) {
          sorted[key] = sortRecursive(v);
        }
      }
      return sorted;
    }
    return input;
  };
  return JSON.stringify(sortRecursive(value), null, 2) + '\n';
}

export function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function readTextSafe(filePath: string, fallback = ''): string {
  try {
    return fs.readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
  } catch {
    return fallback;
  }
}

export function writeTextAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, content, { encoding: 'utf-8' });
  try {
    fs.renameSync(tempPath, filePath);
  } catch {
    fs.copyFileSync(tempPath, filePath);
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup error
    }
  }
}

export function writeJsonAtomic(filePath: string, value: unknown, canonical = false): void {
  const text = canonical ? stableStringify(value) : JSON.stringify(value, null, 2) + '\n';
  writeTextAtomic(filePath, text);
}

export function protectSecretFile(filePath: string): void {
  if (process.platform !== 'win32') {
    return;
  }
  try {
    const resolved = path.resolve(filePath);
    const userInfo = os.userInfo();
    const rawUser = String(process.env.USERNAME || userInfo.username || '').trim();
    const identity = process.env.USERDOMAIN
      ? `${process.env.USERDOMAIN}\\${userInfo.username}`
      : userInfo.username;
    // Boot-time service runs under SYSTEM; leave inherited user/Administrators ACLs
    // intact so the interactive user can still read settings and logs afterwards.
    if (/^(system|nt authority\\system)$/i.test(rawUser) || /^nt authority\\system$/i.test(identity)) {
      return;
    }
    execFileSync('icacls.exe', [resolved, '/inheritance:d'], { stdio: 'ignore', windowsHide: true });
    execFileSync('icacls.exe', [resolved, '/grant:r', `${identity}:(F)`], { stdio: 'ignore', windowsHide: true });
    execFileSync('icacls.exe', [resolved, '/remove:g', '*S-1-5-11', '*S-1-5-32-545', '*S-1-1-0'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    // Best-effort ACL restriction on Windows
  }
}

export function appendRotatingLog(logPath: string, rawMessage: string, maxBytes = 1_000_000): void {
  const sanitized = sanitizeLogLine(rawMessage);
  if (!sanitized) {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      const stat = fs.statSync(logPath);
      if (stat.size >= maxBytes) {
        const rotated = `${logPath}.1`;
        try {
          fs.unlinkSync(rotated);
        } catch {
          // Ignore missing old log
        }
        fs.renameSync(logPath, rotated);
      }
    } catch {
      // File may not exist yet
    }
    const stamp = new Date().toISOString().replace('T', ' ').replace('Z', '');
    fs.appendFileSync(logPath, `${stamp} ${sanitized}\n`, { encoding: 'utf-8' });
  } catch {
    // Logging must never crash caller
  }
}
