import { create } from '@bufbuild/protobuf';
import {
  SipExtensionKind,
  SipExtensionSchema,
  SipGroupSchema,
  SipGroupStrategy,
  SipIvrMenuSchema,
  SipPromptStatus,
  SipRouteKind,
  SipRouteTargetSchema,
  SipScheduleSchema,
  type SipExtension,
  type SipGroup,
  type SipIvrMenu,
  type SipRouteTarget,
} from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { buildFlow, FLOW_MAX_DEPTH, type FlowLink, type FlowNode } from './flowTree';

const to = (kind: SipRouteKind, id = '', missing = false): SipRouteTarget => create(SipRouteTargetSchema, { kind, id, missing });
const ext = (id: string, number: string, userId: string): SipExtension => create(SipExtensionSchema, { id, number, userId, kind: SipExtensionKind.USER });
const group = (id: string, name: string, members: string[], onFail?: SipRouteTarget): SipGroup =>
  create(SipGroupSchema, {
    id,
    name,
    extension: { id: `x-${id}`, number: `10${id.length}`, kind: SipExtensionKind.GROUP, groupId: id },
    strategy: SipGroupStrategy.ROUND_ROBIN,
    members: members.map((extensionId, position) => ({ extensionId, position })),
    fallbackEnabled: !!onFail,
    fallbackSec: 45,
    ...(onFail ? { onFail } : {}),
  });
const menu = (id: string, name: string, items: Array<[string, SipRouteTarget]>, onNoInput?: SipRouteTarget, prompt = true): SipIvrMenu =>
  create(SipIvrMenuSchema, {
    id,
    name,
    promptStatus: prompt ? SipPromptStatus.READY : SipPromptStatus.NONE,
    promptDurationMs: prompt ? 42_000 : 0,
    items: items.map(([digit, action]) => ({ digit, action })),
    ...(onNoInput ? { onNoInput } : {}),
  });

const node = (l: FlowLink | null | undefined): FlowNode => {
  if (l?.kind !== 'node') throw new Error(`not a node: ${l?.kind}`);
  return l.node;
};

const exts = [ext('e-anna', '100', 'anna'), ext('e-boris', '101', 'boris'), ext('e-left', '103', '')];

describe('«Входящие звонки» tree (CBF-314 C6)', () => {
  it('menu → group → fallback: nodes nested, people and hang-up as lines, keys in keypad order', () => {
    const sales = group('sales', 'Отдел продаж', ['e-boris', 'e-anna'], to(SipRouteKind.GROUP, 'support'));
    const support = group('support', 'Поддержка', ['e-boris'], to(SipRouteKind.EXTENSION, 'e-anna'));
    const main = menu('main', 'Главное меню', [
      ['0', to(SipRouteKind.HANGUP)],
      ['*', to(SipRouteKind.REPEAT)],
      ['2', to(SipRouteKind.EXTENSION, 'e-boris')],
      ['1', to(SipRouteKind.GROUP, 'sales')],
    ]);
    const f = buildFlow({ entry: to(SipRouteKind.MENU, 'main'), exts, groups: [sales, support], menus: [main] });
    const m = node(f.entry);
    expect(m).toMatchObject({ kind: 'menu', depth: 0, name: 'Главное меню', hasPrompt: true, promptMs: 42_000 });
    if (m.kind !== 'menu') throw new Error();
    expect(m.keys.map((k) => k.digit)).toEqual(['1', '2', '0', '*']);
    expect(m.keys[1]?.to).toEqual({ kind: 'ext', extId: 'e-boris', number: '101', userId: 'boris' });
    expect(m.keys[2]?.to).toEqual({ kind: 'hangup' });
    expect(m.keys[3]?.to).toEqual({ kind: 'repeat' });
    // No «no key» action set: hang up.
    expect(m.noInput).toEqual({ kind: 'hangup' });
    const g = node(m.keys[0]?.to);
    expect(g).toMatchObject({ kind: 'group', depth: 1, name: 'Отдел продаж', roundRobin: true, members: ['e-boris', 'e-anna'] });
    if (g.kind !== 'group') throw new Error();
    const s = node(g.fallback?.to);
    expect(s).toMatchObject({ kind: 'group', depth: 2, name: 'Поддержка' });
    if (s.kind !== 'group') throw new Error();
    expect(s.fallback).toEqual({ sec: 45, to: { kind: 'ext', extId: 'e-anna', number: '100', userId: 'anna' } });
    expect(f.warningCount).toBe(0);
    expect([...f.expanded]).toEqual(['menu:main', 'group:sales', 'group:support']);
  });

  it('a node met twice is expanded once; the other mention refers to it above', () => {
    const sales = group('sales', 'Отдел продаж', ['e-anna']);
    const main = menu('main', 'Главное меню', [['1', to(SipRouteKind.GROUP, 'sales')]], to(SipRouteKind.GROUP, 'sales'));
    const f = buildFlow({ entry: to(SipRouteKind.MENU, 'main'), exts, groups: [sales], menus: [main] });
    const m = node(f.entry);
    if (m.kind !== 'menu') throw new Error();
    expect(node(m.keys[0]?.to).name).toBe('Отдел продаж');
    expect(m.noInput).toEqual({ kind: 'ref', of: 'group', id: 'sales', name: 'Отдел продаж', why: 'seen', where: 'above' });
  });

  it('a cycle is not unfolded: «back to the main menu» refers to its ancestor', () => {
    const main = menu('main', 'Главное меню', [['2', to(SipRouteKind.MENU, 'sub')]]);
    const sub = menu('sub', 'Бухгалтерия', [['0', to(SipRouteKind.MENU, 'main')]]);
    const a = group('a', 'А', ['e-anna'], to(SipRouteKind.GROUP, 'b'));
    const b = group('b', 'Б', ['e-anna'], to(SipRouteKind.GROUP, 'a'));
    const f = buildFlow({ entry: to(SipRouteKind.MENU, 'main'), exts, groups: [a, b], menus: [main, sub] });
    const s = node((node(f.entry) as Extract<FlowNode, { kind: 'menu' }>).keys[0]?.to);
    if (s.kind !== 'menu') throw new Error();
    expect(s.keys[0]?.to).toMatchObject({ kind: 'ref', of: 'menu', id: 'main', why: 'cycle', where: 'above' });
    // Two groups forwarding to each other (the server stops after three fallbacks).
    const g = buildFlow({ entry: to(SipRouteKind.GROUP, 'a'), exts, groups: [a, b], menus: [] });
    const ga = node(g.entry);
    if (ga.kind !== 'group') throw new Error();
    const gb = node(ga.fallback?.to);
    if (gb.kind !== 'group') throw new Error();
    expect(gb.fallback?.to).toMatchObject({ kind: 'ref', id: 'a', why: 'cycle', where: 'above' });
    expect(g.warningCount).toBe(0);
  });

  it('a deleted target is a line and a warning, not a gap — on keys, «no key», fallbacks and the entry', () => {
    const support = group('support', 'Поддержка', ['e-anna'], to(SipRouteKind.MENU, '', true));
    const main = menu('main', 'Главное меню', [
      ['9', to(SipRouteKind.MENU, 'gone')], // not in the list any more (a stale cache)
      ['3', to(SipRouteKind.EXTENSION, 'e-left', true)], // the member left: the server marks it
      ['4', to(SipRouteKind.GROUP, 'support')],
    ], to(SipRouteKind.EXTENSION, 'e-left'));
    const f = buildFlow({ entry: to(SipRouteKind.MENU, 'main'), exts, groups: [support], menus: [main] });
    const m = node(f.entry);
    if (m.kind !== 'menu') throw new Error();
    expect(m.keys.map((k) => [k.digit, k.to.kind])).toEqual([
      ['3', 'missing'],
      ['4', 'node'],
      ['9', 'missing'],
    ]);
    expect(m.noInput).toEqual({ kind: 'missing' });
    expect(m.warnings).toEqual([
      { code: 'missing', at: 'key', digit: '3' },
      { code: 'missing', at: 'key', digit: '9' },
      { code: 'missing', at: 'noInput' },
    ]);
    const s = node(m.keys[1]?.to);
    expect(s.warnings).toEqual([{ code: 'missing', at: 'fallback' }]);
    expect(f.warningCount).toBe(4);

    const gone = buildFlow({ entry: to(SipRouteKind.GROUP, 'x', true), exts, groups: [], menus: [] });
    expect(gone.entry).toEqual({ kind: 'missing' });
    expect(gone.warnings).toEqual([{ code: 'missing', at: 'entry' }]);
  });

  it('warns about a menu without a greeting and an empty group', () => {
    const empty = group('empty', 'Пусто', []);
    const quiet = menu('quiet', 'Тихое', [['1', to(SipRouteKind.GROUP, 'empty')]], undefined, false);
    const f = buildFlow({ entry: to(SipRouteKind.MENU, 'quiet'), exts, groups: [empty], menus: [quiet] });
    const m = node(f.entry);
    expect(m.warnings).toEqual([{ code: 'noPrompt' }]);
    if (m.kind !== 'menu') throw new Error();
    expect(node(m.keys[0]?.to).warnings).toEqual([{ code: 'emptyGroup' }]);
    expect(f.warningCount).toBe(2);
  });

  it('a group whose numbers all lost their people warns as empty (CBF-314 R5 «Снять номер»)', () => {
    const left = group('left', 'Ушли', ['e-left']);
    const half = group('half', 'Половина', ['e-left', 'e-anna']);
    expect(node(buildFlow({ entry: to(SipRouteKind.GROUP, 'left'), exts, groups: [left], menus: [] }).entry).warnings).toEqual([{ code: 'emptyGroup' }]);
    expect(node(buildFlow({ entry: to(SipRouteKind.GROUP, 'half'), exts, groups: [half], menus: [] }).entry).warnings).toEqual([]);
  });

  it('the schedule off: no off-hours branch; on: a line — a menu is a reference, never a second tree', () => {
    const weekend = menu('weekend', 'Выходные', [['1', to(SipRouteKind.GROUP, 'sales')]]);
    const sales = group('sales', 'Отдел продаж', ['e-anna']);
    const input = { entry: to(SipRouteKind.GROUP, 'sales'), exts, groups: [sales], menus: [weekend] };
    expect(buildFlow({ ...input, schedule: create(SipScheduleSchema, { enabled: false, offHours: to(SipRouteKind.MENU, 'weekend') }) }).offHours).toBeNull();
    expect(buildFlow(input).offHours).toBeNull();
    const on = buildFlow({ ...input, schedule: create(SipScheduleSchema, { enabled: true, offHours: to(SipRouteKind.MENU, 'weekend') }) });
    expect(on.offHours).toEqual({ kind: 'ref', of: 'menu', id: 'weekend', name: 'Выходные', why: 'depth', where: 'list' });
    expect(on.expanded.has('menu:weekend')).toBe(false);
    // Off hours to the entry's own group: it is expanded below the hours node.
    const same = buildFlow({ ...input, schedule: create(SipScheduleSchema, { enabled: true, offHours: to(SipRouteKind.GROUP, 'sales') }) });
    expect(same.offHours).toMatchObject({ kind: 'ref', id: 'sales', where: 'below' });
    // A deleted off-hours target warns.
    const gone = buildFlow({ ...input, schedule: create(SipScheduleSchema, { enabled: true, offHours: to(SipRouteKind.MENU, '', true) }) });
    expect(gone.offHours).toEqual({ kind: 'missing' });
    expect(gone.warnings).toEqual([{ code: 'missing', at: 'offHours' }]);
  });

  it(`deeper than ${FLOW_MAX_DEPTH} levels a node is a reference (to the lists, or below when met shallower later)`, () => {
    const chain = ['g1', 'g2', 'g3', 'g4'].map((id, i, all) => group(id, id.toUpperCase(), ['e-anna'], all[i + 1] ? to(SipRouteKind.GROUP, all[i + 1]) : undefined));
    const f = buildFlow({ entry: to(SipRouteKind.GROUP, 'g1'), exts, groups: chain, menus: [] });
    const g1 = node(f.entry);
    if (g1.kind !== 'group') throw new Error();
    const g2 = node(g1.fallback?.to);
    if (g2.kind !== 'group') throw new Error();
    const g3 = node(g2.fallback?.to);
    if (g3.kind !== 'group') throw new Error();
    expect(g3.depth).toBe(FLOW_MAX_DEPTH - 1);
    expect(g3.fallback?.to).toEqual({ kind: 'ref', of: 'group', id: 'g4', name: 'G4', why: 'depth', where: 'list' });
    expect(f.expanded.has('group:g4')).toBe(false);

    // The deep mention comes first, a shallow one later expands it: the reference points below.
    const main = menu('main', 'Главное', [
      ['1', to(SipRouteKind.GROUP, 'g1')],
      ['2', to(SipRouteKind.GROUP, 'g3')],
    ]);
    const f2 = buildFlow({ entry: to(SipRouteKind.MENU, 'main'), exts, groups: chain, menus: [main] });
    const m = node(f2.entry);
    if (m.kind !== 'menu') throw new Error();
    const a = node(m.keys[0]?.to);
    if (a.kind !== 'group') throw new Error();
    const b = node(a.fallback?.to);
    if (b.kind !== 'group') throw new Error();
    expect(b.depth).toBe(2);
    expect(b.fallback?.to).toMatchObject({ kind: 'ref', id: 'g3', why: 'depth', where: 'below' });
    const g3b = node(m.keys[1]?.to);
    expect(g3b).toMatchObject({ name: 'G3', depth: 1 });
    if (g3b.kind !== 'group') throw new Error();
    expect(node(g3b.fallback?.to)).toMatchObject({ name: 'G4', depth: 2 });
  });
});

describe('«Входящие звонки» tree — any server data (total)', () => {
  it('no entry, an unknown kind, a member who left, a node pointing at itself', () => {
    expect(buildFlow({ entry: undefined, exts, groups: [], menus: [] }).entry).toEqual({ kind: 'hangup' });
    // A kind a newer server may send: an unknown number in the enum's place.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
    const future = 99 as SipRouteKind;
    expect(buildFlow({ entry: to(future, 'x'), exts, groups: [], menus: [] }).entry).toEqual({ kind: 'hangup' });
    // The number is still there but nobody holds it: a deleted target, not a person.
    const left = buildFlow({ entry: to(SipRouteKind.EXTENSION, 'e-left'), exts, groups: [], menus: [] });
    expect(left.entry).toEqual({ kind: 'missing' });
    expect(left.warningCount).toBe(1);
    const self = menu('self', 'Сам себя', [['1', to(SipRouteKind.MENU, 'self')]], to(SipRouteKind.MENU, 'self'));
    const g = group('loop', 'Петля', ['e-anna'], to(SipRouteKind.GROUP, 'loop'));
    const f = buildFlow({ entry: to(SipRouteKind.MENU, 'self'), exts, groups: [g], menus: [self] });
    const m = node(f.entry);
    if (m.kind !== 'menu') throw new Error();
    expect(m.keys[0]?.to).toMatchObject({ kind: 'ref', why: 'cycle', where: 'above' });
    expect(m.noInput).toMatchObject({ kind: 'ref', why: 'cycle' });
    const lg = node(buildFlow({ entry: to(SipRouteKind.GROUP, 'loop'), exts, groups: [g], menus: [] }).entry);
    if (lg.kind !== 'group') throw new Error();
    expect(lg.fallback?.to).toMatchObject({ kind: 'ref', id: 'loop', why: 'cycle' });
  });

  it('random graphs: never throws, every node expanded once, depth ≤ the limit', () => {
    let seed = 42;
    const rnd = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const kinds = [SipRouteKind.MENU, SipRouteKind.GROUP, SipRouteKind.EXTENSION, SipRouteKind.HANGUP, SipRouteKind.REPEAT, SipRouteKind.UNSPECIFIED];
    const target = (): SipRouteTarget => {
      const kind = kinds[rnd(kinds.length)] ?? SipRouteKind.HANGUP;
      const id = kind === SipRouteKind.MENU ? `m${rnd(7)}` : kind === SipRouteKind.GROUP ? `g${rnd(7)}` : ['e-anna', 'e-left', 'e-x'][rnd(3)] ?? '';
      return to(kind, id, rnd(10) === 0);
    };
    for (let round = 0; round < 300; round++) {
      const menus = Array.from({ length: 6 }, (_, i) => menu(`m${i}`, `M${i}`, Array.from({ length: rnd(5) }, (__, k) => [String(k + 1), target()] as [string, SipRouteTarget]), target(), rnd(2) === 0));
      const groups = Array.from({ length: 6 }, (_, i) => group(`g${i}`, `G${i}`, rnd(3) ? ['e-anna'] : [], rnd(2) ? target() : undefined));
      const f = buildFlow({ entry: target(), schedule: create(SipScheduleSchema, { enabled: rnd(2) === 0, offHours: target() }), exts, groups, menus });
      const seen: string[] = [];
      const walk = (l: FlowLink, depth: number): void => {
        if (l.kind !== 'node') return;
        expect(l.node.depth).toBe(depth);
        expect(depth).toBeLessThan(FLOW_MAX_DEPTH);
        seen.push(l.node.key);
        const kids = l.node.kind === 'menu' ? [...l.node.keys.map((k) => k.to), l.node.noInput] : l.node.fallback ? [l.node.fallback.to] : [];
        for (const k of kids) walk(k, depth + 1);
      };
      walk(f.entry, 0);
      expect(new Set(seen).size).toBe(seen.length);
      expect([...f.expanded].sort()).toEqual([...seen].sort());
    }
  });
});
