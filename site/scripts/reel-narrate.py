#!/usr/bin/env python3
"""site/scripts/reel-narrate.py

Speaks a reel's narration with the Kokoro text-to-speech model.

Called by build-reel.ts, which owns the voice settings (site/reels/voice.json)
and the download and checksum of the model files. Reads a JSON list of
narration texts on stdin and writes one 16-bit WAV per text, 01.wav, 02.wav and
so on, into the output directory. Runs on a CPU; needs the packages in
reel-requirements.txt.

    python3 reel-narrate.py <model.onnx> <voices.bin> <voice> <lang> <speed> <out dir> < texts.json
"""

import json
import sys
from pathlib import Path


def main(argv: list[str]) -> int:
    if len(argv) != 6:
        print(__doc__.strip().splitlines()[-1].strip(), file=sys.stderr)
        return 2
    model, voices, voice, lang, speed, out = argv
    texts = json.load(sys.stdin)
    if not isinstance(texts, list) or not all(isinstance(t, str) and t.strip() for t in texts):
        print("reel-narrate: stdin must be a JSON list of non-empty strings", file=sys.stderr)
        return 2

    # Imported here so a usage error does not need the packages installed.
    import soundfile
    from kokoro_onnx import Kokoro

    kokoro = Kokoro(model, voices)
    out_dir = Path(out)
    out_dir.mkdir(parents=True, exist_ok=True)
    for index, text in enumerate(texts, start=1):
        samples, rate = kokoro.create(text.strip(), voice=voice, speed=float(speed), lang=lang)
        if len(samples) == 0:
            print(f"reel-narrate: clip {index} came out empty", file=sys.stderr)
            return 1
        soundfile.write(out_dir / f"{index:02d}.wav", samples, rate, subtype="PCM_16")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
