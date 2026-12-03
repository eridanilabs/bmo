#!/usr/bin/env python3
"""Draws the BMO face mockups in docs/face/ from the parameters in docs/face-design.md.

Original artwork: plain geometric shapes, no frames or colours sampled from the show.
Run `python3 docs/face/mockups.py` after changing the spec; it rewrites the SVGs.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field, replace
from pathlib import Path

OUT = Path(__file__).parent
SIZE = 480
FONT = "Montserrat, Arial, sans-serif"  # LVGL's built-in family

# Palette (see "Palette" in docs/face-design.md).
SCREEN = "#9FE2BF"
INK = "#1D2B28"
MOUTH = "#24564A"
TONGUE = "#5FB38C"
CHEEK = "#F4A3A3"
TEAR = "#5AA9E6"
BAND = "#86CFAE"
ALERT = "#C8463D"

# Geometry (see "Geometry").
EYE_Y = 190
EYE_DX = 75  # half the distance between eye centres
MOUTH_Y = 270


@dataclass
class Eye:
    w: float = 34
    h: float = 46
    shape: str = "oval"  # oval | wide | happy | line | x
    lid: float = 0.0  # 0 open .. 1 closed
    tilt: float = 0.0  # degrees; + droops the outer corner (sad), - the inner (angry)


@dataclass
class Brow:
    dy: float = -48  # from the eye centre
    angle: float = 0.0  # degrees; + raises the outer end
    w: float = 40


@dataclass
class Face:
    left: Eye = field(default_factory=Eye)
    right: Eye = field(default_factory=Eye)
    look: tuple[float, float] = (0, 0)
    brows: tuple[Brow | None, Brow | None] = (None, None)
    mouth: str = "smile"  # smile | frown | open | grin | o | wavy | tongue
    mouth_w: float = 96
    curve: float = 0.45  # -1 frown .. 1 smile, for smile/frown
    open: float = 0.0  # 0..1, for open/grin/o
    mouth_dx: float = 0
    offset: tuple[float, float] = (0, 0)
    cheeks: bool = False
    overlay: str = ""  # dots | question | zzz | level | tear | sparkle
    status: str = ""
    alert: bool = False
    caption: str = ""


def stroke(width: float) -> str:
    return f'fill="none" stroke="{INK}" stroke-width="{width}" stroke-linecap="round"'


def eye_svg(cx: float, cy: float, e: Eye, side: int) -> str:
    """side: -1 left, +1 right, so tilt mirrors."""
    if e.shape == "happy":  # upturned arc
        r = e.w * 0.62
        return (
            f'<path d="M{cx - r:.1f},{cy + r * 0.35:.1f} Q{cx:.1f},{cy - r * 1.05:.1f} '
            f'{cx + r:.1f},{cy + r * 0.35:.1f}" {stroke(9)}/>'
        )
    if e.shape == "line":
        r = e.w * 0.6
        return f'<line x1="{cx - r:.1f}" y1="{cy:.1f}" x2="{cx + r:.1f}" y2="{cy:.1f}" {stroke(9)}/>'
    if e.shape == "x":
        r = e.w * 0.55
        return "".join(
            f'<line x1="{cx - r:.1f}" y1="{cy - s * r:.1f}" x2="{cx + r:.1f}" '
            f'y2="{cy + s * r:.1f}" {stroke(10)}/>'
            for s in (1, -1)
        )
    w, h = e.w, e.h
    out = f'<ellipse cx="{cx:.1f}" cy="{cy:.1f}" rx="{w / 2:.1f}" ry="{h / 2:.1f}" fill="{INK}"/>'
    if e.shape == "wide":  # catch-light
        out += (
            f'<circle cx="{cx + w * 0.18:.1f}" cy="{cy - h * 0.2:.1f}" r="{w * 0.13:.1f}" '
            f'fill="{SCREEN}"/>'
        )
    if e.lid > 0 or e.tilt:
        # The lid is a screen-coloured block lowered over the top of the eye, rotated by tilt.
        top = cy - h / 2 - 2 + e.lid * h
        out += (
            f'<rect x="{cx - w:.1f}" y="{top - h * 1.5:.1f}" width="{w * 2:.1f}" '
            f'height="{h * 1.5:.1f}" fill="{SCREEN}" '
            f'transform="rotate({e.tilt * side:.1f} {cx:.1f} {top:.1f})"/>'
        )
    return out


def brow_svg(cx: float, cy: float, b: Brow, side: int) -> str:
    y = cy + b.dy
    a = math.radians(b.angle) * side
    dx, dy = math.cos(a) * b.w / 2, math.sin(a) * b.w / 2
    return (
        f'<line x1="{cx - dx:.1f}" y1="{y + dy:.1f}" x2="{cx + dx:.1f}" y2="{y - dy:.1f}" '
        f"{stroke(8)}/>"
    )


def mouth_svg(f: Face) -> str:
    cx, cy, w = 240 + f.mouth_dx, MOUTH_Y, f.mouth_w
    if f.mouth in ("smile", "frown"):
        sag = f.curve * 26  # sagitta: + dips down (smile), - bows up (frown)
        return (
            f'<path d="M{cx - w / 2:.1f},{cy:.1f} Q{cx:.1f},{cy + 2 * sag:.1f} '
            f'{cx + w / 2:.1f},{cy:.1f}" {stroke(9)}/>'
        )
    if f.mouth == "wavy":
        q = w / 4
        return (
            f'<path d="M{cx - 2 * q:.1f},{cy:.1f} q{q / 2:.1f},-10 {q:.1f},0 t{q:.1f},0 '
            f't{q:.1f},0 t{q:.1f},0" {stroke(8)}/>'
        )
    if f.mouth == "o":
        r = 10 + 14 * f.open
        return (
            f'<ellipse cx="{cx:.1f}" cy="{cy + 4:.1f}" rx="{r * 0.85:.1f}" ry="{r:.1f}" '
            f'fill="{MOUTH}" stroke="{INK}" stroke-width="6"/>'
        )
    if f.mouth == "open":  # speaking: a pill whose height follows the playback level
        h = 10 + 52 * f.open
        mw = w * (0.86 + 0.14 * f.open)
        y = cy - h / 2 + 6
        pill = (
            f'x="{cx - mw / 2:.1f}" y="{y:.1f}" width="{mw:.1f}" height="{h:.1f}" '
            f'rx="{min(h, mw) / 2:.1f}"'
        )
        tongue = ""
        if f.open > 0.35:
            th = h * 0.38
            tongue = (
                f'<ellipse cx="{cx:.1f}" cy="{y + h - th / 2 - 3:.1f}" rx="{mw * 0.27:.1f}" '
                f'ry="{th / 2:.1f}" fill="{TONGUE}"/>'
            )
        return (
            f'<rect {pill} fill="{MOUTH}"/>{tongue}'
            f'<rect {pill} fill="none" stroke="{INK}" stroke-width="6"/>'
        )
    if f.mouth in ("grin", "tongue"):  # the lower half of an ellipse
        d = 18 + 40 * f.open
        out = (
            f'<path d="M{cx - w / 2:.1f},{cy:.1f} A{w / 2:.1f},{d:.1f} 0 0 0 '
            f'{cx + w / 2:.1f},{cy:.1f} Z" fill="{MOUTH}" stroke="{INK}" stroke-width="6" '
            'stroke-linejoin="round"/>'
        )
        if f.mouth == "tongue":
            out += (
                f'<path d="M{cx + 4:.1f},{cy:.1f} v{d * 0.9:.1f} a14,14 0 0 0 28,0 '
                f'v{-d * 0.9:.1f} Z" fill="{TONGUE}" stroke="{INK}" stroke-width="5"/>'
            )
        else:
            out += (
                f'<ellipse cx="{cx:.1f}" cy="{cy + d * 0.62:.1f}" rx="{w * 0.22:.1f}" '
                f'ry="{d * 0.3:.1f}" fill="{TONGUE}"/>'
            )
        return out
    raise ValueError(f.mouth)


def overlay_svg(f: Face) -> str:
    if f.overlay == "dots":  # one frame of the cycle: the middle dot is up
        return "".join(
            f'<circle cx="{240 + (i - 1) * 26}" cy="{332 - (6 if i == 1 else 0)}" r="7" '
            f'fill="{INK}" opacity="{1 if i == 1 else 0.45}"/>'
            for i in range(3)
        )
    if f.overlay == "question":
        return (
            f'<text x="368" y="138" font-family="{FONT}" font-size="72" font-weight="bold" '
            f'fill="{INK}">?</text>'
        )
    if f.overlay == "zzz":
        return "".join(
            f'<text x="{340 + i * 26}" y="{140 - i * 30}" font-family="{FONT}" '
            f'font-size="{26 + i * 8}" font-weight="bold" fill="{INK}" '
            f'opacity="{0.5 + i * 0.25}">z</text>'
            for i in range(3)
        )
    if f.overlay == "level":  # mic level bars, one frame
        return "".join(
            f'<rect x="{240 + (i - 2) * 18 - 5}" y="{336 - h / 2:.0f}" width="10" height="{h}" '
            f'rx="5" fill="{INK}" opacity="0.8"/>'
            for i, h in enumerate((10, 22, 34, 22, 10))
        )
    if f.overlay == "tear":
        x, y = 240 - EYE_DX + 10, EYE_Y + 40
        return (
            f'<path d="M{x},{y} q-11,18 0,26 q11,-8 0,-26 Z" fill="{TEAR}" stroke="{INK}" '
            'stroke-width="3"/>'
        )
    if f.overlay == "sparkle":
        x, y = 240 + EYE_DX + 54, EYE_Y - 52
        return (
            f'<path d="M{x},{y - 16} L{x + 4},{y - 4} L{x + 16},{y} L{x + 4},{y + 4} '
            f'L{x},{y + 16} L{x - 4},{y + 4} L{x - 16},{y} L{x - 4},{y - 4} Z" fill="{INK}"/>'
        )
    return ""


def chrome_svg(f: Face) -> str:
    out = ""
    if f.status:
        w = 28 + 11.5 * len(f.status)
        out += (
            f'<rect x="{240 - w / 2:.0f}" y="24" width="{w:.0f}" height="38" rx="19" '
            f'fill="{ALERT if f.alert else INK}"/>'
            f'<text x="240" y="50" text-anchor="middle" font-family="{FONT}" font-size="20" '
            f'fill="{"#FFFFFF" if f.alert else SCREEN}">{f.status}</text>'
        )
    if f.caption:
        out += (
            f'<rect x="24" y="380" width="432" height="76" rx="18" fill="{BAND}"/>'
            f'<text x="240" y="426" text-anchor="middle" font-family="{FONT}" font-size="24" '
            f'fill="{INK}">{f.caption}</text>'
        )
    return out


def face_svg(f: Face) -> str:
    ox, oy = f.offset
    lx, ly = f.look
    parts = []
    for side, e, b in ((-1, f.left, f.brows[0]), (1, f.right, f.brows[1])):
        cx, cy = 240 + side * EYE_DX + lx, EYE_Y + ly
        parts.append(eye_svg(cx, cy, e, side))
        if b:
            parts.append(brow_svg(cx, cy, b, side))
    if f.cheeks:
        parts += [
            f'<ellipse cx="{240 + s * (EYE_DX + 22)}" cy="{EYE_Y + 52}" rx="22" ry="12" '
            f'fill="{CHEEK}" opacity="0.6"/>'
            for s in (-1, 1)
        ]
    parts.append(mouth_svg(f))
    parts.append(overlay_svg(f))
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{SIZE}" height="{SIZE}" '
        f'viewBox="0 0 {SIZE} {SIZE}">'
        f'<rect width="{SIZE}" height="{SIZE}" fill="{SCREEN}"/>'
        f'<g transform="translate({ox} {oy})">{"".join(parts)}</g>'
        f"{chrome_svg(f)}</svg>"
    )


N = Face()
WIDE = Eye(w=40, h=58, shape="wide")
HAPPY = Eye(shape="happy")
SAD_EYE = Eye(h=42, lid=0.15, tilt=18)
STATES: dict[str, Face] = {
    "neutral": N,
    "listening": replace(N, left=WIDE, right=WIDE, overlay="level", mouth="o", open=0.1),
    "heard": replace(N, left=HAPPY, right=HAPPY, offset=(0, 10), curve=0.8),
    "thinking": replace(
        N,
        look=(14, -14),
        curve=0.05,
        mouth_w=52,
        mouth_dx=16,
        overlay="dots",
        status="Running command",
    ),
    "speaking": replace(N, mouth="open", open=0.7, caption="I ran the tests. All 42 passed."),
    "questioning": replace(
        N,
        right=Eye(w=38, h=56),
        brows=(Brow(dy=-40, angle=-6), Brow(dy=-62, angle=14)),
        mouth="wavy",
        mouth_w=52,
        mouth_dx=10,
        overlay="question",
        status="Yes or no?",
    ),
    "happy": replace(N, left=HAPPY, right=HAPPY, mouth="grin", open=0.4, cheeks=True),
    "sad": replace(
        N,
        left=SAD_EYE,
        right=SAD_EYE,
        look=(0, 8),
        mouth="frown",
        curve=-0.55,
        mouth_w=80,
        status="Error",
        alert=True,
        caption="I couldn't come up with an answer",
    ),
    "crying": replace(
        N, left=SAD_EYE, right=SAD_EYE, look=(0, 8), mouth="wavy", mouth_w=64, overlay="tear"
    ),
    "error": replace(
        N,
        left=Eye(shape="x"),
        right=Eye(shape="x"),
        mouth="wavy",
        mouth_w=60,
        status="Error",
        alert=True,
        caption="Can't reach the server.",
    ),
    "sleepy": replace(N, left=Eye(shape="line"), right=Eye(shape="line"), mouth="o", overlay="zzz"),
    "surprised": replace(N, left=WIDE, right=WIDE, mouth="o", open=1.0),
    "angry": replace(
        N,
        left=Eye(h=40, tilt=-20, lid=0.1),
        right=Eye(h=40, tilt=-20, lid=0.1),
        brows=(Brow(dy=-36, angle=22), Brow(dy=-36, angle=22)),
        mouth="frown",
        curve=-0.3,
        mouth_w=70,
    ),
    "winking": replace(N, right=HAPPY, curve=0.7, overlay="sparkle"),
    "silly": replace(N, left=Eye(w=42, h=58), right=Eye(w=26, h=34), mouth="tongue", open=0.2),
    "loving": replace(N, left=HAPPY, right=HAPPY, cheeks=True, curve=0.7, overlay="sparkle"),
}


def main() -> None:
    for name, f in STATES.items():
        (OUT / f"{name}.svg").write_text(face_svg(f) + "\n")
    # Contact sheet: four labelled tiles per row at 40 %.
    cols, scale, pad, label = 4, 0.4, 12, 26
    tile = SIZE * scale
    rows = math.ceil(len(STATES) / cols)
    w = cols * (tile + pad) + pad
    h = rows * (tile + pad + label) + pad
    tiles = []
    for i, (name, f) in enumerate(STATES.items()):
        x = pad + (i % cols) * (tile + pad)
        y = pad + (i // cols) * (tile + pad + label)
        inner = face_svg(f).split(">", 1)[1].rsplit("</svg>", 1)[0]
        tiles.append(
            f'<g transform="translate({x:.0f} {y:.0f})">'
            f'<svg width="{tile:.0f}" height="{tile:.0f}" viewBox="0 0 {SIZE} {SIZE}">{inner}</svg>'
            f'<text x="{tile / 2:.0f}" y="{tile + 19:.0f}" text-anchor="middle" '
            f'font-family="{FONT}" font-size="16" fill="{INK}">{name}</text></g>'
        )
    (OUT / "sheet.svg").write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{w:.0f}" height="{h:.0f}" '
        f'viewBox="0 0 {w:.0f} {h:.0f}"><rect width="100%" height="100%" fill="#FFFFFF"/>'
        + "".join(tiles)
        + "</svg>\n"
    )


if __name__ == "__main__":
    main()
