import { describe, expect, it } from 'vitest';
import { parseRuleBundleImport, serializeRuleBundle } from '../src/shared/domains';

describe('rule bundle import/export', () => {
  it('round-trips JSON bundles cleanly', () => {
    const raw = serializeRuleBundle({
      direct: ['qq.com', 'bilibili.com'],
      domestic: ['internal.corp'],
      foreign: ['github.com', 'chatgpt.com'],
    });
    const parsed = parseRuleBundleImport(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.bundle).toEqual({
      direct: ['qq.com', 'bilibili.com'],
      domestic: ['internal.corp'],
      foreign: ['github.com', 'chatgpt.com'],
    });
  });

  it('parses sectioned text files with English or Chinese headings', () => {
    const text = `
[直连]
qq.com
# comment
baidu.com

[国内中转]
corp.cn

[foreign]
openai.com
OPENAI.COM
`;
    const parsed = parseRuleBundleImport(text);
    expect(parsed.ok).toBe(true);
    expect(parsed.bundle).toEqual({
      direct: ['qq.com', 'baidu.com'],
      domestic: ['corp.cn'],
      foreign: ['openai.com'],
    });
  });

  it('imports plain domain lists into foreign list and rejects invalid lines', () => {
    const ok = parseRuleBundleImport('google.com\nclaude.ai\n');
    expect(ok.ok).toBe(true);
    expect(ok.bundle).toEqual({
      direct: [],
      domestic: [],
      foreign: ['google.com', 'claude.ai'],
    });

    const bad = parseRuleBundleImport('not a valid domain/path');
    expect(bad.ok).toBe(false);
  });
});
