#!/usr/bin/env python3
"""Deterministic generator for Ledger Apple app icons (iOS 1024x1024 + macOS iconset).

All outputs are strict 8-bit/color RGB PNGs with NO alpha channel (required by App Store Connect).
Colors follow Ledger's Design System deep cobalt blue palette (#204D88 / #295E9E / #74A8F0).
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

APPLE_DIR = Path(__file__).resolve().parent.parent
ICONSET_DIR = APPLE_DIR / "Resources" / "Assets.xcassets" / "AppIcon.appiconset"

# Render at 2x master resolution for crisp anti-aliasing, then downsample via Lanczos.
MASTER_SIZE = 2048

MAC_SLOTS = [
    ("icon_16x16.png", "16x16", "1x", 16),
    ("icon_16x16@2x.png", "16x16", "2x", 32),
    ("icon_32x32.png", "32x32", "1x", 32),
    ("icon_32x32@2x.png", "32x32", "2x", 64),
    ("icon_128x128.png", "128x128", "1x", 128),
    ("icon_128x128@2x.png", "128x128", "2x", 256),
    ("icon_256x256.png", "256x256", "1x", 256),
    ("icon_256x256@2x.png", "256x256", "2x", 512),
    ("icon_512x512.png", "512x512", "1x", 512),
    ("icon_512x512@2x.png", "512x512", "2x", 1024),
]


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def render_background(size: int) -> Image.Image:
    """Deep cobalt diagonal gradient (#2B62A4 -> #204D88 -> #15345E) with subtle upper-left glow."""
    # Generate smooth gradient at 256x256 then upscale bicubically (fast & zero banding).
    grid = 256
    bg = Image.new("RGB", (grid, grid))
    px = bg.load()

    c_top = (43, 98, 164)     # #2B62A4 (subtle lifted cobalt)
    c_mid = (32, 77, 136)     # #204D88 (Ledger primary brand cobalt)
    c_bot = (20, 49, 89)      # #143159 (deep grounded navy)
    glow_color = (116, 168, 240)  # #74A8F0 (Ledger dark-mode accent)

    for y in range(grid):
        ny = y / (grid - 1)
        for x in range(grid):
            nx = x / (grid - 1)
            # Diagonal blend from top-left to bottom-right
            t = max(0.0, min(1.0, 0.35 * nx + 0.65 * ny))
            if t < 0.5:
                u = t * 2.0
                r = lerp(c_top[0], c_mid[0], u)
                g = lerp(c_top[1], c_mid[1], u)
                b = lerp(c_top[2], c_mid[2], u)
            else:
                u = (t - 0.5) * 2.0
                r = lerp(c_mid[0], c_bot[0], u)
                g = lerp(c_mid[1], c_bot[1], u)
                b = lerp(c_mid[2], c_bot[2], u)

            # Soft upper-left studio radial light
            dx = (nx - 0.24) * 1.15
            dy = (ny - 0.20) * 1.15
            dist = math.sqrt(dx * dx + dy * dy)
            glow = max(0.0, 1.0 - dist / 0.85)
            glow = (glow * glow) * 0.14
            r = lerp(r, glow_color[0], glow)
            g = lerp(g, glow_color[1], glow)
            b = lerp(b, glow_color[2], glow)

            px[x, y] = (int(round(r)), int(round(g)), int(round(b)))

    return bg.resize((size, size), Image.Resampling.BICUBIC)


def draw_thick_segment(
    draw: ImageDraw.ImageDraw,
    p1: tuple[float, float],
    p2: tuple[float, float],
    width: float,
    fill: tuple[int, int, int, int],
    round_caps: bool = True,
) -> None:
    """Draw a high-precision antialiased thick line segment with exact rounded endcaps."""
    draw.line([p1, p2], fill=fill, width=int(round(width)))
    if round_caps:
        r = width / 2.0
        for cx, cy in (p1, p2):
            draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=fill)


def render_master() -> Image.Image:
    s = MASTER_SIZE
    base = render_background(s).convert("RGBA")

    # 1. Subtle architectural ledger guide hairlines in upper-right quadrant (quiet depth, never noisy)
    overlay = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)

    line_x0 = int(s * 0.43)
    line_x1 = int(s * 0.77)
    for frac in (0.31, 0.45, 0.59):
        ly = int(s * frac)
        od.line([(line_x0, ly), (line_x1, ly)], fill=(180, 212, 252, 26), width=int(s * 0.004))

    base = Image.alpha_composite(base, overlay)

    # 2. Soft drop shadow layer for the primary mark
    shadow = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)

    # Primary geometric "L" mark echoing web/index.html favicon (M10 6V24H23), optically centered
    stroke = s * 0.112
    l_x = s * 0.295
    l_top = s * 0.250
    l_bot = s * 0.740
    l_right = s * 0.745

    shadow_off = s * 0.015
    shadow_col = (10, 26, 52, 92)

    # Shadow of L
    draw_thick_segment(sd, (l_x, l_top + shadow_off), (l_x, l_bot + shadow_off), stroke, shadow_col)
    draw_thick_segment(sd, (l_x, l_bot + shadow_off), (l_right, l_bot + shadow_off), stroke, shadow_col)

    # Ascending financial ledger balance polyline in the upper-right quadrant
    trend_w = s * 0.064
    t_p0 = (s * 0.445, s * 0.575)
    t_p1 = (s * 0.555, s * 0.468)
    t_p2 = (s * 0.625, s * 0.520)
    t_p3 = (s * 0.742, s * 0.342)

    for a, b in ((t_p0, t_p1), (t_p1, t_p2), (t_p2, t_p3)):
        draw_thick_segment(
            sd,
            (a[0], a[1] + shadow_off),
            (b[0], b[1] + shadow_off),
            trend_w,
            (10, 26, 52, 72),
        )
    dot_r = s * 0.056
    sd.ellipse(
        (t_p3[0] - dot_r, t_p3[1] + shadow_off - dot_r, t_p3[0] + dot_r, t_p3[1] + shadow_off + dot_r),
        fill=(10, 26, 52, 84),
    )

    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=s * 0.018))
    base = Image.alpha_composite(base, shadow)

    # 3. Soft glow behind the focal terminal dot
    glow = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    glow_r = s * 0.095
    gd.ellipse(
        (t_p3[0] - glow_r, t_p3[1] - glow_r, t_p3[0] + glow_r, t_p3[1] + glow_r),
        fill=(130, 182, 247, 115),
    )
    glow = glow.filter(ImageFilter.GaussianBlur(radius=s * 0.028))
    base = Image.alpha_composite(base, glow)

    # 4. Foreground mark layer
    fg = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    fd = ImageDraw.Draw(fg)

    # Crisp white geometric L (ledger axis)
    white = (255, 255, 255, 255)
    draw_thick_segment(fd, (l_x, l_top), (l_x, l_bot), stroke, white)
    draw_thick_segment(fd, (l_x, l_bot), (l_right, l_bot), stroke, white)

    # Ascending ledger balance polyline in luminous sky cobalt (#82B6F7)
    accent = (130, 182, 247, 255)
    draw_thick_segment(fd, t_p0, t_p1, trend_w, accent)
    draw_thick_segment(fd, t_p1, t_p2, trend_w, accent)
    draw_thick_segment(fd, t_p2, t_p3, trend_w, accent)

    # Clean focal terminal dot (echoes the "Ledger." brand dot)
    fd.ellipse(
        (t_p3[0] - dot_r, t_p3[1] - dot_r, t_p3[0] + dot_r, t_p3[1] + dot_r),
        fill=white,
    )

    base = Image.alpha_composite(base, fg)

    # Flatten strictly to opaque RGB (ZERO alpha channel for App Store Connect compliance).
    rgb = Image.new("RGB", (s, s), (32, 77, 136))
    rgb.paste(base, mask=base.split()[3])
    return rgb


def save_opaque_rgb_png(master: Image.Image, size: int, dest: Path) -> None:
    resized = master.resize((size, size), Image.Resampling.LANCZOS).convert("RGB")
    assert resized.mode == "RGB", f"Expected RGB mode, got {resized.mode}"
    resized.save(dest, format="PNG", optimize=True)


def write_contents_json() -> None:
    images: list[dict[str, str]] = [
        {
            "filename": "AppIcon.png",
            "idiom": "universal",
            "platform": "ios",
            "size": "1024x1024",
        }
    ]
    for filename, size_label, scale, _ in MAC_SLOTS:
        images.append(
            {
                "filename": filename,
                "idiom": "mac",
                "scale": scale,
                "size": size_label,
            }
        )
    payload = {
        "images": images,
        "info": {
            "author": "xcode",
            "version": 1,
        },
    }
    (ICONSET_DIR / "Contents.json").write_text(
        json.dumps(payload, indent=2) + "\n",
        encoding="utf-8",
    )


def main() -> None:
    ICONSET_DIR.mkdir(parents=True, exist_ok=True)
    master = render_master()

    # iOS universal 1024x1024 opaque RGB PNG
    save_opaque_rgb_png(master, 1024, ICONSET_DIR / "AppIcon.png")

    # macOS full multi-resolution opaque RGB PNGs
    for filename, _, _, px_size in MAC_SLOTS:
        save_opaque_rgb_png(master, px_size, ICONSET_DIR / filename)

    write_contents_json()
    print(f"Generated Ledger AppIcon set in {ICONSET_DIR}")


if __name__ == "__main__":
    main()
