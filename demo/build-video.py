#!/usr/bin/env python3
"""Assemble genuine Playwright screen recordings + natural narration + accurate SRT captions.

Reads demo/recording/manifest.json produced by demo/record-final.mjs and builds:
  - demo/cordon-demo-technical.mp4  (full Zyrelyx walkthrough)
  - demo/cordon-demo-stellar.mp4    (Stellar-focused cut from the same session)
Both cuts share the same recorded testnet session; no static slides or fake footage.
"""
import json
import os
import subprocess
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
REC = ROOT / 'demo' / 'recording'
OUT = ROOT / 'demo'
FFMPEG = '/opt/homebrew/bin/ffmpeg'
FFPROBE = '/opt/homebrew/bin/ffprobe'
if not Path(FFMPEG).exists():
    FFMPEG = 'ffmpeg'
if not Path(FFPROBE).exists():
    FFPROBE = 'ffprobe'

W, H, FPS = 1920, 1080, 30
VIDEO_BITRATE = '14M'
AUDIO_BITRATE = '192k'


def run(cmd, **kw):
    subprocess.run(cmd, check=True, **kw)


def probe_duration(path: Path) -> float:
    out = subprocess.check_output([
        FFPROBE, '-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1', str(path),
    ], text=True).strip()
    return float(out)


def wrap(text: str, limit: int = 82):
    words, lines, cur = text.split(), [], ''
    for w in words:
        if cur and len(cur) + 1 + len(w) > limit:
            lines.append(cur)
            cur = w
        else:
            cur = (cur + ' ' + w).strip()
    if cur:
        lines.append(cur)
    return lines


def srt_time(sec: float) -> str:
    ms = max(0, int(round(sec * 1000)))
    h, rem = divmod(ms, 3_600_000)
    m, rem = divmod(rem, 60_000)
    s, ms = divmod(rem, 1000)
    return f'{h:02d}:{m:02d}:{s:02d},{ms:03d}'


def font(size):
    for p in ('/System/Library/Fonts/SFNSDisplay.ttf', '/System/Library/Fonts/Helvetica.ttc'):
        if Path(p).exists():
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def caption_png(lines, path: Path):
    """Render an accurate burned-in caption card (no libass dependency in ffmpeg)."""
    size = 30
    f = font(size)
    probe = ImageDraw.Draw(Image.new('RGB', (10, 10)))
    widths = [probe.textbbox((0, 0), ln, font=f)[2] for ln in lines]
    text_w = max(widths) if widths else 0
    pad_x, pad_y, line_h = 30, 18, 40
    box_w = min(W - 120, text_w + 2 * pad_x)
    box_h = len(lines) * line_h + 2 * pad_y
    img = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    x0 = (W - box_w) // 2
    y0 = H - box_h - 42
    draw.rectangle((x0, y0, x0 + box_w, y0 + box_h), fill=(10, 12, 11, 220),
                   outline=(200, 255, 0, 180), width=2)
    for i, ln in enumerate(lines):
        tw = probe.textbbox((0, 0), ln, font=f)[2]
        draw.text(((W - tw) // 2, y0 + pad_y + i * line_h), ln, font=f, fill=(243, 240, 228, 255))
    img.save(path)
    return path


def make_srt(beats, path: Path):
    entries, offset = [], 0.0
    for b in beats:
        start = offset + float(b['audioOffset'])
        end = start + float(b['narrationDuration'])
        entries.append(f"{len(entries) + 1}\n{srt_time(start)} --> {srt_time(end)}\n" + '\n'.join(wrap(b['text'])) + '\n')
        offset += float(b['duration'])
    path.write_text('\n'.join(entries), encoding='utf-8')


def prepare_beat(beat, idx):
    """Normalise beat video to 1920x1080@30 H.264 and pad narration to beat length."""
    video = Path(beat['video'])
    narration = Path(beat['narration'])
    if not video.exists() or not narration.exists():
        raise FileNotFoundError(f'Missing recording asset for beat {beat["id"]}: {video} / {narration}')

    vdur = probe_duration(video)
    adur = probe_duration(narration)
    min_screen = float(beat.get('minScreenSeconds', 0))
    # Prefer real continuous motion over frozen frames: stretch video smoothly
    # with setpts (capped) when narration is longer than the screen clip, and
    # pad only the small remainder with the last frame.
    target = max(adur + float(beat.get('tailPad', 0.9)), min_screen)
    max_speed = float(beat.get('maxSpeed', 1.65))
    speed = min(max(target / max(vdur, 0.001), 1.0), max_speed)
    beat_dur = max(vdur * speed, target)
    hold = max(0.0, beat_dur - vdur * speed)
    beat['duration'] = round(beat_dur, 3)
    beat['narrationDuration'] = round(adur, 3)
    beat['audioOffset'] = 0.35
    beat['speedFactor'] = round(speed, 4)
    beat['holdSeconds'] = round(hold, 3)

    norm_audio = REC / 'norm' / f'{beat["id"]}-norm.wav'
    norm_audio.parent.mkdir(parents=True, exist_ok=True)
    run([FFMPEG, '-y', '-loglevel', 'error', '-i', str(narration),
         '-af', 'loudnorm=I=-16:TP=-1.5:LRA=7', '-ar', '48000', '-ac', '2', str(norm_audio)])

    beat_audio = REC / 'norm' / f'{beat["id"]}-beat.wav'
    run([FFMPEG, '-y', '-loglevel', 'error', '-i', str(norm_audio),
         '-af', f'adelay={int(beat["audioOffset"] * 1000)}|{int(beat["audioOffset"] * 1000)},'
                f'apad=whole_dur={beat_dur:.3f},atrim=duration={beat_dur:.3f}',
         '-ar', '48000', '-ac', '2', str(beat_audio)])

    beat_video = REC / 'norm' / f'{beat["id"]}-video.mp4'
    # setpts stretches real screen motion smoothly to cover the spoken beat;
    # tpad only guards against tiny rounding differences.
    speed = float(beat.get('speedFactor', 1.0))
    run([FFMPEG, '-y', '-loglevel', 'error', '-i', str(video),
         '-vf', f'setpts=PTS*{speed:.4f},'
                f'scale={W}:{H}:force_original_aspect_ratio=decrease,'
                f'pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=0x0d0f0e,'
                f'fps={FPS},tpad=stop_mode=clone:stop_duration={float(beat.get("holdSeconds", 0)) + 0.5:.3f},'
                f'trim=duration={beat_dur:.3f},format=yuv420p',
         '-c:v', 'libx264', '-preset', 'medium', '-b:v', VIDEO_BITRATE,
         '-pix_fmt', 'yuv420p', '-an', str(beat_video)])
    beat['normVideo'] = str(beat_video)
    beat['normAudio'] = str(beat_audio)
    return beat


def build_cut(name: str, beat_ids, all_beats):
    beats = [dict(b) for bid in beat_ids for b in all_beats if b['id'] == bid]
    missing = set(beat_ids) - {b['id'] for b in beats}
    if missing:
        raise SystemExit(f'Cut {name} references missing beats: {sorted(missing)}')

    tmp = REC / 'norm' / f'{name}'
    tmp.mkdir(parents=True, exist_ok=True)
    vlist = tmp / 'video.txt'
    alist = tmp / 'audio.txt'
    vlist.write_text(''.join(f"file '{b['normVideo']}'\n" for b in beats))
    alist.write_text(''.join(f"file '{b['normAudio']}'\n" for b in beats))

    raw = tmp / f'{name}-raw.mp4'
    run([FFMPEG, '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', str(vlist),
         '-f', 'concat', '-safe', '0', '-i', str(alist),
         '-c:v', 'copy', '-c:a', 'aac', '-b:a', AUDIO_BITRATE, '-ar', '48000',
         '-movflags', '+faststart', str(raw)])

    srt = OUT / f'{name}.srt'
    make_srt(beats, srt)

    # Burn caption PNGs at exact beat-relative narration windows.
    filters, inputs = [], ['-i', str(raw)]
    offset = 0.0
    for i, b in enumerate(beats):
        png = caption_png(wrap(b['text'], 74), tmp / f'caption-{i}.png')
        inputs += ['-loop', '1', '-t', f"{float(b['duration']):.3f}", '-i', str(png)]
        start = offset + float(b['audioOffset'])
        end = start + float(b['narrationDuration'])
        base = '0:v' if i == 0 else f'v{i}'
        filters.append(f"[{i + 1}:v]format=rgba[c{i}];"
                       f"[{base}][c{i}]overlay=0:0:enable='between(t,{start:.3f},{end:.3f})'[v{i + 1}]")
        offset += float(b['duration'])
    chain = ';'.join(filters)
    final = OUT / f'{name}.mp4'
    run([FFMPEG, '-y', '-loglevel', 'error', *inputs,
         '-filter_complex', f"{chain};[v{len(beats)}]format=yuv420p[vout]",
         '-map', '[vout]', '-map', '0:a',
         '-c:v', 'libx264', '-preset', 'medium', '-b:v', VIDEO_BITRATE,
         '-pix_fmt', 'yuv420p', '-r', str(FPS),
         '-c:a', 'copy', '-movflags', '+faststart', str(final)])
    print(f'BUILT {final} duration={probe_duration(final):.2f}s captions={srt}')


def main():
    manifest = json.loads((REC / 'manifest.json').read_text())
    beats = []
    for b in manifest['beats']:
        beats.append(prepare_beat(b, len(beats)))
        print(f"  beat {b['id']}: video={float(b['duration']):.2f}s narration={float(b['narrationDuration']):.2f}s")

    for cut in manifest['cuts']:
        build_cut(cut['name'], cut['beats'], beats)


if __name__ == '__main__':
    main()
