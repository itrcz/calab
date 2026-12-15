import { describe, expect, it } from 'vitest';
import table from '../../../../../../proto/testdata/task_keys.json';
import { MAX_TASK_KEYS, mentionKeys, splitTaskKeys } from './taskKeys';

describe('task key mentions (proto/testdata/task_keys.json)', () => {
  it('has cases', () => expect(table.cases.length).toBeGreaterThan(10));
  for (const c of table.cases) {
    it(c.name, () => expect(mentionKeys(c.text, table.origins)).toEqual(c.keys));
  }
  it('caps the keys of one text', () => {
    const text = Array.from({ length: MAX_TASK_KEYS + 10 }, (_, i) => `DEV-${i + 1}`).join(' ');
    expect(mentionKeys(text, [])).toHaveLength(MAX_TASK_KEYS);
  });
});

describe('splitTaskKeys', () => {
  it('keeps a text without keys as one string', () => {
    expect(splitTaskKeys('no keys, ABC-123-XYZ')).toEqual(['no keys, ABC-123-XYZ']);
  });
  it('splits keys out, as written', () => {
    expect(splitTaskKeys('see dev-1, OPS-2.')).toEqual(['see ', { raw: 'dev-1', key: 'DEV-1' }, ', ', { raw: 'OPS-2', key: 'OPS-2' }, '.']);
  });
  it('a key alone', () => {
    expect(splitTaskKeys('DEV-7')).toEqual([{ raw: 'DEV-7', key: 'DEV-7' }]);
  });
});
