# Builds the before | after | reference pairs of the in-thread chart restyle (#674) from the AppKit captures of
# InThreadChartShots.test.tsx (2x Retina; halved here). The reference is the Desktop-Charts.png board crop (light and dark
# alike: the board is drawn light) or a Fish sample image (light only); a state with neither has "before | after".
#   uv run --with pillow python apps/client/testing/inthread-pairs-674.py <before-dir> <after-dir> <samples-dir> <board.png> <out-dir>
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

before, after, samples, board, out = (Path(p) for p in sys.argv[1:6])
out.mkdir(parents=True, exist_ok=True)
FONT = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 14)


def load(path):
    im = Image.open(path).convert("RGB")
    return im.resize((im.width // 2, im.height // 2), Image.LANCZOS)


def panel(im, label, height, bg):
    im = im.resize((round(im.width * height / im.height), height), Image.LANCZOS)
    canvas = Image.new("RGB", (im.width, height + 26), bg)
    ImageDraw.Draw(canvas).text((6, 5), label, fill=(120, 110, 106) if bg[0] > 128 else (200, 190, 185), font=FONT)
    canvas.paste(im, (0, 26))
    return canvas


def row(panels, bg):
    gap = 12
    w = sum(p.width for p in panels) + gap * (len(panels) - 1)
    h = max(p.height for p in panels)
    canvas = Image.new("RGB", (w, h), bg)
    x = 0
    for p in panels:
        canvas.paste(p, (x, 0))
        x += p.width + gap
    return canvas


BOARD = Image.open(board).convert("RGB")
# name, capture, crop box of the capture at 1x (the chart card, before and after: they differ in height), board crop, Fish sample, panel height
STATES = [
    ("line", "rest", (470, 545, 1250, 918), (470, 415, 1250, 795), (40, 413, 940, 771), "fish-charts-line-area.png", 380),
    ("line-hover", "line-hover", (470, 545, 1250, 918), (470, 415, 1250, 795), (40, 413, 940, 771), "fish-charts-line-area.png", 380),
    ("bars", "rest", (470, 1585, 1250, 1748), (470, 1466, 1250, 1665), (40, 1140, 478, 1315), None, 200),
    ("bars-hover", "bars-hover", (470, 1585, 1250, 1748), (470, 1466, 1250, 1665), (40, 1140, 478, 1315), None, 200),
    ("area", "rest", (470, 2197, 1250, 2560), (470, 2112, 1250, 2541), None, "fish-charts-line-area.png", 380),
    ("area-hover", "area-hover", (470, 2197, 1250, 2560), (470, 2112, 1250, 2541), None, None, 380),
    ("fallback", "rest", (470, 2698, 1250, 3150), (470, 2673, 1250, 3150), (500, 1449, 940, 1573), None, 330),
    ("streaming", "streaming", (470, 445, 1250, 670), (470, 445, 1250, 670), (40, 1449, 478, 1621), None, 190),
    ("streamed", "streamed", (470, 190, 1250, 700), (470, 190, 1250, 700), None, None, 300),
]
for scheme, bg in (("light", (251, 250, 249)), ("dark", (29, 29, 28))):
    for name, cap, box_b, box_a, board_box, sample, height in STATES:
        panels = [panel(load(before / f"{scheme}-{cap}.png").crop(box_b), "before (origin/main)", height, bg), panel(load(after / f"{scheme}-{cap}.png").crop(box_a), "after", height, bg)]
        if scheme == "light":
            if board_box:
                panels.append(panel(BOARD.crop(board_box), "Desktop-Charts.png", height, bg))
            if sample:
                panels.append(panel(Image.open(samples / sample).convert("RGB"), "Fish Charts sample", height, bg))
        # before | after on the first line, the references (board crop, Fish sample) under them.
        rows = [row(panels[:2], bg)] + ([row(panels[2:], bg)] if len(panels) > 2 else [])
        sheet = Image.new("RGB", (max(r.width for r in rows), sum(r.height for r in rows) + 12 * (len(rows) - 1)), bg)
        y = 0
        for r in rows:
            sheet.paste(r, (0, y))
            y += r.height + 12
        sheet.save(out / f"{scheme}-{name}-pair.png", optimize=True)
print("ok", len(list(out.glob("*.png"))))
