import { describe, expect, it } from 'vitest';
import { wintunGuidForDeviceName } from '../src/core/network';

describe('Wintun device identity', () => {
  it('matches the GUID layout used by sing-tun for the tun interface', () => {
    expect(wintunGuidForDeviceName('tun')).toBe('B1B9CEF3-83EB-FFD8-0171-360E0C5827FA');
  });

  it('produces different GUIDs for different interface names', () => {
    expect(wintunGuidForDeviceName('tun0')).toBe('0DCCC63E-5622-3880-1E09-7CC9C46AD7B4');
    expect(wintunGuidForDeviceName('tun')).not.toBe(wintunGuidForDeviceName('tun0'));
  });
});
