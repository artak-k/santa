# Making a real Ձմեռ պապ template

The bot renders every video from a **template clip**: intro, a loop that repeats while the voice speaks, and an outro. The same clip works for a 5-second and a 40-second greeting.

## What to produce
- One MP4, **9:16 vertical**, ideally 720x1280 (or 1080x1920), 30 fps, H.264. Sound in the file is ignored (only the generated voice is used).
- **No close-up of a speaking mouth.** The voice is laid over the video without lip-sync, so use scenes where the mouth is not the focus: Ձմեռ պապ seen from behind, at a fireplace, reading a scroll, an illustrated or animated character, falling snow with a gift scene, and so on.
- Leave empty space near the top (about 12% down) for the child's name, which is drawn over the intro.

## Timeline inside the file
```
0s ──── introSeconds ──── loopStart ──── loopEnd ──── (file end - outroSeconds) ──── end
        [ intro: plays once ][  loop: repeats  ][ ...ignored... ][  outro: plays once  ]
```
- The **loop** must be seamless (last frame flows into the first frame). 4 to 8 seconds is typical.
- The **outro** is the last `outroSeconds` of the file (farewell, wave, "Շնորհավոր Նոր տարի").
- Voice starts `audioDelaySeconds` after the start; the outro begins `tailSeconds` after the voice ends.

## Register it in `templates/manifest.json`
```json
{
  "default": "fireplace",
  "templates": [{
    "id": "fireplace",
    "file": "fireplace.mp4",
    "introSeconds": 3,
    "loopStartSeconds": 3,
    "loopEndSeconds": 9,
    "outroSeconds": 4,
    "fps": 30, "width": 720, "height": 1280,
    "audioDelaySeconds": 1, "tailSeconds": 0.8,
    "nameOverlay": { "x": "(w-text_w)/2", "y": "h*0.12", "fontSize": 84, "color": "white" }
  }]
}
```
`file` is relative to the manifest folder. `x`/`y` are plain ffmpeg arithmetic (`w`, `h`, `text_w`, `text_h` are available). Invalid manifests stop the app at startup with a clear message.

## Test it without Telegram
```bash
npm run smoke:video -- --name "Անի" --text "Բարև, սիրելի Անի։ ..."
```
Open `out/smoke/santa.mp4`. Try a very short text and a long one (30+ seconds) to check the loop looks right both ways.

## Font
The name is drawn with `VIDEO_FONT_FILE`. It must be a `.ttf` that contains Armenian letters (DejaVu Sans Bold does; on macOS try `/System/Library/Fonts/Supplemental/Arial Unicode.ttf`). The app checks the file at startup.

## Rights
Use footage you created or licensed. Do not use a brand's Santa design.
