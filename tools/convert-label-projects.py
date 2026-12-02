#!/usr/bin/env python3
"""Turn tasks that stand for projects into board projects (ADR-0175 §7).

A Linear import made each Linear project a plain task with a marker label (and «project»
statuses) and put the project's issues under it as subtasks. This script finds the board's
tasks with that label and calls POST /api/tasks/{id}/convert-to-project for each: a project of
the board is created from the task (name, description, lead, dates, status by the task's status
type, or --status-map), its subtasks move into the project and the task is archived.

Dry run by default: it prints what it would convert. --apply converts.
The token needs MANAGE_BOARD on the board (a person's token or a bot with that board right).

Usage:
  CALAB_URL=https://app.calab.io CALAB_TOKEN=… \\
    python3 tools/convert-label-projects.py --board DEV --label "Проект Linear" [--apply]
  --workspace ID   when the board key repeats across workspaces
  --status-map     "Статус задачи=planned,Другой=completed": a project status by the task's
                   status name (backlog|planned|in_progress|completed|cancelled); the rest by type

After it: remove the marker label and the «project» statuses from the board by hand (their
tasks are archived; deleting a status moves its tasks into another one).
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

STATUSES = {'backlog': 'BOARD_PROJECT_STATUS_BACKLOG', 'planned': 'BOARD_PROJECT_STATUS_PLANNED',
            'in_progress': 'BOARD_PROJECT_STATUS_STARTED', 'completed': 'BOARD_PROJECT_STATUS_COMPLETED',
            'cancelled': 'BOARD_PROJECT_STATUS_CANCELLED'}


class Api:
    def __init__(self, base, token):
        self.base, self.token = base.rstrip('/'), token

    def call(self, method, path, query=None, body=None):
        url = self.base + path + ('?' + urllib.parse.urlencode(query) if query else '')
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method, headers={
            'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:  # noqa: S310 (the operator's own server)
                return json.load(r)
        except urllib.error.HTTPError as e:
            raise SystemExit(f'{method} {path}: {e.code} {e.read().decode(errors="replace")}') from None


def find_board(api, key, ws):
    wss = [ws] if ws else [w['id'] for w in api.call('GET', '/api/workspaces').get('workspaces', [])]
    found = []
    for w in wss:
        for b in api.call('GET', f'/api/workspaces/{w}/boards').get('boards', []):
            if b.get('id') == key or b.get('key', '').upper() == key.upper():
                found.append(b)
    if len(found) != 1:
        raise SystemExit(f'board {key!r}: found {len(found)} (give --workspace)')
    return api.call('GET', f'/api/boards/{found[0]["id"]}')['board']


def labelled_tasks(api, board, label_id):
    cond = {'conditions': [{'field': 'TASK_FIELD_LABEL', 'op': 'TASK_OP_ANY_OF', 'values': [label_id]}]}
    out, cursor = [], ''
    while True:
        q = {'filter': json.dumps(cond)}
        if cursor:
            q['cursor'] = cursor
        r = api.call('GET', f'/api/boards/{board["id"]}/tasks', q)
        out += r.get('tasks', [])
        cursor = r.get('nextCursor', '')
        if not cursor:
            return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--board', required=True)
    ap.add_argument('--label', required=True)
    ap.add_argument('--workspace', default='')
    ap.add_argument('--status-map', default='')
    ap.add_argument('--apply', action='store_true')
    a = ap.parse_args()
    base, token = os.environ.get('CALAB_URL', ''), os.environ.get('CALAB_TOKEN', '')
    if not base or not token:
        raise SystemExit('set CALAB_URL and CALAB_TOKEN')
    smap = {}
    for pair in filter(None, (p.strip() for p in a.status_map.split(','))):
        name, _, st = pair.rpartition('=')
        if st not in STATUSES:
            raise SystemExit(f'--status-map: {st!r} is not one of {", ".join(STATUSES)}')
        smap[name.strip().lower()] = STATUSES[st]

    api = Api(base, token)
    board = find_board(api, a.board, a.workspace)
    label = next((x for x in board.get('labels', []) if x['name'].lower() == a.label.lower()), None)
    if not label:
        raise SystemExit(f'no label {a.label!r} on {board["key"]}')
    statuses = {s['id']: s['name'] for s in board.get('statuses', [])}
    tasks = [t for t in labelled_tasks(api, board, label['id']) if not t.get('parentId')]
    print(f'{board["key"]}: {len(tasks)} tasks labelled {label["name"]!r}' + ('' if a.apply else ' (dry run, --apply to convert)'))
    total = 0
    for t in sorted(tasks, key=lambda x: x.get('number', 0)):
        status = smap.get(statuses.get(t.get('statusId'), '').lower(), '')
        line = f'  {t["key"]:<10} {t["title"][:60]:<60} subtasks {t.get("subtaskCount", 0):>4}  status {statuses.get(t.get("statusId"), "?")}'
        if not a.apply:
            print(line + (f' → {status}' if status else ''))
            continue
        body = {'status': status} if status else {}
        r = api.call('POST', f'/api/tasks/{t["id"]}/convert-to-project', body=body)
        moved = r.get('moved', 0)
        total += moved
        print(line + f' → project {r["project"]["name"]!r}, moved {moved}')
    if a.apply:
        print(f'done: {len(tasks)} projects, {total} tasks moved')


if __name__ == '__main__':
    sys.exit(main())
