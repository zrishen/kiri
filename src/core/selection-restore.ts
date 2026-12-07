import path from 'node:path';
import { readJsonSafe, readTextSafe } from './atomic-fs';
import { ControllerClient } from './controller-client';

export interface SelectionRestoreResult {
  restored: boolean;
  group?: string;
  tag?: string;
  reason?: string;
}

/**
 * Re-applies the persisted manual node selection to the freshly started
 * sing-box instance. Selector state lives in the core process, so every core
 * restart resets it to the config defaults; without this the manual choice only
 * comes back on the next latency-selector tick, which can take minutes.
 */
export async function restoreManualNodeSelection(
  root: string,
  controllerPort: number,
  timeoutMs = 2500,
): Promise<SelectionRestoreResult> {
  const selection = readJsonSafe<Record<string, unknown> | null>(
    path.join(root, 'state', 'sakura-selection.json'),
    null,
  );
  if (!selection) return { restored: false, reason: 'no-selection' };
  if (String(selection.selection_mode || '') !== 'manual') {
    return { restored: false, reason: 'not-manual' };
  }
  const group = typeof selection.group === 'string' ? selection.group.trim() : '';
  const tag = typeof selection.tag === 'string' ? selection.tag.trim() : '';
  if (!group || !tag) return { restored: false, reason: 'missing-group' };

  const secret = readTextSafe(path.join(root, 'state', 'controller-secret.txt'), '').trim();
  if (!secret) return { restored: false, reason: 'no-secret' };

  const ctrl = new ControllerClient(controllerPort, secret);
  try {
    const groupOk = await ctrl.setSelector(group, tag, timeoutMs);
    if (!groupOk) return { restored: false, group, tag, reason: 'set-group-failed' };
    const sakuraOk = await ctrl.setSelector('sakura', group, timeoutMs);
    if (!sakuraOk) return { restored: false, group, tag, reason: 'set-sakura-failed' };
    return { restored: true, group, tag };
  } catch (err) {
    return {
      restored: false,
      group,
      tag,
      reason: err instanceof Error ? err.message : 'controller-error',
    };
  }
}
