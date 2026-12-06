import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const sourcePath = path.join(root, 'bin', 'source.json');
const destination = path.join(root, 'bin', 'sing-box.exe');
const force = process.argv.includes('--force') || process.argv.includes('-f');

if (fs.existsSync(destination) && !force) {
  try {
    const out = execFileSync(destination, ['version'], { encoding: 'utf-8', windowsHide: true });
    console.log(`Core already installed: ${out.split(/\r?\n/)[0]}`);
  } catch {
    console.log(`Core already exists at ${destination}`);
  }
  process.exit(0);
}

const source = JSON.parse(fs.readFileSync(sourcePath, 'utf-8'));
const workDir = path.join(root, 'work', 'core-install');
fs.mkdirSync(workDir, { recursive: true });
const zipPath = path.join(workDir, 'sing-box.zip');
const extractDir = path.join(workDir, crypto.randomBytes(8).toString('hex'));

function downloadFile(url, targetPath, redirects = 5) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'kiri-installer/1.0' } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode ?? 0) && res.headers.location && redirects > 0) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          downloadFile(next, targetPath, redirects - 1).then(resolve, reject);
          return;
        }
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} downloading sing-box`));
          return;
        }
        const out = fs.createWriteStream(targetPath);
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve()));
        out.on('error', reject);
      })
      .on('error', reject);
  });
}

function findFileRecursive(dir, fileName) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, fileName);
      if (found) return found;
    } else if (entry.name.toLowerCase() === fileName.toLowerCase()) {
      return full;
    }
  }
  return null;
}

await downloadFile(source.url, zipPath);

const actualSha = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex').toLowerCase();
const expectedSha = String(source.archive_sha256 || '').toLowerCase();
if (expectedSha && actualSha !== expectedSha) {
  throw new Error(`sing-box archive checksum mismatch. Expected ${expectedSha}, got ${actualSha}.`);
}

fs.mkdirSync(extractDir, { recursive: true });
execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
  ],
  { stdio: 'inherit', windowsHide: true },
);

const foundExe = findFileRecursive(extractDir, 'sing-box.exe');
if (!foundExe) {
  throw new Error('sing-box.exe was not found in the archive.');
}
fs.copyFileSync(foundExe, destination);
const versionOut = execFileSync(destination, ['version'], { encoding: 'utf-8', windowsHide: true });
console.log(`Installed ${versionOut.split(/\r?\n/)[0]}`);
