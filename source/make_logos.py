"""Replace PokeRogue's logo files (marked NO-REUSE: they would imply endorsement) with plain fan-project logos.

    python3 scripts/make_logos.py <dist dir> <font.ttf>
"""
import sys

from PIL import Image, ImageDraw, ImageFont

dist, font_path = sys.argv[1], sys.argv[2]


def text_logo(size, text, sub=None):
    w, h = size
    im = Image.new("RGBA", size, (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    fs = max(8, int(h * (0.62 if sub else 0.8)))
    f = ImageFont.truetype(font_path, fs)
    while d.textlength(text, font=f) > w - 4 and fs > 6:
        fs -= 1
        f = ImageFont.truetype(font_path, fs)
    tw = d.textlength(text, font=f)
    bb = d.textbbox((0, 0), text, font=f)
    y = 1 - bb[1] if sub else (h - (bb[3] - bb[1])) / 2 - bb[1]
    for dx, dy in [(-1, 0), (1, 0), (0, -1), (0, 1), (1, 1)]:
        d.text(((w - tw) / 2 + dx, y + dy), text, font=f, fill=(40, 40, 60, 255))
    d.text(((w - tw) / 2, y), text, font=f, fill=(255, 210, 63, 255))
    if sub:
        sf = ImageFont.truetype(font_path, max(6, int(h * 0.3)))
        sw = d.textlength(sub, font=sf)
        d.text(((w - sw) / 2, h - int(h * 0.36)), sub, font=sf, fill=(230, 233, 240, 255))
    return im


def square_logo(n):
    im = Image.new("RGBA", (n, n), (20, 24, 34, 255))
    d = ImageDraw.Draw(im)
    pad = n // 10
    d.rectangle([pad, pad, n - pad, n - pad], outline=(255, 210, 63, 255), width=max(2, n // 32))
    f = ImageFont.truetype(font_path, n // 3)
    tw = d.textlength("AI", font=f)
    d.text(((n - tw) / 2, n / 2 - n / 6), "AI", font=f, fill=(255, 210, 63, 255))
    return im


title = text_logo((150, 33), "PokeRogue AI")
title.save(f"{dist}/images/logo.png")
title.save(f"{dist}/images/logo_fake.png")
square_logo(128).save(f"{dist}/logo128.png")
square_logo(512).save(f"{dist}/logo512.png")
print("replaced logos in", dist)
