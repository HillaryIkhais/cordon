#!/usr/bin/env python3
"""Assemble genuine Playwright screen recordings + neural narration + kinetic captions.

Reads demo/recording/manifest.json produced by demo/record-final.mjs and builds:
  - demo/cordon-demo-technical.mp4  (full Zyrelyx walkthrough)
  - demo/cordon-demo-stellar.mp4    (Stellar-focused cut from the same session)

Captions are Swiss editorial poster typography rendered per frame: four
semantic layout templates (statement, indexed, split-verb, stamped-alert),
staggered kinetic word reveals, oversized ghost numerals, hairline rules and a
sweeping progress rule — no subtitle boxes or word-highlighter stickers. Ink
and warm paper dominate; one ultramarine accent carries motion, with vermilion
reserved for attack/revoke beats. Both cuts share the same recorded testnet
session; no static slides or fake footage.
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
STRIP_W, STRIP_H, STRIP_Y = 1920, 204, 876
VIDEO_BITRATE = '14M'
AUDIO_BITRATE = '192k'

INK = (17, 18, 20, 255)
INK_3 = (42, 46, 53, 255)
PAPER = (242, 237, 225, 255)
PAPER_3 = (205, 197, 178, 255)
ULTRA = (36, 71, 255, 255)
ULTRA_INK = (92, 122, 255, 255)
VERM = (176, 43, 22, 255)
VERM_INK = (255, 106, 77, 255)
DANGER_BEATS = {'p08', 'p09', 's06'}

LAYOUTS = {
    'p01': 'statement', 'p02': 'indexed', 'p03': 'indexed', 'p04': 'indexed',
    'p05': 'split', 'p06': 'split', 'p07': 'indexed', 'p08': 'stamp',
    'p09': 'stamp', 'p10': 'statement',
    's01': 'statement', 's02': 'indexed', 's03': 'indexed', 's04': 'split',
    's05': 'indexed', 's06': 'stamp', 's07': 'indexed',
}
SPLIT_VERBS = {'p05': 'PROPOSE', 'p06': 'SETTLE', 's04': 'SETTLE'}
STAMP_WORDS = {'p08': 'BLOCKED', 'p09': 'REVOKED', 's06': 'REVOKED'}


def beat_accent(bid):
    return VERM if bid in DANGER_BEATS else ULTRA


def beat_accent_ink(bid):
    return VERM_INK if bid in DANGER_BEATS else ULTRA_INK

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

DISPLAY = ImageFont.truetype(str(FONTS / 'ArchivoBlack.ttf'), 62)
VERB_FONT = ImageFont.truetype(str(FONTS / 'ArchivoBlack.ttf'), 66)
STAMP_FONT = ImageFont.truetype(str(FONTS / 'ArchivoBlack.ttf'), 28)
GHOST = ImageFont.truetype(str(FONTS / 'ArchivoBlack.ttf'), 156)
BODY = ImageFont.truetype(str(FONTS / 'DMSans-Bold.ttf'), 46)
BODY_SMALL = ImageFont.truetype(str(FONTS / 'DMSans-Bold.ttf'), 42)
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


def ease_out(x):
    x = min(1.0, max(0.0, x))
    return 1 - (1 - x) ** 3


def wrap_words(draw, words, font, max_width, space=16):
    """Return lines of (word, width, global_index) wrapped to max_width."""
    lines, cur, x, idx = [], [], 0, 0
    for word in words:
        w = text_width(draw, word, font)
        if cur and x + space + w > max_width:
            lines.append(cur)
            cur, x = [], 0
        if cur:
            x += space
        cur.append((word, w, idx))
        x += w
        idx += 1
    if cur:
        lines.append(cur)
    return lines, idx


def draw_kinetic_words(draw, lines, words, total, x0, y0, font, line_h,
                       t, start, end, accent, space=16):
    """Staggered typographic reveal: words slide in and the active word takes accent color."""
    progress = min(1.0, max(0.0, (t - start) / max(0.001, end - start)))
    active = min(total - 1, int(progress * total))
    span = (end - start) * 0.55
    for li, line in enumerate(lines):
        x = x0
        for word, w, wi in line:
            wstart = start + span * wi / max(1, total)
            a = ease_out((t - wstart) / 0.14)
            if a <= 0:
                x += w + space
                continue
            dx = int(20 * (1 - a))
            color = accent if wi == active else PAPER
            alpha = int(255 * a)
            draw.text((x + dx, y0 + li * line_h), word, font=font, fill=color[:3] + (alpha,))
            x += w + space


def render_frame(t, schedule, total_dur):
    """Render one Swiss editorial caption band frame at absolute cut time t."""
    active = None
    for bid, b, beat_start, phrases in schedule:
        for idx, (phrase, _count, start, end) in enumerate(phrases):
            if start <= t < end:
                active = (bid, b, idx, len(phrases), phrase, start, end)
                break
        if active:
            break
    if not active:
        return Image.new('RGBA', (STRIP_W, STRIP_H), (0, 0, 0, 0))

    bid, _b, idx, n_phrases, phrase, start, end = active
    accent = beat_accent_ink(bid)
    rule_color = beat_accent(bid)
    layout = LAYOUTS.get(bid, 'indexed')
    progress = min(1.0, max(0.0, (t - start) / max(0.001, end - start)))

    img = Image.new('RGBA', (STRIP_W, STRIP_H), INK)
    draw = ImageDraw.Draw(img)
    # Fine print-shop dot texture in the band.
    for y in range(12, STRIP_H - 8, 16):
        for x in range(12, STRIP_W - 8, 16):
            draw.point((x, y), fill=INK_3)

    # Poster header: beat tag, hairline rule, right metadata gutter.
    draw.rectangle((0, 0, STRIP_W, 3), fill=rule_color)
    draw.rectangle((56, 20, 66, 30), fill=accent)
    draw.text((78, 16), BEAT_TAGS.get(bid, f"{int(bid[1:]):02d} / LIVE PROOF"),
              font=MONO_SM, fill=PAPER_3)
    draw.rectangle((56, 42, 1720, 43), fill=INK_3)
    draw.rectangle((1756, 0, 1757, STRIP_H), fill=INK_3)
    num = f"{int(bid[1:]):02d}"
    nw = text_width(draw, num, DISPLAY)
    draw.text((1790, 24), num, font=DISPLAY, fill=PAPER_3)
    draw.text((1790, 104), 'CORDON', font=MONO, fill=accent)
    draw.text((1790, 126), 'TESTNET', font=MONO_SM, fill=PAPER_3)
    draw.rectangle((1790, 156, 1810, 162), fill=rule_color)

    words = phrase.split()
    if layout == 'statement':
        draw.rectangle((56, 62, 64, 180), fill=rule_color)
        lines, total = wrap_words(draw, words, DISPLAY, 1620, space=22)
        y0 = 62 if len(lines) > 1 else 92
        draw_kinetic_words(draw, lines, words, total, 92, y0, DISPLAY, 72,
                           t, start, end, accent, space=22)
    elif layout == 'indexed':
        gw = text_width(draw, num, GHOST)
        draw.text((56, 30), num, font=GHOST, fill=INK_3)
        draw.rectangle((216, 60, 280, 63), fill=rule_color)
        lines, total = wrap_words(draw, words, BODY, 1480)
        y0 = 76 if len(lines) > 1 else 100
        draw_kinetic_words(draw, lines, words, total, 216, y0, BODY, 58,
                           t, start, end, accent)
    elif layout == 'split':
        verb = SPLIT_VERBS.get(bid, 'EXECUTE')
        draw.text((56, 86), verb, font=VERB_FONT, fill=accent)
        draw.rectangle((548, 58, 549, 180), fill=INK_3)
        lines, total = wrap_words(draw, words, BODY_SMALL, 1120)
        y0 = 74 if len(lines) > 1 else 100
        draw_kinetic_words(draw, lines, words, total, 588, y0, BODY_SMALL, 54,
                           t, start, end, accent)
    elif layout == 'stamp':
        stamp = STAMP_WORDS.get(bid, 'BLOCKED')
        stamp_layer = Image.new('RGBA', (320, 100), (0, 0, 0, 0))
        sd = ImageDraw.Draw(stamp_layer)
        sw = text_width(sd, stamp, STAMP_FONT)
        sd.rectangle((8, 12, sw + 36, 78), outline=accent, width=3)
        sd.text((22, 24), stamp, font=STAMP_FONT, fill=accent)
        rotated = stamp_layer.rotate(6, resample=Image.BICUBIC, expand=False)
        img.alpha_composite(rotated, (56, 68))
        draw = ImageDraw.Draw(img)
        lines, total = wrap_words(draw, words, BODY_SMALL, 1300)
        y0 = 74 if len(lines) > 1 else 100
        draw_kinetic_words(draw, lines, words, total, 410, y0, BODY_SMALL, 54,
                           t, start, end, accent)
    else:
        lines, total = wrap_words(draw, words, BODY, 1620)
        draw_kinetic_words(draw, lines, words, total, 56, 92, BODY, 58,
                           t, start, end, accent)

    # Sweeping progress rule across the bottom edge.
    draw.rectangle((0, STRIP_H - 4, int(STRIP_W * progress), STRIP_H), fill=rule_color)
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
