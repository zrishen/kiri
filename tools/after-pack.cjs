'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const ResEdit = require('resedit');

function parseVersionTuple(versionStr) {
  const parts = String(versionStr || '1.0.0')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] || 1, parts[1] || 0, parts[2] || 0, parts[3] || 0];
}

/**
 * electron-builder afterPack hook:
 * Uses pure-JS resedit to embed assets/kiri.ico and Kiri version metadata
 * directly into Kiri.exe without relying on winCodeSign 7z symlink extraction.
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  const productFilename = context.packager?.appInfo?.productFilename || 'Kiri';
  const exePath = path.join(context.appOutDir, `${productFilename}.exe`);
  const projectDir = context.packager?.projectDir || path.resolve(__dirname, '..');
  const icoPath = path.join(projectDir, 'assets', 'kiri.ico');

  if (!fs.existsSync(exePath)) {
    throw new Error(`[afterPack] Executable not found: ${exePath}`);
  }
  if (!fs.existsSync(icoPath)) {
    throw new Error(`[afterPack] Icon file not found: ${icoPath}`);
  }

  const exeBuffer = fs.readFileSync(exePath);
  const icoBuffer = fs.readFileSync(icoPath);

  const exe = ResEdit.NtExecutable.from(exeBuffer, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const iconFile = ResEdit.Data.IconFile.from(icoBuffer);
  const iconDataList = iconFile.icons.map((item) => item.data);
  const existingGroups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);

  if (existingGroups.length > 0) {
    for (const group of existingGroups) {
      ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
        res.entries,
        group.id,
        group.lang,
        iconDataList,
      );
    }
  } else {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, 1, 1033, iconDataList);
  }

  const versionStr = context.packager?.appInfo?.version || '1.0.0';
  const [v1, v2, v3, v4] = parseVersionTuple(versionStr);
  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (viList.length > 0) {
    const vi = viList[0];
    const langs = vi.getAllLanguagesForStringValues();
    const langEntry = langs[0] || { lang: 1033, codepage: 1200 };
    vi.setFileVersion(v1, v2, v3, v4, langEntry.lang);
    vi.setProductVersion(v1, v2, v3, v4, langEntry.lang);
    vi.setStringValues(langEntry, {
      ProductName: 'Kiri',
      FileDescription: 'Kiri (雾径)',
      InternalName: 'Kiri',
      OriginalFilename: `${productFilename}.exe`,
      CompanyName: 'Kiri Contributors',
    });
    vi.outputToResourceEntries(res.entries);
  }

  res.outputResource(exe);
  const outBuffer = Buffer.from(exe.generate());

  const tmpPath = `${exePath}.patched`;
  fs.writeFileSync(tmpPath, outBuffer);
  fs.renameSync(tmpPath, exePath);

  // Notify Windows Explorer to invalidate cached icon for the updated exe path
  try {
    execFileSync('ie4uinit.exe', ['-show'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
  } catch {
    // Best-effort shell cache refresh only
  }

  console.log(
    `[afterPack] Embedded ${path.basename(icoPath)} (${iconDataList.length} sizes) into ${path.basename(exePath)}`,
  );
};
