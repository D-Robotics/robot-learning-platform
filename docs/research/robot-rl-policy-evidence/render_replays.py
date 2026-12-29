"""Render the exported 50 Hz evidence at real time, without a robot model."""

import argparse
import json
from functools import lru_cache
from pathlib import Path
import subprocess

from PIL import Image, ImageDraw, ImageFont

WIDTH, HEIGHT = 1280, 720
BG, PANEL = "#102027", "#172b33"
WHITE, MUTED = "#eef5ee", "#a1babf"
TEAL, AMBER, GRID = "#7cf0bc", "#ffbb83", "#39545d"


@lru_cache(maxsize=None)
def font(size):
    try:
        return ImageFont.truetype("DejaVuSans.ttf", size)
    except OSError:
        return ImageFont.load_default(size=size)


def label(draw, position, value, size=20, fill=WHITE):
    draw.text(position, value, font=font(size), fill=fill)


def graph(draw, box, shown, all_rows, horizontal, vertical, y_limits=None):
    left, top, right, bottom = box
    start = all_rows[0][horizontal]
    end = max(all_rows[-1][horizontal], start + 0.1)
    values = [row[vertical] for row in all_rows]
    low, high = y_limits or (min(-0.12, min(values)), max(0.12, max(values)))

    def point(x, y):
        return (left + (x - start) / (end - start) * (right - left),
                bottom - (min(high, max(low, y)) - low) / (high - low) * (bottom - top))

    for value in range(5):
        yy = top + value * (bottom - top) / 4
        draw.line([(left, yy), (right, yy)], fill=GRID)
    if len(shown) > 1:
        draw.line([point(row[horizontal], row[vertical]) for row in shown], fill=TEAL, width=4)
    px, py = point(shown[-1][horizontal], shown[-1][vertical])
    draw.ellipse((px - 5, py - 5, px + 5, py + 5), fill=WHITE)
    return point


def frame(kind, chapter, index, total, offset):
    rows = chapter["samples"]
    shown = rows[:offset + 1]
    tick, x, y, speed, sway, tilt, active = shown[-1]
    img = Image.new("RGB", (WIDTH, HEIGHT), BG)
    d = ImageDraw.Draw(img)
    title = "RDKDino / repeated force" if kind == "repeated_force" else "RDKDino / terrain"
    label(d, (38, 23), title, 34)
    label(d, (930, 33), f"RUN {index}/{total}   •   {tick / 50:05.2f} s", 22)
    label(d, (39, 75), f"{chapter['label']}   •   captured MuJoCo telemetry   •   original speed", 20, MUTED)

    for bounds in ((38, 115, 795, 528), (815, 115, 1241, 528), (38, 548, 1241, 681)):
        d.rounded_rectangle(bounds, radius=15, fill=PANEL)
    label(d, (64, 142), "Forward velocity", 24)
    label(d, (64, 179), f"measured {speed:+.3f} m/s   /   target {chapter['target_mps']:.2f} m/s", 20, MUTED)
    point = graph(d, (66, 236, 769, 461), shown, rows, 0, 3, (-0.35, 0.55))
    target_y = point(rows[0][0], chapter["target_mps"])[1]
    d.line([(66, target_y), (769, target_y)], fill="#79b1bd", width=2)
    for e in chapter.get("events", []):
        px = point(e["tick"], 0)[0]
        d.line([(px, 467), (px, 484)], fill=AMBER, width=3)
    label(d, (64, 493), "Time →", 18, MUTED)
    label(d, (841, 142), "Ground track", 24)
    label(d, (841, 178), f"x {x:+.2f} m   y {y:+.2f} m", 20, MUTED)
    graph(d, (843, 249, 1208, 432), shown, rows, 1, 2)
    label(d, (842, 466), f"tilt {tilt:.1f}°   /   lateral {sway:+.3f} m/s", 19, MUTED)

    events = chapter.get("events", [])
    last = next((e for e in reversed(events) if e["tick"] <= tick), None)
    if last:
        recovered = tick >= last["tick"] + 10 + round(50 * last["recovery_s"])
        state = "Force active" if active else ("Recovered" if recovered else "Recovering")
        label(d, (64, 569), f"{state}   •   {last['direction'].replace('_', ' ')}   •   {last['strength_bw']:.2f} bodyweights", 26,
              AMBER if active else TEAL)
        label(d, (64, 620), f"Force onset {last['tick']/50:.2f} s   |   recovery window {last['recovery_s']:.2f} s", 20, MUTED)
    elif events:
        label(d, (64, 578), "Walking before first disturbance", 26)
    else:
        crossed = tick >= chapter["crossing_tick"]
        label(d, (64, 569), "Finish crossed" if crossed else "Traversing course", 26, TEAL)
        label(d, (64, 620), f"Controller delay {chapter['delay_ms']} ms   |   recorded finish {chapter['crossing_tick']/50:.2f} s", 20, MUTED)
    return img


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("telemetry", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--ffmpeg", default="ffmpeg")
    args = p.parse_args()
    source = json.loads(args.telemetry.read_text(encoding="utf-8"))
    if source["schema"] != "robot-rl-telemetry-replay/v1" or (source["fps"], source["control_hz"]) != (25, 50):
        raise ValueError("Expected telemetry sampled from 50 Hz at 25 fps")
    args.output.mkdir(parents=True, exist_ok=True)
    for kind in ("repeated_force", "terrain"):
        chapters = source[kind]
        command = [
            args.ffmpeg, "-v", "error", "-nostdin", "-n", "-f", "rawvideo", "-pixel_format", "rgb24",
            "-video_size", f"{WIDTH}x{HEIGHT}", "-framerate", "25", "-i", "-", "-an",
            "-c:v", "libx264", "-threads", "2", "-crf", "19", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", str(args.output / f"{kind}.mp4"),
        ]
        with subprocess.Popen(command, stdin=subprocess.PIPE) as process:
            for i, chapter in enumerate(chapters, start=1):
                for j in range(len(chapter["samples"])):
                    process.stdin.write(frame(kind, chapter, i, len(chapters), j).tobytes())
            process.stdin.close()
            if process.wait():
                raise RuntimeError(f"Encoding failed for {kind}")


if __name__ == "__main__":
    main()
