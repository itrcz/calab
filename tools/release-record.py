#!/usr/bin/env python3
"""Record one deployment as a board release, so its tasks go Deployed (CBF-247, ADR-0109).

    tools/release-record.py <commit> [version] [--board CBF] [--environment prod]
                            [--from <ref>] [--dry-run] [--env-file .env]

Env:
  CALAB_RELEASE_BOT_TOKEN  bot token (required unless --dry-run); sent only as `Authorization: Bearer`
  CALAB_API_URL            default https://app.calab.io

Posts POST {CALAB_API_URL}/api/boards/{id}/releases (boards/releases.go): the deployed sha, the
commits since the previous release of the board (full SHAs, the server matches them against tasks'
Git links) and the task keys named by those commits. The server is idempotent by (environment,
sha): a re-run answers `created: false` and changes nothing. The `release` trigger of the board's
automations then moves the tasks (e.g. «вошла в релиз prod → Deployed», CBF-246).

The range start: `--from`, else the sha of the board's latest release in the same environment
(GET .../releases), else the previous `v*` tag of the local git. The bot needs EDIT_TASKS on the
board (the owner grants it once); without the token the `record` step of infra/docker/release.sh
skips itself, exactly like `announce`.
Python 3 stdlib only.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request

DEFAULT_API = "https://app.calab.io"
MAX_COMMITS = 5000  # boards/releases.go MaxReleaseCommits
MAX_KEYS = 500      # MaxReleaseKeys
KEY_RE = re.compile(r"\b([A-Z][A-Z0-9]{1,5}-\d{1,9})\b")
REPO_URL = "https://github.com/itrcz/calab"


class RecordError(Exception):
    pass


def git(*args: str) -> str:
    p = subprocess.run(["git", *args], capture_output=True, text=True)
    if p.returncode != 0:
        raise RecordError(f"git {' '.join(args)}: {p.stderr.strip()}")
    return p.stdout


def env_file(path: str) -> None:
    """CALAB_RELEASE_BOT_TOKEN / CALAB_API_URL from the owner's .env (never printed)."""
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                m = re.match(r"^(CALAB_RELEASE_BOT_TOKEN|CALAB_API_URL)=[\"']?([^\"'\n]*)[\"']?$", line.strip())
                if m and not os.environ.get(m.group(1)):
                    os.environ[m.group(1)] = m.group(2)
    except FileNotFoundError:
        pass


def api(method: str, url: str, token: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        raise RecordError(f"{method} {url}: HTTP {e.code} {detail}") from None


def board_id(token: str, base: str, key_or_id: str) -> tuple[str, str]:
    """(board id, board key) by uuid or by key (searched across the bot's workspaces)."""
    if re.fullmatch(r"[0-9a-f-]{36}", key_or_id):
        return key_or_id, key_or_id
    for ws in api("GET", f"{base}/api/workspaces", token).get("workspaces", []):
        wid = ws.get("id", "")
        for b in api("GET", f"{base}/api/workspaces/{wid}/boards", token).get("boards", []):
            if b.get("key") == key_or_id:
                return b["id"], b["key"]
    raise RecordError(f"board {key_or_id} not found in the bot's workspaces")


def last_release_sha(token: str, base: str, bid: str, env: str) -> str | None:
    """The sha of the board's latest release in this environment (the range start)."""
    rels = api("GET", f"{base}/api/boards/{bid}/releases?environment={env}&limit=1", token)
    items = rels.get("releases") or rels.get("items") or []
    for r in items:
        sha = r.get("sha") or ""
        # Only a sha the local git knows bounds the range; a foreign one falls back to the tag.
        if sha and subprocess.run(["git", "cat-file", "-e", f"{sha}^{{commit}}"], capture_output=True).returncode == 0:
            return sha
    return None


def prev_tag(before: str) -> str | None:
    """The closest v* tag before <before> (the fallback range start)."""
    out = git("describe", "--abbrev=0", "--tags", f"{before}^").strip()
    return out or None


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("commit", help="the deployed commit (any git ref)")
    ap.add_argument("version", nargs="?", default="", help="the release name (default: sha[:7])")
    ap.add_argument("--board", default="CBF", help="board key or id (default CBF)")
    ap.add_argument("--environment", default="prod", help="default prod")
    ap.add_argument("--from", dest="start", default="", help="range start ref (default: the board's last release)")
    ap.add_argument("--dry-run", action="store_true", help="print the payload, post nothing")
    ap.add_argument("--env-file", default=".env", help="a file with CALAB_RELEASE_BOT_TOKEN (never printed)")
    a = ap.parse_args()

    env_file(a.env_file)
    base = os.environ.get("CALAB_API_URL", DEFAULT_API).rstrip("/")
    token = os.environ.get("CALAB_RELEASE_BOT_TOKEN", "")

    sha = git("rev-parse", f"{a.commit}^{{commit}}").strip()
    bid, bkey = (board_id(token, base, a.board) if token else (a.board, a.board))
    start = a.start
    if not start and token:
        start = last_release_sha(token, base, bid, a.environment) or ""
    if not start:
        start = prev_tag(sha) or ""
    end_ref = f"{start}..{sha}" if start else sha
    log = git("log", "--format=%H%x01%s%x01%b%x02", end_ref).split("\x02")
    commits: list[str] = []
    keys: dict[str, None] = {}
    for entry in log:
        parts = [p.strip() for p in entry.strip("\n\x01").split("\x01")]
        if not parts or not parts[0]:
            continue
        commits.append(parts[0])
        for m in KEY_RE.findall(" ".join(parts[1:])):
            if m.upper().startswith(f"{bkey.upper()}-"):
                keys[m.upper()] = None
    commits = commits[:MAX_COMMITS]
    task_keys = list(keys)[:MAX_KEYS]

    payload = {
        "name": a.version or sha[:7],
        "sha": sha,
        "commits": commits,
        "url": f"{REPO_URL}/releases/tag/v{a.version}" if a.version else "",
        "environment": a.environment,
        "task_keys": task_keys,
    }
    if a.dry_run or not token:
        print(f"dry-run {bkey} {end_ref}: {len(commits)} commits, tasks {', '.join(task_keys) or '(none)'}")
        if not a.dry_run:
            print("no CALAB_RELEASE_BOT_TOKEN: nothing recorded")
        return 0

    r = api("POST", f"{base}/api/boards/{bid}/releases", token, payload)
    added = r.get("added_keys") or []
    unknown = r.get("unknown_keys") or []
    state = "created" if r.get("created") else "already recorded (idempotent)"
    print(f"{bkey} release {payload['name']} ({a.environment}): {state}; entered {len(added)} task(s)"
          + (f": {', '.join(added)}" if added else "")
          + (f"; unknown keys: {', '.join(unknown)}" if unknown else "")
          + ("; TRUNCATED (500+ tasks): run again from this sha" if r.get("truncated") else ""))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except RecordError as e:
        print(f"release-record: {e}", file=sys.stderr)
        sys.exit(1)
