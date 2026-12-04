#!/usr/bin/env python3
"""Recognize the recorder prototype's phrases (ADR-0181 stage 1) to look at the model on short
phrases of one author: every <ts>.ogg in the spool without a <ts>.txt goes to an
OpenAI-compatible POST {CRR_ASR_URL}/v1/audio/transcriptions (Ogg/Opus, language=ru) and the
text lands next to it as <ts>.txt (+ <ts>.asr.json: model, seconds, suspect flag).

Usage: CRR_ASR_URL=https://... CRR_ASR_API_KEY=... python3 tools/crr-proto-asr.py SPOOL_DIR
         [--model NAME] [--limit N] [--force] [--dry-run]
  CRR_ASR_MODEL  the model name (default parakeet-tdt-0.6b-v3), --model overrides.
  --force        recognize again phrases that already have a .txt.
  --dry-run      list what would be sent, send nothing (no key needed).

The key is read only from the environment and is never printed. Nothing is sent without it.
A phrase is marked suspect (ADR-0181 §5.1 (a)) when the text has Ukrainian letters (і ї є ґ)
or almost no Cyrillic among letters.
"""
import argparse
import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.request
import uuid

UKRAINIAN = set('іїєґІЇЄҐ')


def suspect(text):
    letters = [c for c in text if c.isalpha()]
    if not letters:
        return False
    if any(c in UKRAINIAN for c in letters):
        return True
    cyr = sum(1 for c in letters if 'Ѐ' <= c <= 'ӿ')
    return cyr / len(letters) < 0.3


def multipart(fields, file_name, file_bytes):
    boundary = uuid.uuid4().hex
    out = bytearray()
    for k, v in fields.items():
        out += f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
    out += (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{file_name}"\r\n'
            'Content-Type: audio/ogg\r\n\r\n').encode()
    out += file_bytes + f'\r\n--{boundary}--\r\n'.encode()
    return bytes(out), f'multipart/form-data; boundary={boundary}'


def recognize(url, key, model, path):
    body, ctype = multipart({'model': model, 'language': 'ru', 'response_format': 'json'}, path.name, path.read_bytes())
    req = urllib.request.Request(url.rstrip('/') + '/v1/audio/transcriptions', data=body, method='POST',
                                 headers={'Content-Type': ctype, 'Authorization': f'Bearer {key}'})
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read().decode()).get('text', '').strip()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('spool')
    ap.add_argument('--model', default=os.environ.get('CRR_ASR_MODEL') or 'parakeet-tdt-0.6b-v3')
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--force', action='store_true')
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()
    url, key = os.environ.get('CRR_ASR_URL', ''), os.environ.get('CRR_ASR_API_KEY', '')
    if not a.dry_run and (not url or not key):
        sys.exit('CRR_ASR_URL and CRR_ASR_API_KEY must be set in the environment (or use --dry-run)')
    todo = [p for p in sorted(pathlib.Path(a.spool).rglob('*.ogg'))
            if a.force or not p.with_suffix('.txt').exists()]
    if a.limit:
        todo = todo[:a.limit]
    done = failed = flagged = 0
    audio_s = wall_s = 0.0
    for p in todo:
        meta = {}
        try:
            meta = json.loads(p.with_suffix('.json').read_text())
        except (OSError, ValueError):
            pass
        dur = meta.get('duration_ms', 0) / 1000
        if a.dry_run:
            print(f'{p}  {dur:.1f} s')
            continue
        t0 = time.monotonic()
        try:
            text = recognize(url, key, a.model, p)
        except (urllib.error.URLError, OSError, ValueError) as e:
            code = getattr(e, 'code', '')
            print(f'FAIL {p}: {type(e).__name__} {code}', file=sys.stderr)
            failed += 1
            continue
        el = time.monotonic() - t0
        sus = suspect(text)
        p.with_suffix('.txt').write_text(text + '\n', encoding='utf-8')
        p.with_suffix('.asr.json').write_text(json.dumps(
            {'model': a.model, 'seconds': round(el, 3), 'audio_seconds': dur, 'suspect': sus}, ensure_ascii=False) + '\n')
        done += 1
        flagged += sus
        audio_s += dur
        wall_s += el
        print(f'{"?" if sus else " "} {dur:5.1f}s {meta.get("name", "")}: {text}')
    if not a.dry_run:
        rtf = f', {audio_s / wall_s:.1f}x real time' if wall_s else ''
        print(f'\n{done} recognized, {failed} failed, {flagged} suspect; {audio_s:.0f} s of audio{rtf}', file=sys.stderr)
    else:
        print(f'\n{len(todo)} phrases would be sent', file=sys.stderr)


if __name__ == '__main__':
    main()
