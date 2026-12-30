#!/usr/bin/env python3
"""Assemble genuine Playwright screen recordings + neural narration + kinetic captions.

Reads demo/recording/manifest.json produced by demo/record-final.mjs and builds:
  - demo/cordon-demo-technical.mp4  (full Zyrelyx walkthrough)
  - demo/cordon-demo-stellar.mp4    (Stellar-focused cut from the same session)

Captions are not plain subtitles: a neo-brutalist lower-third rendered per frame
with beat-index stickers, phrase-by-phrase stencil cards, a sweeping highlighter
over the active word, hard offset shadows, hazard tape and a live progress rail.
Both cuts share the same recorded testnet session; no static slides or fake footage.
"""
import json
import math
import subprocess
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
REC = ROOT / 'demo' / 'recording'
OUT = ROOT / 'demo'
FONTS = OUT / 'fonts'
FFMPEG = '/opt/homebrew/bin/ffmpeg'
FFPROBE = '/opt/homebrew/bin/ffprobe'
if not Path(FFMPEG).exists():
    FFMPEG = 'ffmpeg'
if not Path(FFPROBE).exists():
    FFPROBE = 'ffprobe'

W, H, FPS = 1920, 1080, 30
STRIP_W, STRIP_H, STRIP_Y = 1920, 260, 820
VIDEO_BITRATE = '14M'
AUDIO_BITRATE = '192k'

INK = (11, 11, 12, 255)
BONE = (244, 241, 231, 255)
SUN = (255, 233, 59, 255)
VOLT = (76, 107, 255, 255)
HOT = (255, 91, 31, 255)
PULSE = (255, 47, 135, 255)
MUTED = (139, 146, 142, 255)
ACCENTS = [HOT, VOLT, SUN, PULSE, SUN, VOLT, PULSE, HOT, SUN, VOLT]

BEAT_TAGS = {
    'p01': '01 / THE THREAT · AI AGENT SECURITY',
    'p02': '02 / THE FIX · PRE-AUTHORIZED ENVELOPES',
    'p03': '03 / ARCHITECTURE · POLICY BEYOND THE MODEL',
    'p04': '04 / ISSUE · SIGNED SPENDING WINDOW',
    'p05': '05 / PROPOSE ONLY · REAL TOOL CALLS',
    'p06': '06 / SETTLE · LIVE LEDGER + PROVIDER DELIVERY',
    'p07': '07 / INSPECT · PUBLIC ON-CHAIN RECORD',
    'p08': '08 / ATTACK SUITE · 12 BLOCKED, 1 HONEST SKIP',
    'p09': '09 / REVOKE · ONE TRANSACTION KILLS THE WINDOW',
    'p10': '10 / VERIFY · KEYLESS, BOUNDED SPEND',
    's01': 'S1 / THE THREAT · NO AGENT SIGNING IDENTITY',
    's02': 'S2 / ISSUE · COMMITMENT IN EVERY ENVELOPE',
    's03': 'S3 / SEQUENCE FENCE · ALL OR NOTHING',
    's04': 'S4 / SETTLE · REAL PAYMENT + SIGNED DELIVERY',
    's05': 'S5 / INSPECT · LEDGER FACTS VS MANDATE',
    's06': 'S6 / REVOKE · tx_bad_seq ENFORCED ON-CHAIN',
    's07': 'S7 / VERIFY · RECEIPT + AUDITOR ATTESTATION',
}

DISPLAY = ImageFont.truetype(str(FONTS / 'ArchivoBlack.ttf'), 56)
BODY = ImageFont.truetype(str(FONTS / 'DMSans-Bold.ttf'), 36)
MONO = ImageFont.truetype(str(FONTS / 'IBMPlexMono-SemiBold.ttf'), 15)
MONO_SM = ImageFont.truetype(str(FONTS / 'IBMPlexMono-SemiBold.ttf'), 12)


def run(cmd, **kw):
    subprocess.run(cmd, check=True, **kw)


def probe_duration(path: Path) -> float:
    return float(subprocess.check_output([
        FFPROBE, '-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1', str(path),
    ], text=True).strip())


def srt_time(sec: float) -> str:
    ms = max(0, int(round(sec * 1000)))
    h, rem = divmod(ms, 3_600_000)
    m, rem = divmod(rem, 60_000)
    s, ms = divmod(rem, 1000)
    return f'{h:02d}:{m:02d}:{s:02d},{ms:03d}'


def chunk_phrases(text: str, max_words: int = 9, max_chars: int = 56):
    """Split narration into punchy caption phrases without breaking sentences."""
    import re
    sentences = [s.strip() for s in re.split(r'(?<=[.!?])\s+|:\s+', text.strip()) if s.strip()]
    parts = []
    for sentence in sentences:
        words = sentence.split()
        if len(words) <= max_words and len(sentence) <= max_chars:
            parts.append(sentence)
            continue
        cur = []
        for w in words:
            candidate = ' '.join(cur + [w])
            if cur and (len(cur) >= max_words or len(candidate) > max_chars):
                parts.append(' '.join(cur))
                cur = [w]
            else:
                cur.append(w)
        if cur:
            parts.append(' '.join(cur))
    # Merge short tails and one-word orphans into a neighbour.
    merged = []
    for p in parts:
        if merged and (len(p.split()) <= 2 or len(merged[-1].split()) <= 2):
            merged[-1] += ' ' + p
        else:
            merged.append(p)
    return merged


def phrase_schedule(beat, beat_start: float):
    """Return [(phrase, word_count, start, end)] aligned to measured audio."""
    phrases = chunk_phrases(beat['text'])
    if not phrases:
        return []
    counts = [max(1, len(p.split())) for p in phrases]
    total = sum(counts)
    a0 = beat_start + float(beat['audioOffset'])
    span = float(beat['narrationDuration'])
    out, cursor = [], a0
    for p, c in zip(phrases, counts):
        dur = span * c / total
        out.append((p, c, cursor, cursor + dur))
        cursor += dur
    return out


def make_srt(beats, path: Path):
    entries, offset = [], 0.0
    for b in beats:
        for phrase, _c, start, end in phrase_schedule(b, offset):
            entries.append(f"{len(entries) + 1}\n{srt_time(start)} --> {srt_time(end)}\n{phrase}\n")
        offset += float(b['duration'])
    path.write_text('\n'.join(entries), encoding='utf-8')


def text_width(draw, text, font):
    box = draw.textbbox((0, 0), text, font=font)
    return box[2] - box[0]


def draw_hazard(draw, x0, y0, x1, y1, color_a=HOT, color_b=INK, step=18):
    draw.rectangle((x0, y0, x1, y1), fill=color_b)
    for x in range(x0 - (y1 - y0), x1, step * 2):
        # Diagonal stripes clipped to the strip bounds.
        pts = [(x, y1), (x + (y1 - y0), y0), (x + (y1 - y0) + step, y0), (x + step, y1)]
        clipped = [(min(max(px, x0), x1), min(max(py, y0), y1)) for px, py in pts]
        draw.polygon(clipped, fill=color_a)


def render_frame(t, schedule, total_dur):
    """Render one RGBA caption strip frame at absolute cut time t."""
    img = Image.new('RGBA', (STRIP_W, STRIP_H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Persistent top progress rail (only during active narration windows).
    for bid, b, beat_start, phrases in schedule:
        if not phrases:
            continue
        rail_start, rail_end = phrases[0][2], phrases[-1][3]
        if rail_start <= t <= rail_end:
            accent = ACCENTS[int(bid[1:]) - 1] if bid.startswith('p') else ACCENTS[(int(bid[1:]) - 1) % len(ACCENTS)]
            frac = min(1.0, max(0.0, (t - rail_start) / max(0.001, rail_end - rail_start)))
            draw.rectangle((60, 10, 1860, 18), fill=INK)
            draw.rectangle((60, 10, 60 + int(1800 * frac), 18), fill=accent)
            # Phase tag right.
            tag = 'TESTNET · LIVE'
            tw = text_width(draw, tag, MONO_SM)
            draw.rectangle((1860 - tw - 20, 0, 1860, 26), fill=INK)
            draw.text((1860 - tw - 10, 6), tag, font=MONO_SM, fill=SUN)
            break

    # Active phrase card.
    for bid, b, beat_start, phrases in schedule:
        for idx, (phrase, _count, start, end) in enumerate(phrases):
            if not (start <= t < end):
                continue
            accent = ACCENTS[(int(bid[1:]) - 1) % len(ACCENTS)]
            age = t - start
            pop = max(0.0, 1.0 - age / 0.16)
            dy = int(18 * pop * pop)
            words = phrase.split()
            active = min(len(words) - 1, int((t - start) / max(0.001, end - start) * len(words)))

            # Beat numeral sticker with hard ink shadow.
            num = f"{int(bid[1:]):02d}"
            draw.rectangle((68, 46 + dy, 168, 152 + dy), fill=INK)
            draw.rectangle((60, 38 + dy, 160, 144 + dy), fill=accent, outline=INK, width=4)
            nw = text_width(draw, num, DISPLAY)
            draw.text((110 - nw // 2, 48 + dy), num, font=DISPLAY, fill=INK)
            bw = text_width(draw, 'BEAT', MONO_SM)
            draw.text((110 - bw // 2, 118 + dy), 'BEAT', font=MONO_SM, fill=INK)

            # Compute word positions and width.
            word_boxes, x = [], 182
            for wi, word in enumerate(words):
                ww = text_width(draw, word, BODY)
                word_boxes.append((x, ww, wi == active))
                x += ww + 14
            text_end = x - 14
            card_x0, card_y0 = 180, 38 + dy
            card_x1 = min(1860, max(560, text_end + 36))
            card_y1 = 144 + dy
            # Hard offset shadow + bone card + accent spine.
            draw.rectangle((card_x0 + 8, card_y0 + 8, card_x1 + 8, card_y1 + 8), fill=accent)
            draw.rectangle((card_x0, card_y0, card_x1, card_y1), fill=BONE, outline=INK, width=4)
            draw.rectangle((card_x0 + 4, card_y0 + 4, card_x0 + 16, card_y1 - 4), fill=HOT)
            for wx, ww, is_active in word_boxes:
                if is_active:
                    draw.rectangle((wx - 6, card_y0 + 20, wx + ww + 6, card_y1 - 18), fill=accent)
                    draw.line((wx - 6, card_y1 - 18, wx + ww + 6, card_y1 - 18), fill=INK, width=3)
                draw.text((wx, card_y0 + 24), word, font=BODY, fill=INK)

            # Bottom tag pill + hazard tape.
            tag = BEAT_TAGS.get(bid, f"{int(bid[1:]):02d} / LIVE PROOF")
            tw = text_width(draw, tag, MONO)
            draw.rectangle((180, 164 + dy, 180 + tw + 28, 194 + dy), fill=INK)
            draw.text((194, 171 + dy), tag, font=MONO, fill=SUN)
            draw_hazard(draw, 1600, 164 + dy, 1860, 194 + dy, HOT, INK, 16)
            return img

    return img


def prepare_beat(beat, idx):
    video, narration = Path(beat['video']), Path(beat['narration'])
    if not video.exists() or not narration.exists():
        raise FileNotFoundError(f'Missing recording asset for beat {beat["id"]}: {video} / {narration}')

    vdur, adur = probe_duration(video), probe_duration(narration)
    min_screen = float(beat.get('minScreenSeconds', 0))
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
    run([FFMPEG, '-y', '-loglevel', 'error', '-i', str(video),
         '-vf', f'setpts=PTS*{speed:.4f},'
                f'scale={W}:{H}:force_original_aspect_ratio=decrease,'
                f'pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=0x0b0b0c,'
                f'fps={FPS},tpad=stop_mode=clone:stop_duration={hold + 0.5:.3f},'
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
    vlist, alist = tmp / 'video.txt', tmp / 'audio.txt'
    vlist.write_text(''.join(f"file '{b['normVideo']}'\n" for b in beats))
    alist.write_text(''.join(f"file '{b['normAudio']}'\n" for b in beats))

    raw = tmp / f'{name}-raw.mp4'
    run([FFMPEG, '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', str(vlist),
         '-f', 'concat', '-safe', '0', '-i', str(alist),
         '-c:v', 'copy', '-c:a', 'aac', '-b:a', AUDIO_BITRATE, '-ar', '48000',
         '-movflags', '+faststart', str(raw)])

    srt = OUT / f'{name}.srt'
    make_srt(beats, srt)

    schedule, offset = [], 0.0
    for b in beats:
        schedule.append((b['id'], b, offset, phrase_schedule(b, offset)))
        offset += float(b['duration'])
    total_dur = offset

    final = OUT / f'{name}.mp4'
    cmd = [FFMPEG, '-y', '-loglevel', 'error', '-i', str(raw),
           '-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', f'{STRIP_W}x{STRIP_H}',
           '-framerate', str(FPS), '-i', 'pipe:0',
           '-filter_complex', f'[0:v][1:v]overlay=0:{STRIP_Y}:eof_action=pass,format=yuv420p[vout]',
           '-map', '[vout]', '-map', '0:a',
           '-c:v', 'libx264', '-preset', 'medium', '-b:v', VIDEO_BITRATE,
           '-pix_fmt', 'yuv420p', '-r', str(FPS),
           '-c:a', 'copy', '-movflags', '+faststart', str(final)]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    try:
        n_frames = math.ceil(total_dur * FPS)
        for i in range(n_frames):
            frame = render_frame(i / FPS, schedule, total_dur)
            proc.stdin.write(frame.tobytes())
        proc.stdin.close()
        if proc.wait() != 0:
            raise RuntimeError(f'ffmpeg failed while composing {name}')
    except Exception:
        proc.kill()
        raise
    print(f'BUILT {final} duration={probe_duration(final):.2f}s captions={srt} ({sum(len(s[3]) for s in schedule)} phrase cues)')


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
