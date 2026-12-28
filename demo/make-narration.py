#!/usr/bin/env python3
"""Fast local narration mixer (stdlib PCM mixing) + scripted SRT + fit report.

Drop-in replacement for voiceover.py when ffmpeg's 11-input amix filter is slow.
Uses the same espeak-ng lines, timing and output filenames so finish.py works unchanged.
"""
import argparse
import array
import json
import os
import subprocess
import sys
import wave

RATE = 22050


def srt_time(ms):
    h, rem = divmod(int(ms), 3600000)
    m, rem = divmod(rem, 60000)
    s, ms = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("recording_dir")
    ap.add_argument("--voice", default="en-us")
    ap.add_argument("--rate", type=int, default=170)
    ap.add_argument("--tag", default="en")
    ap.add_argument("--lines")
    args = ap.parse_args()

    root = os.path.abspath(args.recording_dir)
    lines_file = args.lines or os.path.join(root, "lines.json")
    with open(lines_file, encoding="utf-8") as fh:
        data = json.load(fh)
    timeline = data.get("lines") or data.get("scenes") or []
    work = os.path.join(root, ".source", f"tts-{args.tag}")
    os.makedirs(work, exist_ok=True)

    total_ms = max(int(line.get("endMs", line.get("end", 0))) for line in timeline)
    total_samples = int(total_ms * RATE / 1000)
    mix = array.array("h", [0]) * total_samples
    fit, srt = [], []

    for i, line in enumerate(timeline):
        text = line.get("say", line.get("text", ""))
        at = int(line.get("atMs", line.get("at", 0)))
        end = int(line.get("endMs", line.get("end", at)))
        if not text.strip():
            continue
        wav = os.path.join(work, f"line-{i:03d}.wav")
        subprocess.run(["espeak-ng", "-v", args.voice, "-s", str(args.rate), "-w", wav, text],
                       check=True, capture_output=True)
        with wave.open(wav, "rb") as fh:
            assert fh.getframerate() == RATE and fh.getnchannels() == 1 and fh.getsampwidth() == 2
            samples = array.array("h")
            samples.frombytes(fh.readframes(fh.getnframes()))
        spoken_ms = round(len(samples) * 1000 / RATE)
        offset = int(at * RATE / 1000)
        for j, value in enumerate(samples):
            idx = offset + j
            if idx >= total_samples:
                break
            combined = mix[idx] + value
            mix[idx] = max(-32768, min(32767, combined))
        over = max(0, at + spoken_ms - end)
        fit.append({"scene": i, "atMs": at, "sceneEndMs": end,
                    "spokenMs": spoken_ms, "overrunMs": over, "text": text})
        srt.append(f"{i + 1}\n{srt_time(at)} --> {srt_time(min(end, at + spoken_ms))}\n{text}\n")

    out_wav = os.path.join(root, f"narration.{args.tag}.wav")
    with wave.open(out_wav, "wb") as fh:
        fh.setnchannels(1)
        fh.setsampwidth(2)
        fh.setframerate(RATE)
        fh.writeframes(mix.tobytes())
    out_m4a = os.path.join(root, f"narration.{args.tag}.m4a")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", out_wav,
                    "-c:a", "aac", "-b:a", "160k", out_m4a], check=True)
    os.remove(out_wav)

    srt_path = os.path.join(root, f"captions.{args.tag}.srt")
    with open(srt_path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(srt))
    report = {
        "tag": args.tag, "voice": args.voice, "rate": args.rate,
        "totalDriftMs": sum(f["overrunMs"] for f in fit),
        "overruns": [f for f in fit if f["overrunMs"] > 0],
        "lines": fit,
        "narration": out_m4a, "captions": srt_path,
    }
    with open(os.path.join(root, f"fit.{args.tag}.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2, ensure_ascii=False)
    print(f"voiceover {args.tag}: {len(fit)} lines, drift {report['totalDriftMs']}ms, "
          f"narration {os.path.basename(out_m4a)}, captions {os.path.basename(srt_path)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
