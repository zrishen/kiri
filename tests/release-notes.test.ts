import { describe, expect, it } from 'vitest';
import { buildReleaseNotes, isReleaseChoreSubject } from '../src/core/release-notes';

describe('release notes generation', () => {
  it('classifies conventional commits, skips release chores, and includes download info', () => {
    const notes = buildReleaseNotes({
      tag: 'v1.0.10',
      subjects: [
        'chore: 发布 v1.0.10',
        'fix: 修复开机自启锁被旧 PID 误判',
        'feat(ui): 优化节点页交互',
        'perf: 缩短更新期间的服务中断',
        'chore: 更新构建辅助脚本',
        '修复没有前缀的提交',
        'fix: 修复开机自启锁被旧 PID 误判',
      ],
    });
    expect(notes).toContain('## 更新内容');
    expect(notes).toContain('### 新功能\n- 优化节点页交互');
    expect(notes).toContain('### 修复\n- 修复开机自启锁被旧 PID 误判');
    expect(notes).toContain('### 优化\n- 缩短更新期间的服务中断');
    expect(notes).toContain('### 维护\n- 更新构建辅助脚本');
    expect(notes).toContain('### 其他\n- 修复没有前缀的提交');
    expect(notes).not.toContain('发布 v1.0.10');
    expect(notes.match(/修复开机自启锁被旧 PID 误判/g)?.length).toBe(1);
    expect(notes).toContain('`Kiri-Setup-1.0.10.exe`');
    expect(notes).toContain('`Kiri-Portable-1.0.10.exe`');
    expect(notes).not.toContain('完整变更');
  });

  it('falls back to a generic line when only release chores are present', () => {
    const notes = buildReleaseNotes({
      tag: 'v1.0.11',
      subjects: ['chore: 发布 v1.0.11', 'chore: 升级版本号至 1.0.11'],
    });
    expect(notes).toContain('- 常规维护与修复。');
    expect(notes).not.toContain('### 维护');
    expect(notes).not.toContain('完整变更');
  });

  it('recognizes release chore subjects without hiding normal chores', () => {
    expect(isReleaseChoreSubject('chore: 发布 v1.0.9')).toBe(true);
    expect(isReleaseChoreSubject('chore: 升级版本号至 1.0.1')).toBe(true);
    expect(isReleaseChoreSubject('chore: release v1.0.9')).toBe(true);
    expect(isReleaseChoreSubject('chore: 更新依赖')).toBe(false);
    expect(isReleaseChoreSubject('fix: 发布流程修复')).toBe(false);
  });
});
