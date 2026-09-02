#!/usr/bin/env python3
"""Process a generated avatar sprite sheet into transparent state assets."""

from __future__ import annotations

import argparse
from collections import deque
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--prefix", required=True)
    parser.add_argument("--states", default="idle,thinking,focused,speaking")
    parser.add_argument("--frames", type=int, default=4)
    parser.add_argument("--rounded-bust", action="store_true")
    parser.add_argument("--canvas-size", type=int, default=900)
    parser.add_argument("--web-size", type=int, default=420)
    return parser.parse_args()


def is_checker_matte(pixel: tuple[int, int, int, int]) -> bool:
    red, green, blue, alpha = pixel
    average = (red + green + blue) / 3
    return alpha > 0 and max(red, green, blue) - min(red, green, blue) < 24 and 188 <= average <= 255


def remove_edge_connected_matte(image: Image.Image) -> Image.Image:
    rgba = image.convert("RGBA")
    width, height = rgba.size
    pixels = rgba.load()
    visited = bytearray(width * height)
    queue: deque[tuple[int, int]] = deque()

    def enqueue_if_matte(x: int, y: int) -> None:
        index = y * width + x
        if not visited[index] and is_checker_matte(pixels[x, y]):
            visited[index] = 1
            queue.append((x, y))

    for x in range(width):
        enqueue_if_matte(x, 0)
        enqueue_if_matte(x, height - 1)
    for y in range(height):
        enqueue_if_matte(0, y)
        enqueue_if_matte(width - 1, y)

    while queue:
        x, y = queue.popleft()
        for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
            if 0 <= nx < width and 0 <= ny < height:
                enqueue_if_matte(nx, ny)

    alpha = Image.new("L", (width, height), 255)
    alpha_pixels = alpha.load()
    for y in range(height):
        row = y * width
        for x in range(width):
            if visited[row + x]:
                alpha_pixels[x, y] = 0

    alpha = alpha.filter(ImageFilter.MinFilter(3)).filter(ImageFilter.GaussianBlur(0.35))
    alpha = alpha.point(lambda value: 0 if value < 198 else 255)
    rgba.putalpha(alpha)
    return rgba


def fit_to_canvas(image: Image.Image, canvas_size: int) -> Image.Image:
    alpha = image.getchannel("A")
    bbox = alpha.getbbox()
    crop = image.crop(bbox) if bbox else image
    canvas = Image.new("RGBA", (canvas_size, canvas_size), (0, 0, 0, 0))
    scale = min(canvas_size * 0.92 / crop.width, canvas_size * 0.97 / crop.height)
    resized = crop.resize(
        (int(crop.width * scale), int(crop.height * scale)),
        Image.Resampling.LANCZOS,
    )
    canvas.alpha_composite(
        resized,
        ((canvas_size - resized.width) // 2, canvas_size - resized.height + 8),
    )
    return canvas


def portrait_mask(size: tuple[int, int]) -> Image.Image:
    width, height = size
    oval = Image.new("L", size, 0)
    draw = ImageDraw.Draw(oval)
    draw.ellipse(
        (
            int(width * 0.02),
            int(-height * 0.04),
            int(width * 0.98),
            int(height * 1.02),
        ),
        fill=255,
    )
    oval = oval.filter(ImageFilter.GaussianBlur(1.2))

    fade = Image.new("L", size, 255)
    fade_pixels = fade.load()
    start = int(height * 0.84)
    for y in range(start, height):
        t = (y - start) / max(1, height - start)
        alpha = int(255 * (1 - t**2.2))
        for x in range(width):
            fade_pixels[x, y] = alpha

    return ImageChops.multiply(oval, fade)


def apply_rounded_bust(image: Image.Image) -> Image.Image:
    rgba = image.convert("RGBA")
    mask = portrait_mask(rgba.size)
    rgba.putalpha(ImageChops.multiply(rgba.getchannel("A"), mask))
    return rgba


def add_shadow(image: Image.Image) -> Image.Image:
    shadow = Image.new("RGBA", image.size, (0, 0, 0, 0))
    shadow_alpha = image.getchannel("A").filter(ImageFilter.GaussianBlur(12))
    shadow_alpha = shadow_alpha.point(lambda value: int(value * 0.16))
    shadow.putalpha(shadow_alpha)

    result = Image.new("RGBA", image.size, (0, 0, 0, 0))
    result.alpha_composite(shadow, (0, 7))
    result.alpha_composite(image)
    return result


def save_active_webp(frames: list[Image.Image], output_path: Path) -> None:
    if len(frames) < 4:
        return
    thinking, focused, speaking = frames[1], frames[2], frames[3]
    sequence = [thinking, thinking, focused, speaking, focused, thinking]
    sequence[0].save(
        output_path,
        save_all=True,
        append_images=sequence[1:],
        duration=[260, 220, 180, 210, 180, 230],
        loop=0,
        quality=88,
        method=6,
        lossless=False,
    )


def main() -> None:
    args = parse_args()
    states = [state.strip() for state in args.states.split(",") if state.strip()]
    if len(states) != args.frames:
        raise SystemExit("--states count must match --frames")

    args.output_dir.mkdir(parents=True, exist_ok=True)
    sheet = Image.open(args.input).convert("RGBA")
    frame_width = sheet.width // args.frames
    processed_frames: list[Image.Image] = []

    for index, state in enumerate(states):
        raw = sheet.crop((index * frame_width, 0, (index + 1) * frame_width, sheet.height))
        frame = fit_to_canvas(remove_edge_connected_matte(raw), args.canvas_size)
        if args.rounded_bust:
            frame = apply_rounded_bust(frame)
        output = args.output_dir / f"{args.prefix}-{state}.png"
        frame.save(output, optimize=True)
        processed_frames.append(add_shadow(frame).resize((args.web_size, args.web_size), Image.Resampling.LANCZOS))

    idle = processed_frames[0]
    idle.save(args.output_dir / f"{args.prefix}.png", optimize=True)
    idle.save(args.output_dir / f"{args.prefix}-idle.webp", quality=88, method=6)
    save_active_webp(processed_frames, args.output_dir / f"{args.prefix}-active.webp")

    for path in sorted(args.output_dir.glob(f"{args.prefix}*")):
        print(f"{path.name}\t{path.stat().st_size}")


if __name__ == "__main__":
    main()
