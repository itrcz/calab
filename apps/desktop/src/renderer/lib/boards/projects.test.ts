import { create } from '@bufbuild/protobuf';
import { BoardProjectProgressSchema, BoardProjectSchema, BoardProjectStatus } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { datesValid, projectClosed, projectProgress, projectStatusLabel, sortedProjects, withDetails } from './projects';

const progress = (backlog: number, unstarted: number, started: number, completed: number, cancelled: number) =>
  create(BoardProjectProgressSchema, { backlog, unstarted, started, completed, cancelled });

describe('projectProgress', () => {
  it('completed / (all − cancelled)', () => {
    expect(projectProgress(progress(1, 2, 3, 4, 5))).toEqual({ done: 4, total: 10, percent: 40 });
  });
  it('rounds down: 100 % only when everything counted is done', () => {
    expect(projectProgress(progress(0, 0, 1, 199, 0)).percent).toBe(99);
    expect(projectProgress(progress(0, 0, 0, 3, 2))).toEqual({ done: 3, total: 3, percent: 100 });
  });
  it('no tasks or only cancelled ones: 0 of 0, 0 %', () => {
    expect(projectProgress(progress(0, 0, 0, 0, 0))).toEqual({ done: 0, total: 0, percent: 0 });
    expect(projectProgress(progress(0, 0, 0, 0, 7))).toEqual({ done: 0, total: 0, percent: 0 });
    expect(projectProgress(undefined)).toEqual({ done: 0, total: 0, percent: 0 });
  });
});

describe('project statuses', () => {
  it('labels, UNSPECIFIED reads as backlog', () => {
    expect(projectStatusLabel(BoardProjectStatus.STARTED)).toBe('projects.status.started');
    expect(projectStatusLabel(BoardProjectStatus.UNSPECIFIED)).toBe('projects.status.backlog');
  });
  it('closed = completed / cancelled', () => {
    expect(projectClosed(BoardProjectStatus.COMPLETED)).toBe(true);
    expect(projectClosed(BoardProjectStatus.CANCELLED)).toBe(true);
    expect(projectClosed(BoardProjectStatus.STARTED)).toBe(false);
  });
});

describe('datesValid', () => {
  it('optional dates; target not before start', () => {
    expect(datesValid('', '')).toBe(true);
    expect(datesValid('2026-01-10', '')).toBe(true);
    expect(datesValid('', '2026-01-10')).toBe(true);
    expect(datesValid('2026-01-10', '2026-01-10')).toBe(true);
    expect(datesValid('2026-01-10', '2026-01-09')).toBe(false);
  });
});

describe('withDetails', () => {
  const live = [
    create(BoardProjectSchema, { id: 'b', name: 'Бета', position: 1 }),
    create(BoardProjectSchema, { id: 'a', name: 'Альфа (новое имя)', position: 0 }),
    create(BoardProjectSchema, { id: 'c', name: 'Новый', position: 2 }),
  ];
  const details = [create(BoardProjectSchema, { id: 'a', name: 'Альфа', description: 'Описание', position: 0, progress: progress(1, 0, 0, 1, 0) })];
  it('the live list by position, description and progress of the GET by id', () => {
    const rows = withDetails(live, details);
    expect(rows.map((p) => p.id)).toEqual(['a', 'b', 'c']);
    expect(rows[0]?.name).toBe('Альфа (новое имя)');
    expect(rows[0]?.description).toBe('Описание');
    expect(projectProgress(rows[0]?.progress).percent).toBe(50);
    expect(rows[2]?.progress).toBeUndefined();
  });
  it('a project deleted since the GET is gone; no GET yet — the live list', () => {
    expect(withDetails(live.slice(0, 1), details).map((p) => p.id)).toEqual(['b']);
    expect(withDetails(live, null).map((p) => p.id)).toEqual(['a', 'b', 'c']);
    expect(sortedProjects(undefined)).toEqual([]);
  });
});
