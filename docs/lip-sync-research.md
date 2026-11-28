# Talking Ձմեռ պապ (lip-sync) with ElevenLabs: research notes

Researched 2026-11-24 from public pages and docs. **Prices and API details change often and several figures below come from third-party pages; verify on the vendor's pricing page before deciding.**

## What exists
- **ElevenLabs Avatars (ElevenCreative)**: a persistent character (person, character or animal) made from reference images or a text prompt, paired with any ElevenLabs voice, rendered into a talking video. Lip-sync is done by partner models (the product lists HeyGen Avatar, Veed Fabric, Sync, Creatify Aurora, OmniHuman and others). It needs a paid ElevenLabs plan and is billed in credits per model and per second of video.
- **Image & Video API** (`POST /v1/flows/video`): asynchronous (poll or webhook). The docs I could read require a paid plan (Pro or above) and list `creatify-aurora` as the image + speech-audio to talking-video model (480p / 720p). Seedance/Veo-family models can also take reference audio. I could **not** confirm that HeyGen, Veed Fabric or Sync models are available over the API, nor an API for persistent Avatar objects. Workaround: create the Dzmer Pap image once, store it, and send it as the `image` input every time.

## Can we create the Dzmer Pap avatar?
Yes. A fictional character can be generated from a prompt or reference art. Make it an original design (do not copy a brand's Santa, e.g. soda-ad Santa). Generate once, pick one image that looks good, and reuse it for every video (consistency comes free because the image is fixed).

## Armenian
Lip-sync models are driven by the audio waveform, so they are not language-locked, but **quality on Armenian speech is untested**. The TTS audio would come from ElevenLabs `hy`. A test with 3 to 5 real samples is required before committing.

## Prices (per second of generated video; third-party sources, unverified)
| Model (how it is sold) | 480p | 720p |
|---|---|---|
| Creatify Aurora (fal.ai, Hedra) | ~$0.07 | ~$0.14 |
| Veed Fabric (direct) | ~$0.08 | ~$0.15 |
| HeyGen Avatar IV (direct API) | ~$0.05 flat | n/a |
| ElevenLabs credits for the same models | not found | not found |

Cost per video vs. revenue per sale (330 Stars at an **unverified** $0.013 payout is about $4.29, minus TTS about $0.05):

| Talking length | Aurora 480p | Aurora 720p |
|---|---|---|
| 12 s | ~$0.84 (margin ~$3.4) | ~$1.68 (margin ~$2.6) |
| 25 s | ~$1.75 (margin ~$2.5) | ~$3.50 (margin ~$0.7) |

Failed or regenerated renders cost money too, so keep a buffer. Margins shrink fast at 720p and long durations.

## Recommendation
1. **Launch (now to Jan 6): keep the v1 design** (template video + Armenian voice-over, no lip-sync). It is cheap, predictable and already planned.
2. **Spike in parallel (half a day):** make the character, render 3 to 5 Armenian samples through Aurora (and Fabric if reachable), have a native speaker judge lip-sync and look. Check the plan needed for API access and the exact credit cost.
3. **If it looks good: add it as a premium tier** ("talking Ձմեռ պապ", higher price or 12 s limit), implemented behind the existing `LipSyncProvider` interface (job-based: submit, poll). Keep clips short, 480p first, and only the talking segment; reuse intro/outro from templates.
