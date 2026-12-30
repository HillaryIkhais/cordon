#!/usr/bin/env python3
"""Generate conversational per-beat narration from demo/narration-script.md.

Uses Microsoft Edge neural TTS (`en-US-AvaNeural`) via the installed `edge_tts`
package — a natural, expressive speaking voice rather than a classic system
synthesizer. Verifies that every spoken beat fits its recorded screen window
from last-run.json so the final video never freezes on a held frame while
narration is still talking. Fails loudly if the neural voice is unavailable;
there is deliberately no robotic fallback.
"""
import asyncio
import json
import re
import subprocess
import sys
from pathlib import Path

import edge_tts

ROOT = Path(__file__).resolve().parent.parent
DEMO = ROOT / 'demo'
REC = DEMO / 'recording'
NARR = DEMO / 'narration'
SCRIPT = (DEMO / 'narration-script.md').read_text()
PRIMARY_TXT, SECONDARY_TXT = SCRIPT.split('## Secondary')
QUOTES = {'p' + k.zfill(2): v for k, v in re.findall(r'^### Beat (\d+) — [^\n]*\n"(.*)"', PRIMARY_TXT, re.M)}
QUOTES.update({'s' + k.zfill(2): v for k, v in re.findall(r'^### Beat S(\d+) — [^\n]*\n"(.*)"', SECONDARY_TXT, re.M)})
VOICE = 'en-US-AvaNeural'
RATE = '+20%'

run = json.loads((REC / 'last-run.json').read_text())
marks = {'START': 0.0}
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

duration = float(subprocess.check_output([
    '/opt/homebrew/bin/ffprobe', '-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1', run['videoPath'],
], text=True).strip())
marks['END'] = duration

WINDOWS = [
    ('p01', 'START', 'product-architecture'),
    ('p02', 'product-architecture', 'issue-mandate'),
    ('p03', 'mandate-issued', 'agent-proposal'),
    ('p04', 'issue-mandate', 'mandate-issued'),
    ('p05', 'agent-proposal', 'run-agent'),
    ('p06', 'run-agent', 'open-stellar-expert'),
    ('p07', 'open-stellar-expert', 'attack-suite'),
    ('p08', 'attack-suite', 'revoke'),
    ('p09', 'revoke', 'verify'),
    ('p10', 'verify', 'END'),
    ('s01', 'START', 'product-architecture'),
    ('s02', 'issue-mandate', 'mandate-issued'),
    ('s03', 'mandate-issued', 'agent-proposal'),
    ('s04', 'run-agent', 'open-stellar-expert'),
    ('s05', 'open-stellar-expert', 'attack-suite'),
    ('s06', 'revoke', 'verify'),
    ('s07', 'verify', 'END'),
]


async def synth(text: str, mp3: Path):
    last = None
    for attempt in range(4):
        try:
            comm = edge_tts.Communicate(text, VOICE, rate=RATE)
            await comm.save(str(mp3))
            return
        except Exception as exc:  # transient websocket/endpoint hiccup
            last = exc
    raise RuntimeError(f'Neural voice {VOICE} unavailable after 4 attempts: {last}')


async def main():
    NARR.mkdir(parents=True, exist_ok=True)
    report = []
    for bid, start_key, end_key in WINDOWS:
        text = QUOTES[bid]
        mp3 = NARR / f'{bid}.mp3'
        m4a = NARR / f'{bid}.m4a'
        await synth(text, mp3)
        adur = float(subprocess.check_output([
            '/opt/homebrew/bin/ffprobe', '-v', 'error', '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1', str(mp3),
        ], text=True).strip())
        subprocess.run([
            '/opt/homebrew/bin/ffmpeg', '-y', '-loglevel', 'error', '-i', str(mp3),
            '-af', 'loudnorm=I=-16:TP=-1.5:LRA=7',
            '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2', str(m4a),
        ], check=True)
        mp3.unlink()
        vdur = marks[end_key] - marks[start_key]
        pad = 0.4 if bid.startswith('s') else 0.9
        frozen_hold = max(0.0, adur + pad - vdur * 1.65)
        report.append({'beat': bid, 'screen': round(vdur, 2), 'audio': round(adur, 2), 'frozenHold': round(frozen_hold, 2)})
        print(f"{bid}: screen={vdur:.2f}s audio={adur:.2f}s frozenHold={frozen_hold:.2f}s {'OK' if frozen_hold == 0 else 'TOO LONG'}")

    (REC / 'voiceover-fit.json').write_text(json.dumps({'voice': VOICE, 'rate': RATE, 'beats': report}, indent=2))
    if any(b['frozenHold'] > 0 for b in report):
        sys.exit('Narration exceeds screen window on one or more beats; shorten the script.')


if __name__ == '__main__':
    asyncio.run(main())
