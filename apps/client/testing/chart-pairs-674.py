# Builds the before | after | Fish sample pairs of the chart restyle (#674) from the AppKit captures of
# UsageChartShots.test.tsx (2x Retina; halved here). Light has all three panels; the Fish samples are light only,
# so dark pairs are before | after.
#   uv run --with pillow python apps/client/testing/chart-pairs-674.py <before-dir> <after-dir> <samples-dir> <out-dir>
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

before, after, samples, out = (Path(p) for p in sys.argv[1:5])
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

# name, before file, after file, sample file, crop box at 1x, panel height
STATES = [
    ("cost-hover", "cost-hover", "cost-hover", "fish-charts-stacked-bar.png", (150, 205, 1000, 590), 380),
    ("cost-legend-focus", None, "cost-legend-focus", "fish-charts-stacked-bar.png", (150, 205, 1000, 590), 380),
    ("cost-90d-hover", "cost-90d-hover", "cost-90d-hover", "fish-charts-stacked-bar.png", (150, 205, 1000, 590), 380),
    ("tokens-7d", "tokens-7d", "tokens-7d", "fish-charts-bar-average.png", (150, 205, 1000, 590), 380),
    ("limits", "limits", "limits", "fish-charts-donut.png", (210, 60, 1240, 600), 440),
    ("empty-breakdowns", "cost-empty-breakdowns", "cost-empty-breakdowns", "fish-charts-stacked-bar.png", (150, 30, 1290, 780), 500),
    ("primitives-line-hover", None, "prims-line-hover", "fish-charts-line-area.png", (20, 20, 1080, 340), 320),
    ("primitives-stacked-forecast", None, "prims-stacked-hover", "fish-charts-stacked-bar.png", (20, 645, 1080, 1000), 360),
]
for scheme, bg in (("light", (251, 250, 249)), ("dark", (29, 29, 28))):
    for name, b, a, s, box, height in STATES:
        panels = []
        if b is not None:
            panels.append(panel(load(before / f"{scheme}-{b}.png").crop(box), "before (origin/main)", height, bg))
        else:
            panels.append(panel(Image.new("RGB", (box[2] - box[0], box[3] - box[1]), bg), "before: none", height, bg))
        panels.append(panel(load(after / f"{scheme}-{a}.png").crop(box), "after", height, bg))
        if scheme == "light":
            panels.append(panel(Image.open(samples / s).convert("RGB"), "Fish Charts sample", height, bg))
        row(panels, bg).save(out / f"{scheme}-{name}-pair.png", optimize=True)
# The full pages after, 1x, for both appearances.
for scheme in ("light", "dark"):
    for a in ("cost-hover", "limits"):
        load(after / f"{scheme}-{a}.png").save(out / f"{scheme}-{a}-after.png", optimize=True)
print("ok", len(list(out.glob("*.png"))))
