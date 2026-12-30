#!/usr/bin/env python3
"""Slice the single coherent live screen recording into beat clips and write manifest.json.

Cut boundaries are read from the exact timeline in demo/recording/last-run.json,
so a new recording never inherits stale cut times from an earlier session.
"""
import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REC = ROOT / 'demo' / 'recording'
NARR = ROOT / 'demo' / 'narration'
BEATS = REC / 'beats'
SCRIPT = (ROOT / 'demo' / 'narration-script.md').read_text()
PRIMARY_TXT, SECONDARY_TXT = SCRIPT.split('## Secondary')
QUOTES = {'p' + k.zfill(2): v for k, v in re.findall(r'^### Beat (\d+) — [^\n]*\n"(.*)"', PRIMARY_TXT, re.M)}
QUOTES.update({'s' + k.zfill(2): v for k, v in re.findall(r'^### Beat S(\d+) — [^\n]*\n"(.*)"', SECONDARY_TXT, re.M)})
BEATS.mkdir(parents=True, exist_ok=True)
FFMPEG = '/opt/homebrew/bin/ffmpeg'
FFPROBE = '/opt/homebrew/bin/ffprobe'

run = json.loads((REC / 'last-run.json').read_text())
video = Path(run['videoPath'])
if not video.is_absolute():
    video = ROOT / video
if not video.exists():
    raise SystemExit(f'Recording not found: {video}')

duration = float(subprocess.check_output([
    FFPROBE, '-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1', str(video),
], text=True).strip())

# Map mark prefixes to their recorded timestamps; "START" is always t=0.
marks = {'START': 0.0, 'END': duration}
for item in run['timeline']:
    name = item['name']
    if name.startswith('settled tx='):
        marks['settled'] = float(item['t'])
    elif name.startswith('lab:'):
        marks['labDone'] = float(item['t'])
    elif name.startswith('revoke:'):
        marks['revokeDone'] = float(item['t'])
    elif name.startswith('verify:'):
        marks['verifyDone'] = float(item['t'])
    else:
        marks[name] = float(item['t'])

# Chronological slices mapped to the exact timeline marks in last-run.json.
PRIMARY = [
    ('p01', 'p01', 'START', 'product-architecture'),
    ('p02', 'p02', 'product-architecture', 'issue-mandate'),
    ('p03', 'p04', 'issue-mandate', 'mandate-issued'),
    ('p04', 'p03', 'mandate-issued', 'agent-proposal'),
    ('p05', 'p05', 'agent-proposal', 'run-agent'),
    ('p06', 'p06', 'run-agent', 'open-stellar-expert'),
    ('p07', 'p07', 'open-stellar-expert', 'attack-suite'),
    ('p08', 'p08', 'attack-suite', 'revoke'),
    ('p09', 'p09', 'revoke', 'verify'),
    ('p10', 'p10', 'verify', 'END'),
]

STELLAR = [
    ('s01', 's01', 'START', 'product-architecture'),
    ('s02', 's02', 'issue-mandate', 'mandate-issued'),
    ('s03', 's03', 'mandate-issued', 'agent-proposal'),
    ('s04', 's04', 'run-agent', 'open-stellar-expert'),
    ('s05', 's05', 'open-stellar-expert', 'attack-suite'),
    ('s06', 's06', 'revoke', 'verify'),
    ('s07', 's07', 'verify', 'END'),
]

def bounds(start_key, end_key):
    if start_key not in marks or end_key not in marks:
        raise SystemExit(f'Missing timeline mark: {start_key} or {end_key}')
    a, b = marks[start_key], min(marks[end_key], duration)
    if b <= a:
        raise SystemExit(f'Invalid cut window {start_key} -> {end_key}: {a} -> {b}')
    return a, b

beats = []
for bid, narration_id, start_key, end_key in PRIMARY + STELLAR:
    start, end = bounds(start_key, end_key)
    out = BEATS / f'{bid}.mp4'
    subprocess.run([
        FFMPEG, '-y', '-loglevel', 'error', '-ss', f'{start:.3f}', '-i', str(video),
        '-t', f'{end - start:.3f}', '-vf', 'fps=25,format=yuv420p',
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-an', str(out),
    ], check=True)
    beats.append({
        'id': bid,
        'video': str(out),
        'narration': str(NARR / f'{narration_id}.m4a'),
        'text': QUOTES[narration_id],
        'tailPad': 0.4 if bid.startswith('s') else 0.9,
    })

manifest = {
    'sourceRecording': str(video),
    'mandateId': run['mandateId'],
    'txHash': run['txHash'],
    'ledger': run['ledger'],
    'timeline': run['timeline'],
    'beats': beats,
    'cuts': [
        {'name': 'cordon-demo-technical', 'beats': [b[0] for b in PRIMARY]},
        {'name': 'cordon-demo-stellar', 'beats': [b[0] for b in STELLAR]},
    ],
}
(REC / 'manifest.json').write_text(json.dumps(manifest, indent=2))
print('WROTE manifest.json with', len(beats), 'beats and', len(manifest['cuts']), 'cuts')
