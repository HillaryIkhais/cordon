#!/usr/bin/env python3
"""Create a simple demo video for Cordon using PIL slides + ffmpeg."""
import subprocess
import os
import sys
from PIL import Image, ImageDraw, ImageFont

W, H = 1280, 720
BG = '#0b0d10'
FG = '#f4f7f6'
ACCENT = '#26d9a3'
MUTED = '#9fb4b0'

def get_font(size, bold=True):
    paths = [
        '/System/Library/Fonts/SFNSDisplay.ttf',
        '/System/Library/Fonts/Helvetica.ttc',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    ]
    for p in paths:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()

def slide(text_lines, accent_line=None, filename='slide.png'):
    img = Image.new('RGB', (W, H), BG)
    draw = ImageDraw.Draw(img)
    y = 120
    font = get_font(40)
    font_small = get_font(24)
    for line in text_lines:
        if line.startswith('## '):
            draw.text((100, y), line[3:], fill=ACCENT, font=get_font(36))
            y += 60
        elif line.startswith('**'):
            draw.text((100, y), line[2:-2], fill=FG, font=font)
            y += 50
        else:
            draw.text((100, y), line, fill=MUTED, font=font_small)
            y += 35
    img.save(filename)
    return filename

def main():
    os.makedirs('demo/video-frames', exist_ok=True)
    
    slides = [
        (['## Cordon', 'Sequence-fenced spending mandates', 'for autonomous agents on Stellar', '', 'An agent receives signed envelopes,', 'never a private key.'], '01-title'),
        (['## The Problem', 'Agents paying on Stellar need spending', 'authority. Today that means:', '**Handing over a secret key**', '- unlimited, permanent authority', '- revoked only by key rotation', '', '**Or deploying a smart account**', '- complex infrastructure'], '02-problem'),
        (['## The Solution', 'Sequence-fenced mandates:', '**Pre-signed envelopes**', '- N capped payments from a', '  dedicated channel account', '**Keyless capability**', '- agent gets envelopes, no keys', '**BumpSequence revoke**', '- one tx kills all unspent authority'], '03-solution'),
        (['## How It Works', '1. ISSUE: owner pre-signs N', '   payment envelopes', '2. CAPABILITY: agent receives', '   envelopes only, no keys', '3. EXECUTE: policy engine', '   releases exact envelope', '4. REVOKE: BumpSequence', '   fences all unspent authority'], '04-works'),
        (['## Security Properties', '• Authority enforced by', '  Stellar consensus', '• Bounded spend - cannot', '  exceed pre-approved budget', '• Instant revocation in 1 tx', '• No unknown payment states', '• Every claim checkable from', '  the public ledger'], '05-security'),
        (['## Live Demo', 'Mode: Fixture (offline)', 'Real mode: Stellar testnet', 'via Horizon', '', 'Try it:', 'npm install && npm start', 'http://127.0.0.1:8787'], '06-demo'),
    ]
    
    for lines, name in slides:
        slide(lines, filename=f'demo/video-frames/{name}.png')
    
    # Create video from slides (5 seconds each)
    frame_files = sorted(os.listdir('demo/video-frames'))
    with open('demo/video-frames/list.txt', 'w') as f:
        for ff in frame_files:
            f.write(f"file '{ff}'\n")
            f.write("duration 5\n")
    
    subprocess.run([
        'ffmpeg', '-y', '-f', 'concat', '-safe', '0',
        '-i', 'list.txt',
        '-vf', 'scale=1280:720,format=yuv420p',
        '-r', '30',
        '../cordon-demo.mp4'
    ], check=True, cwd='demo/video-frames')
    print('Created demo/cordon-demo-slides.mp4')

if __name__ == '__main__':
    main()
