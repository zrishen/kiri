import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..');
const css = readFileSync(path.join(repoRoot, 'src/renderer/styles.css'), 'utf-8');
const appSource = readFileSync(path.join(repoRoot, 'src/renderer/App.tsx'), 'utf-8');

function readColorVar(name: string): string {
  const match = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) throw new Error(`styles.css 缺少颜色变量 --${name}`);
  return match[1];
}

function channelLuminance(channel: number): number {
  const normalized = channel / 255;
  return normalized <= 0.04045
    ? normalized / 12.92
    : Math.pow((normalized + 0.055) / 1.055, 2.4);
}

function luminance(hex: string): number {
  const value = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((index) => parseInt(value.slice(index, index + 2), 16));
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrast(foreground: string, background: string): number {
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

function blendOnWhite(alpha: number, background: string): string {
  const bg = background.replace('#', '');
  const channels = [0, 2, 4].map((index) => parseInt(bg.slice(index, index + 2), 16));
  return `#${channels
    .map((channel) => Math.round(alpha * 255 + (1 - alpha) * channel).toString(16).padStart(2, '0'))
    .join('')}`;
}

describe('界面色彩对比度（WCAG AA）', () => {
  const textPrimary = readColorVar('text-primary');
  const textSecondary = readColorVar('text-secondary');
  const textMuted = readColorVar('text-muted');
  const accent = readColorVar('accent');
  const accentSoft = readColorVar('accent-soft');
  const emerald = readColorVar('emerald');
  const emeraldBg = readColorVar('emerald-bg');
  const amber = readColorVar('amber');
  const amberBg = readColorVar('amber-bg');
  const rose = readColorVar('rose');
  const roseBg = readColorVar('rose-bg');
  const bgCanvas = readColorVar('bg-canvas');
  const bgCard = readColorVar('bg-card');
  const bgSubtle = readColorVar('bg-subtle');
  const bgSidebar = readColorVar('bg-sidebar');

  const pairs: Array<[string, string, string]> = [
    ['正文 / 画布', textPrimary, bgCanvas],
    ['正文 / 卡片', textPrimary, bgCard],
    ['正文 / 浅底', textPrimary, bgSubtle],
    ['次要文字 / 画布', textSecondary, bgCanvas],
    ['次要文字 / 卡片', textSecondary, bgCard],
    ['次要文字 / 浅底', textSecondary, bgSubtle],
    ['次要文字 / 侧栏', textSecondary, bgSidebar],
    ['辅助文字 / 画布', textMuted, bgCanvas],
    ['辅助文字 / 卡片', textMuted, bgCard],
    ['辅助文字 / 浅底', textMuted, bgSubtle],
    ['辅助文字 / 侧栏', textMuted, bgSidebar],
    ['强调文字 / 卡片', accent, bgCard],
    ['强调文字 / 强调浅底', accent, accentSoft],
    ['主按钮白字 / 主按钮底', '#ffffff', accent],
    ['模式卡描述（白 92%）/ 选中底', blendOnWhite(0.92, accent), accent],
    ['成功 pill / 成功底', emerald, emeraldBg],
    ['警告 pill / 警告底', amber, amberBg],
    ['错误 pill / 错误底', rose, roseBg],
    ['错误提示 / 错误底', rose, roseBg],
  ];

  it('所有正文与辅助文字色对达到 4.5:1', () => {
    const failures = pairs
      .map(([label, foreground, background]) => ({
        label,
        ratio: contrast(foreground, background),
      }))
      .filter((entry) => entry.ratio < 4.5)
      .map((entry) => `${entry.label} = ${entry.ratio.toFixed(2)}:1`);
    expect(failures).toEqual([]);
  });
});

describe('顶部提示条交互', () => {
  const ruleBody = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css);
    if (!match) throw new Error(`styles.css 缺少 ${selector}`);
    return match[0];
  };

  it('提示条与操作按钮不落在窗口拖拽区域内', () => {
    for (const selector of ['.inline-notice', '.notice-actions', '.link-btn']) {
      expect(ruleBody(selector)).toContain('-webkit-app-region: no-drag');
    }
  });
});

describe('辅助文字字号', () => {
  it('styles.css 中不存在小于 12px 的字号', () => {
    const sizes = [...css.matchAll(/font-size:\s*([\d.]+)px/g)].map((match) => Number(match[1]));
    expect(sizes.filter((size) => size < 12)).toEqual([]);
  });

  it('App.tsx 内联字号不小于 12px', () => {
    const sizes = [...appSource.matchAll(/fontSize:\s*([\d.]+)/g)].map((match) => Number(match[1]));
    expect(sizes.filter((size) => size < 12)).toEqual([]);
  });

  it('节点列表表头不折行且状态列宽度充足', () => {
    const headDivMatch = /\.node-list-head\s*>\s*div\s*\{([^}]*)\}/.exec(css);
    expect(headDivMatch?.[1]).toContain('white-space: nowrap');
    const gridMatch = /\.node-list-head\s*\{[^}]*grid-template-columns:\s*(\d+)px/.exec(css);
    expect(Number(gridMatch?.[1] ?? 0)).toBeGreaterThanOrEqual(60);
  });

  it('节点工具栏在窄宽下可安全折行且搜索框不会溢出覆盖右侧文本', () => {
    const toolbarMatch = /\.card-toolbar\s*\{([^}]*)\}/.exec(css);
    expect(toolbarMatch?.[1]).toContain('flex-wrap: wrap');
    const searchMatch = /\.node-search-input\s*\{([^}]*)\}/.exec(css);
    expect(searchMatch?.[1]).toContain('min-width: 0');
  });

  it('设置页不再硬限制 660px 窄宽，且关于行使用半角括号保持右缘视觉对齐', () => {
    const settingsMatch = /\.settings-page\s*\{([^}]*)\}/.exec(css);
    expect(settingsMatch).toBeTruthy();
    expect(settingsMatch?.[1]).not.toContain('max-width: 660px');
    expect(appSource).toContain('<strong>Kiri (可狸网关)</strong>');
  });

  it('线路配置页固定二级标签栏并在独立滚动容器内展示卡片', () => {
    expect(appSource).toContain("const contentNoScroll = tab === 'proxy';");
    const upstreamsMatch = /\.upstreams-stack\s*\{([^}]*)\}/.exec(css);
    expect(upstreamsMatch?.[1]).toContain('overflow-y: auto');
    expect(upstreamsMatch?.[1]).toContain('min-height: 0');
    const upstreamsCardMatch = /\.upstreams-stack\s*>\s*\.card\s*\{([^}]*)\}/.exec(css);
    expect(upstreamsCardMatch?.[1]).toContain('flex-shrink: 0');
  });

  it('节点行延迟列提供可点击单测按钮并阻止冒泡以免误切节点', () => {
    const triggerMatch = /\.delay-trigger\s*\{([^}]*)\}/.exec(css);
    expect(triggerMatch?.[1]).toContain('cursor: pointer');
    expect(appSource).toContain('className={`delay-trigger ${delayClass}`}');
    expect(appSource).toContain('e.stopPropagation();');
    expect(appSource).toContain('onTestNode(tag);');
  });
});
