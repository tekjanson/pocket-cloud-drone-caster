#!/usr/bin/env python3
"""Convert drone JPEG frames into 200x100 8-bit grayscale PNGs for Even Realities G2 HUD."""

import base64
import io
import os
import sys
from PIL import Image, ImageDraw, ImageEnhance, ImageOps


def orient_frame(im: Image.Image, rotate_mode: str = "auto") -> Image.Image:
    mode = (rotate_mode or os.environ.get("DRONE_ROTATE", "auto")).strip().lower()
    if mode in ("90", "180", "270"):
        return im.rotate(int(mode), expand=True)
    if mode == "0":
        return im
    # Many Jieli HF_* drone cameras transmit portrait frames rotated sideways or 180-inverted landscape
    if im.height > im.width:
        return im.rotate(90, expand=True)
    return im.rotate(180, expand=True)


def convert_jpeg_upright(jpeg_bytes: bytes, rotate_mode: str = "auto", quality: int = 82) -> bytes:
    with Image.open(io.BytesIO(jpeg_bytes)) as im:
        oriented = orient_frame(im, rotate_mode)
        if oriented.mode != "RGB":
            oriented = oriented.convert("RGB")
        out = io.BytesIO()
        oriented.save(out, format="JPEG", quality=quality, optimize=True)
        return out.getvalue()


def convert_jpeg_to_g2_png(jpeg_bytes: bytes, width: int = 200, height: int = 100, rotate_mode: str = "auto") -> bytes:
    with Image.open(io.BytesIO(jpeg_bytes)) as im:
        oriented = orient_frame(im, rotate_mode)
        gray = oriented.convert("L")
        gray = ImageOps.autocontrast(gray, cutoff=2)
        gray = ImageEnhance.Contrast(gray).enhance(1.35)
        fitted = ImageOps.fit(gray, (width, height), method=Image.Resampling.LANCZOS)

        # Quantize smoothly to 4 luminance levels suited for G2 green waveguide
        # Map 0..255 with Floyd-Steinberg dither to 4-shade palette
        pal = Image.new("P", (1, 1))
        palette_data = []
        for lvl in (0, 85, 170, 255):
            palette_data.extend([lvl, lvl, lvl])
        palette_data.extend([0, 0, 0] * (256 - 4))
        pal.putpalette(palette_data)
        dither_mode = (os.environ.get("DRONE_G2_DITHER", "none") or "none").strip().lower()
        dither_flag = Image.Dither.FLOYDSTEINBERG if dither_mode == "fs" else Image.Dither.NONE
        dithered = fitted.convert("RGB").quantize(palette=pal, dither=dither_flag).convert("L")

        # Subtle HUD corner brackets and center reticle
        draw = ImageDraw.Draw(dithered)
        c = 255
        # Top-left / top-right / bottom-left / bottom-right brackets
        for x0, y0, dx, dy in (
            (2, 2, 10, 10),
            (width - 3, 2, -10, 10),
            (2, height - 3, 10, -10),
            (width - 3, height - 3, -10, -10),
        ):
            draw.line([(x0, y0), (x0 + dx, y0)], fill=c, width=1)
            draw.line([(x0, y0), (x0, y0 + dy)], fill=c, width=1)
        cx, cy = width // 2, height // 2
        draw.line([(cx - 6, cy), (cx - 2, cy)], fill=c, width=1)
        draw.line([(cx + 2, cy), (cx + 6, cy)], fill=c, width=1)
        draw.line([(cx, cy - 5), (cx, cy - 2)], fill=c, width=1)
        draw.line([(cx, cy + 2), (cx, cy + 5)], fill=c, width=1)

        out = io.BytesIO()
        dithered.save(out, format="PNG", optimize=True)
        return out.getvalue()


def main() -> int:
    if "--loop" in sys.argv:
        for line in sys.stdin:
            s = line.strip()
            if not s:
                continue
            try:
                if s.startswith("JPEG:"):
                    raw = base64.b64decode(s[5:])
                    out_bytes = convert_jpeg_upright(raw)
                else:
                    raw = base64.b64decode(s)
                    out_bytes = convert_jpeg_to_g2_png(raw)
                sys.stdout.write(base64.b64encode(out_bytes).decode("ascii") + "\n")
                sys.stdout.flush()
            except Exception as exc:
                sys.stdout.write("ERR:" + str(exc).replace("\n", " ") + "\n")
                sys.stdout.flush()
        return 0

    raw = sys.stdin.buffer.read()
    if "--jpeg-upright" in sys.argv:
        sys.stdout.buffer.write(convert_jpeg_upright(raw))
    else:
        sys.stdout.buffer.write(convert_jpeg_to_g2_png(raw))
    sys.stdout.buffer.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
