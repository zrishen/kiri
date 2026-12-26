import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isAllowedRendererUrl, validateRendererIpcArgs } from '../src/main/ipc-guard';

describe('renderer IPC and navigation guards', () => {
  const indexPath = path.resolve('C:\\code\\kiri\\dist\\renderer\\index.html');
  const prodPolicy = { indexFilePath: indexPath };
  const devPolicy = { devServerUrl: 'http://localhost:5173', indexFilePath: indexPath };

  it('only allows the packaged renderer file in production', () => {
    expect(isAllowedRendererUrl(pathToFileURL(indexPath).href, prodPolicy)).toBe(true);
    expect(isAllowedRendererUrl(`${pathToFileURL(indexPath).href}#/rules`, prodPolicy)).toBe(true);
    expect(isAllowedRendererUrl('https://example.com/', prodPolicy)).toBe(false);
    expect(isAllowedRendererUrl('file:///C:/Windows/System32/drivers/etc/hosts', prodPolicy)).toBe(false);
    expect(isAllowedRendererUrl('javascript:alert(1)', prodPolicy)).toBe(false);
  });

  it('allows only the configured dev-server origin in dev mode', () => {
    expect(isAllowedRendererUrl('http://localhost:5173/', devPolicy)).toBe(true);
    expect(isAllowedRendererUrl('http://localhost:5173/index.html?x=1', devPolicy)).toBe(true);
    expect(isAllowedRendererUrl('http://localhost:5174/', devPolicy)).toBe(false);
    expect(isAllowedRendererUrl('http://localhost:5173.evil.test/', devPolicy)).toBe(false);
    expect(isAllowedRendererUrl('file:///C:/secret.txt', devPolicy)).toBe(false);
  });

  it('validates renderer IPC argument shapes and bounds', () => {
    expect(validateRendererIpcArgs('kiri:get-dashboard', [true])).toBeNull();
    expect(validateRendererIpcArgs('kiri:get-dashboard', [])).toBeNull();
    expect(validateRendererIpcArgs('kiri:set-proxy-mode', ['Foreign'])).toBeNull();
    expect(validateRendererIpcArgs('kiri:set-proxy-mode', ['Global'])).not.toBeNull();
    expect(validateRendererIpcArgs('kiri:set-tun-enabled', ['yes'])).not.toBeNull();
    expect(validateRendererIpcArgs('kiri:set-system-proxy', [true])).toBeNull();
    expect(validateRendererIpcArgs('kiri:apply-auto-selection', ['all', false])).toBeNull();
    expect(validateRendererIpcArgs('kiri:apply-auto-selection', ['everything', false])).not.toBeNull();
    expect(validateRendererIpcArgs('kiri:select-node', ['sakura-000'])).toBeNull();
    expect(validateRendererIpcArgs('kiri:select-node', [''])).not.toBeNull();
    expect(validateRendererIpcArgs('kiri:probe-node-delays', [['sakura-000', 'sakura-001']])).toBeNull();
    expect(validateRendererIpcArgs('kiri:probe-node-delays', [[1, 2]])).not.toBeNull();
    expect(validateRendererIpcArgs('kiri:cancel-node-delay-probe', [])).toBeNull();
    expect(validateRendererIpcArgs('kiri:cancel-node-delay-probe', ['extra'])).not.toBeNull();
    expect(
      validateRendererIpcArgs('kiri:save-and-apply-rules', [
        ['qq.com'],
        ['google.com'],
        undefined,
        ['cn.example'],
        'direct',
      ]),
    ).toBeNull();
    expect(
      validateRendererIpcArgs('kiri:save-and-apply-rules', [
        'not-an-array',
        ['google.com'],
      ]),
    ).not.toBeNull();
    expect(
      validateRendererIpcArgs('kiri:save-and-apply-rules', [
        ['qq.com'],
        ['google.com'],
        undefined,
        undefined,
        'invalid-route',
      ]),
    ).not.toBeNull();
    expect(validateRendererIpcArgs('kiri:save-and-apply-lan', [{ enabled: true }])).toBeNull();
    // Removed legacy IPC channels are rejected.
    expect(validateRendererIpcArgs('kiri:start-service', [])).not.toBeNull();
    expect(validateRendererIpcArgs('kiri:save-rules', [['qq.com'], ['google.com']])).not.toBeNull();
    expect(validateRendererIpcArgs('kiri:restart-elevated', [])).not.toBeNull();
    expect(validateRendererIpcArgs('kiri:unknown-channel', [])).not.toBeNull();
  });
});
