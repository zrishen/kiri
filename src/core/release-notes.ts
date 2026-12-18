export interface ReleaseNotesInput {
  tag: string;
  subjects: string[];
}

interface CategoryDefinition {
  prefix: string;
  title: string;
}

const CATEGORY_DEFINITIONS: CategoryDefinition[] = [
  { prefix: 'feat', title: '新功能' },
  { prefix: 'fix', title: '修复' },
  { prefix: 'perf', title: '优化' },
  { prefix: 'refactor', title: '重构' },
  { prefix: 'style', title: '样式' },
  { prefix: 'docs', title: '文档' },
  { prefix: 'test', title: '测试' },
  { prefix: 'build', title: '构建' },
  { prefix: 'ci', title: '构建' },
  { prefix: 'chore', title: '维护' },
];

const CONVENTIONAL_SUBJECT_RE = /^([a-zA-Z]+)(?:\([^)]+\))?!?:\s*(.+)$/;
const RELEASE_CHORE_RE =
  /^chore(?:\([^)]*\))?!?:\s*(?:发布|升级版本号至|release\b|bump\b)/i;

export function isReleaseChoreSubject(subject: string): boolean {
  return RELEASE_CHORE_RE.test(String(subject || '').trim());
}

export function buildReleaseNotes(input: ReleaseNotesInput): string {
  const tag = String(input.tag || '').trim();
  if (!tag) {
    throw new Error('release tag is required');
  }

  const grouped = new Map<string, string[]>();
  for (const definition of CATEGORY_DEFINITIONS) {
    grouped.set(definition.title, []);
  }
  grouped.set('其他', []);

  const seen = new Set<string>();
  for (const rawSubject of input.subjects) {
    const subject = String(rawSubject || '').trim();
    if (!subject || seen.has(subject)) continue;
    seen.add(subject);
    if (isReleaseChoreSubject(subject)) continue;

    const match = CONVENTIONAL_SUBJECT_RE.exec(subject);
    let title = '其他';
    let text = subject;
    if (match) {
      const prefix = match[1].toLowerCase();
      text = match[2].trim();
      title = CATEGORY_DEFINITIONS.find((item) => item.prefix === prefix)?.title ?? '其他';
    }
    const list = grouped.get(title)!;
    const entry = text || subject;
    if (!list.includes(entry)) {
      list.push(entry);
    }
  }

  const lines: string[] = ['## 更新内容'];
  let itemCount = 0;
  for (const title of [...CATEGORY_DEFINITIONS.map((item) => item.title), '其他']) {
    const items = grouped.get(title) ?? [];
    if (items.length === 0) continue;
    lines.push('', `### ${title}`, ...items.map((item) => `- ${item}`));
    itemCount += items.length;
  }
  if (itemCount === 0) {
    lines.push('', '- 常规维护与修复。');
  }

  const version = tag.replace(/^v/i, '');
  lines.push(
    '',
    '## 下载说明',
    `- \`Kiri-Setup-${version}.exe\`：Windows 安装版，支持应用内自动更新。`,
    `- \`Kiri-Portable-${version}.exe\`：Windows 单文件便携版，免安装，升级时下载新版替换即可。`,
  );

  return `${lines.join('\n')}\n`;
}
