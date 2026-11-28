#!/usr/bin/env bash
# Generates the PLACEHOLDER template video and the tiny valid MP4 used by the mock renderer.
# Needs ffmpeg with libx264 and drawtext, and a TTF font (set FONT to override).
set -euo pipefail
cd "$(dirname "$0")/.."
FONT="${FONT:-/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf}"
mkdir -p templates assets

# 11 s, 720x1280, 30 fps. 0-3 s intro | 3-8 s loop (bar sweeps and restarts every 5 s) | 8-11 s outro.
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i "color=c=0x2a1208:s=720x1280:d=11:r=30" \
  -vf "drawbox=x='mod(t-3,5)*130+20':y=620:w=60:h=60:color=0xffb347@0.9:t=fill:enable='gte(t,3)*lt(t,8)',
       drawtext=fontfile=${FONT}:text='PLACEHOLDER TEMPLATE':fontcolor=white:fontsize=44:x=(w-text_w)/2:y=h*0.45,
       drawtext=fontfile=${FONT}:text='INTRO':fontcolor=0xffb347:fontsize=64:x=(w-text_w)/2:y=h*0.55:enable='lt(t,3)',
       drawtext=fontfile=${FONT}:text='LOOP':fontcolor=0xffb347:fontsize=64:x=(w-text_w)/2:y=h*0.55:enable='gte(t,3)*lt(t,8)',
       drawtext=fontfile=${FONT}:text='OUTRO':fontcolor=0xffb347:fontsize=64:x=(w-text_w)/2:y=h*0.55:enable='gte(t,8)',
       drawtext=fontfile=${FONT}:text='replace with a real video':fontcolor=0xcccccc:fontsize=32:x=(w-text_w)/2:y=h*0.62" \
  -c:v libx264 -preset veryslow -crf 30 -pix_fmt yuv420p -movflags +faststart -an templates/placeholder-fireplace.mp4

# Valid, tiny MP4 (video + silent audio) so the mock renderer's output is playable in Telegram.
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i "color=c=0x2a1208:s=320x568:d=2:r=15" -f lavfi -i "anullsrc=r=22050:cl=mono" -shortest \
  -vf "drawtext=fontfile=${FONT}:text='MOCK VIDEO':fontcolor=white:fontsize=28:x=(w-text_w)/2:y=(h-text_h)/2" \
  -c:v libx264 -preset veryslow -crf 36 -pix_fmt yuv420p -c:a aac -b:a 16k -movflags +faststart assets/mock-video.mp4
ls -l templates/placeholder-fireplace.mp4 assets/mock-video.mp4
