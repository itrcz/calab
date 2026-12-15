import { describe, expect, it } from 'vitest';
import { parseKeyJump } from './keyJump';

describe('parseKeyJump', () => {
  it('reads a task key in any case, trimmed', () => {
    expect(parseKeyJump(' cbf-312 ')).toEqual({ kind: 'task', key: 'CBF-312' });
  });
  it('reads a bare queue prefix', () => {
    expect(parseKeyJump('dev')).toEqual({ kind: 'queue', prefix: 'DEV' });
  });
  it('rejects the rest', () => {
    for (const s of ['', '  ', 'CBF-', 'CBF-0', '-12', 'C', 'ABCDEFG', 'CBF 12', 'CBF-1x']) expect(parseKeyJump(s)).toBeNull();
  });
  it('reads a pasted task link of our origins only', () => {
    const o = ['https://app.test'];
    expect(parseKeyJump(' https://app.test/t/cbf-312 ', o)).toEqual({ kind: 'task', key: 'CBF-312' });
    expect(parseKeyJump('https://evil.test/t/CBF-312', o)).toBeNull();
    expect(parseKeyJump('https://app.test/b/DEV', o)).toBeNull();
  });
});
