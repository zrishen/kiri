import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReleaseNotes } from '../dist/core/release-notes.js';

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(toolDir, '..');
const argv = process.argv.slice(2);

function argValue(name) {
  const index = argv.indexOf(name);
  if (index < 0) return null;
  if (index + 1 >= argv.length || argv[index + 1].startsWith('--')) {
    throw new Error(`Missing value for ${name}`);
  }
  return argv[index + 1];
}

function git(args) {
  return execFileSync('git', ['-c', 'i18n.logOutputEncoding=UTF-8', ...args], {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
}

function main() {
  let tag = argValue('--tag');
  if (!tag) {
    try {
      tag = git(['describe', '--tags', '--exact-match', 'HEAD']);
    } catch {
      throw new Error('Missing --tag and HEAD is not on a tag');
    }
  }
  try {
    git(['rev-parse', '--verify', `refs/tags/${tag}`]);
  } catch {
    throw new Error(`Tag not found: ${tag}`);
  }

  let previousTag = argValue('--previous');
  if (!previousTag) {
    try {
      previousTag = git(['describe', '--tags', '--abbrev=0', '--match', 'v*.*.*', `${tag}^`]);
    } catch {
      previousTag = null;
    }
  }

  const range = previousTag ? `${previousTag}..${tag}` : tag;
  const subjects = git(['log', '--no-merges', '--format=%s', range])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const notes = buildReleaseNotes({ tag, subjects });
  const output = argValue('--output');
  if (output) {
    const outputPath = path.resolve(process.cwd(), output);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, notes, 'utf-8');
    console.log(`Generated release notes for ${tag} (${subjects.length} commits): ${outputPath}`);
  } else {
    process.stdout.write(notes);
  }
}

main();
