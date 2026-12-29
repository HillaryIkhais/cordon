#!/usr/bin/env python3
"""Slice the single coherent live screen recording into beat clips and write manifest.json."""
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

run = json.loads((REC / 'last-run.json').read_text())
video = Path(run['videoPath'])
if not video.is_absolute():
    video = ROOT / video
if not video.exists():
    raise SystemExit(f'Recording not found: {video}')

# Chronological slices mapped to the exact timeline in last-run.json.
PRIMARY = [
    ('p01', 'p01', 0.00, 9.84),
    ('p02', 'p02', 9.84, 14.61),
    ('p03', 'p04', 14.61, 26.16),
    ('p04', 'p03', 26.16, 33.01),
    ('p05', 'p05', 33.01, 59.36),
    ('p06', 'p06', 59.36, 72.72),
    ('p07', 'p07', 72.72, 88.34),
    ('p08', 'p08', 88.34, 102.09),
    ('p09', 'p09', 102.09, 117.55),
    ('p10', 'p10', 117.55, 129.11),
]

STELLAR = [
    ('s01', 's01', 0.00, 9.84),
    ('s02', 's02', 14.61, 26.16),
    ('s03', 's03', 26.16, 33.01),
    ('s04', 's04', 59.36, 72.72),
    ('s05', 's05', 72.72, 88.34),
    ('s06', 's06', 110.45, 121.93),
    ('s07', 's07', 121.93, 129.11),
]

beats = []
for bid, narration_id, start, end in PRIMARY + STELLAR:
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
