import { describe, expect, it } from 'vitest';
import { DEFAULT_ROW_PROPS, ROW_PROPS, migrateRowProps, rowPropOn, rowPropsMask, toggleRowProp } from './rowProps';

describe('the list row display properties (CBF-229)', () => {
  it('the defaults are the row as it always was; the new cells are off', () => {
    const mask = rowPropsMask(undefined);
    expect(ROW_PROPS.filter((p) => rowPropOn(mask, p))).toEqual(['key', 'status', 'priority', 'assignee', 'labels', 'due', 'milestone', 'checklist', 'approvals', 'updated']);
  });
  it('overrides and junk: unknown keys and non-booleans are ignored', () => {
    const mask = rowPropsMask({ key: false, created: true, bogus: true, due: 'yes' });
    expect(rowPropOn(mask, 'key')).toBe(false);
    expect(rowPropOn(mask, 'created')).toBe(true);
    expect(rowPropOn(mask, 'due')).toBe(DEFAULT_ROW_PROPS.due);
    expect(rowPropsMask('junk')).toBe(rowPropsMask(undefined));
    expect(rowPropsMask(null)).toBe(rowPropsMask(undefined));
  });
  it('a toggle lands as a sparse override; back at the default the key drops', () => {
    const off = toggleRowProp(undefined, 'key');
    expect(off).toEqual({ key: false });
    expect(toggleRowProp(off, 'key')).toEqual({});
    const on = toggleRowProp(undefined, 'estimate');
    expect(on).toEqual({ estimate: true });
    expect(toggleRowProp(on, 'estimate')).toEqual({});
  });
  it('migration keeps known booleans only', () => {
    expect(migrateRowProps({ key: false, estimate: true, bogus: 1 })).toEqual({ key: false, estimate: true });
    expect(migrateRowProps('junk')).toBeUndefined();
    expect(migrateRowProps({})).toBeUndefined();
    expect(migrateRowProps(undefined)).toBeUndefined();
  });
});
