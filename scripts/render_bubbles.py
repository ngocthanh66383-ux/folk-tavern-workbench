#!/usr/bin/env python3
"""Overlay small animated comment cards on one continuous 9:16 performance."""
import argparse
import io
import json
import math
from pathlib import Path
import shutil
import subprocess
import tempfile

from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

WIDTH, HEIGHT, FPS = 1080, 1920, 30
FRAME_SIZE = (500, 228)
MAC_FONT = "/System/Library/Fonts/Hiragino Sans GB.ttc"


def crop_string(rect):
    if len(rect) != 4 or any(type(v) is not int for v in rect):
        raise ValueError("裁切需要 [宽, 高, 左, 上] 四个整数")
    w, h, x, y = rect
    if min(w, h) <= 0 or min(x, y) < 0:
        raise ValueError("无效的裁切范围")
    return "crop=" + ":".join(map(str, rect))


def title_card(plan, font_path, directory):
    art = Image.new("RGBA", (WIDTH, HEIGHT))
    draw = ImageDraw.Draw(art)
    draw.rounded_rectangle((68, 155, 76, 223), radius=3, fill=(191, 108, 77, 255))
    draw.text((102, 181), plan["title"], anchor="lm",
              font=ImageFont.truetype(font_path, 68), fill=(255, 239, 216, 255))
    if plan.get("credit"):
        draw.text((105, 242), plan["credit"], anchor="lm",
                  font=ImageFont.truetype(font_path, 28), fill=(235, 212, 190, 255))
    path = directory / "title.png"
    art.save(path)
    return path


def dim_live_ui(directory):
    art = Image.new("RGBA", (WIDTH, HEIGHT), (13, 10, 11))
    # Separable ramps make the top and right overlays less prominent.
    top = [round(221 * max(0, 1 - max(0, y - 48)/240)**1.25)
           for y in range(HEIGHT)]
    upper_right = [round(142 * min(1, max(0, (x - 626)/325)))
                   for x in range(WIDTH)]
    values = bytearray(WIDTH * HEIGHT)
    for y, a in enumerate(top):
        falloff = max(0, 1 - max(0, y - 595)/350)
        values[y*WIDTH:(y+1)*WIDTH] = bytes(max(a, round(v*falloff)) for v in upper_right)
    art.putalpha(Image.frombytes("L", art.size, bytes(values)))
    path = directory / "dim.png"
    art.save(path)
    return path


def still(ffmpeg, source, start, card, size):
    args = [ffmpeg, "-nostdin", "-v", "error", "-ss", str(start + card["still"]),
            "-i", str(source), "-frames:v", "1"]
    if card.get("still_crop"):
        args += ["-vf", crop_string(card["still_crop"])]
    pixels = subprocess.check_output(args + ["-threads:v", "1", "-c:v", "png", "-f", "image2pipe", "-"])
    photo = Image.open(io.BytesIO(pixels)).convert("RGBA")
    photo = ImageOps.fit(photo, size, Image.Resampling.LANCZOS)
    return Image.alpha_composite(photo, Image.new("RGBA", size, (32, 20, 24, 185)))


def make_card(ffmpeg, source, start, card, font_path):
    heading, line = card.get("heading"), card["text"]
    face = ImageFont.truetype(font_path, 34 if heading else 39)
    width = max(286 if heading else 0, math.ceil(face.getlength(line)) + 91)
    height = 116 if heading else 88
    if width > FRAME_SIZE[0] - 32:
        raise ValueError(f"弹幕太长，请拆成两条短卡片：{line}")
    media = "still" in card
    size = (width, height)
    art = still(ffmpeg, source, start, card, size) if media else Image.new("RGBA", size, (251, 242, 226, 255))
    alpha = Image.new("L", size)
    ImageDraw.Draw(alpha).rounded_rectangle((0, 0, width-1, height-1), radius=12, fill=255)
    art.putalpha(alpha)
    draw = ImageDraw.Draw(art)
    ink = (255, 242, 225, 255) if media else (44, 31, 28, 255)
    accent = (237, 155, 122, 255) if media else (151, 66, 50, 255)
    draw.rounded_rectangle((1, 1, width-2, height-2), radius=11, outline=(229, 194, 164, 230), width=2)
    y = 77 if heading else 44
    draw.rounded_rectangle((26, y-11, 49, y+7), radius=4, outline=accent, width=2)
    draw.line([(30, y+7), (30, y+12), (37, y+7)], fill=accent, width=2)
    draw.text((65, y), line, font=face, fill=ink, anchor="lm")
    if heading:
        draw.text((26, 32), heading, font=ImageFont.truetype(font_path, 23), fill=accent, anchor="lm")
    return art


def animate(ffmpeg, tile, details, path):
    count = max(1, round((details["end"] - details["start"]) * FPS))
    command = [ffmpeg, "-nostdin", "-v", "error", "-y", "-f", "rawvideo", "-pixel_format", "rgba",
               "-video_size", f"{FRAME_SIZE[0]}x{FRAME_SIZE[1]}", "-framerate", str(FPS), "-i", "pipe:0",
               "-an", "-c:v", "qtrle", "-threads:v", "1", str(path)]
    with subprocess.Popen(command, stdin=subprocess.PIPE) as process:
        for i in range(count):
            enters = min(1, i / 9)
            settle = 1 - (1-enters)**3
            leaves = min(1, (count-1-i)/10)
            opacity = min(1, i/3) * leaves * leaves * (3-2*leaves)
            scale = .86 + .14*settle + .03*math.sin(math.pi*enters)
            angle = details.get("angle", 0)*(.45+.55*settle)
            card = tile.resize((round(tile.width*scale), round(tile.height*scale)), Image.Resampling.LANCZOS)
            card = card.rotate(angle, resample=Image.Resampling.BICUBIC, expand=True)
            x = round((FRAME_SIZE[0] - card.width)/2 + 11*(1-settle))
            y = round((FRAME_SIZE[1] - card.height)/2 + 29*(1-settle))
            mask = card.getchannel("A")
            falloff = Image.new("L", FRAME_SIZE)
            falloff.paste(mask.point(lambda a: round(a*.47*opacity)), (x+3, y+7))
            shadow = Image.new("RGBA", FRAME_SIZE, (6, 5, 7))
            shadow.putalpha(falloff.filter(ImageFilter.GaussianBlur(7)))
            card.putalpha(mask.point(lambda a: round(a*opacity)))
            shadow.alpha_composite(card, (x, y))
            process.stdin.write(shadow.tobytes())
        process.stdin.close()
        if process.wait():
            raise RuntimeError("弹幕动效生成失败")


def render(ffmpeg, args, plan, directory):
    source = args.source
    start, duration = plan.get("start", 0), plan["duration"]
    cmd = [ffmpeg, "-nostdin", "-v", "error", "-y", "-filter_complex_threads", "2",
           "-ss", str(start), "-i", str(source)]
    audio_input = 1 if args.audio else 0
    if args.audio:
        cmd += ["-i", str(args.audio)]
    layers = [(dim_live_ui(directory), None, None, 0, 0, False)]
    if plan.get("title"):
        layers.append((title_card(plan, args.font, directory), 0, plan.get("title_until", 2.1), 0, 0, False))
    for index, card in enumerate(plan["cards"]):
        if not 0 <= card["start"] < card["end"] <= duration:
            raise ValueError("弹幕起止须位于切片时间内")
        tile = make_card(ffmpeg, source, start, card, args.font)
        movie = directory / f"card-{index}.mov"
        animate(ffmpeg, tile, card, movie)
        layers.append((movie, card["start"], card["end"],
                       round(card["x"]-FRAME_SIZE[0]/2), round(card["y"]-FRAME_SIZE[1]/2), True))
    auto_crop = "crop='trunc(min(iw,ih*9/16)/2)*2':'trunc(min(ih,iw*16/9)/2)*2'"
    crop = crop_string(plan["crop"]) if "crop" in plan else auto_crop
    filters = [f"[0:v]{crop},fps=30,scale={WIDTH}:{HEIGHT}:flags=lanczos,setsar=1[v0]"]
    for i, (file, first, last, x, y, moving) in enumerate(layers):
        input_index = i + audio_input + 1
        if not moving:
            cmd += ["-framerate", str(FPS)]
        cmd += ["-i", str(file)]
        origin = f"{input_index}:v"
        if moving:
            filters.append(f"[{origin}]setpts=PTS-STARTPTS+{first}/TB[m{i}]")
            origin = f"m{i}"
        visible = f":enable='gte(t,{first})*lt(t,{last})'" if last is not None else ""
        action = "pass" if moving else "repeat"
        filters.append(f"[v{i}][{origin}]overlay={x}:{y}:eof_action={action}{visible}[v{i+1}]")
    temp = directory / "result.mp4"
    cmd += ["-filter_complex", ";".join(filters), "-map", f"[v{len(layers)}]", "-map", f"{audio_input}:a:0",
            "-t", str(duration), "-c:v", "libx264", "-preset", "fast", "-crf", "17", "-threads:v", "3",
            "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_trc", "bt709", "-color_primaries", "bt709"]
    cmd += ["-c:a", "copy"] if args.audio else ["-c:a", "aac", "-b:a", "224k"]
    subprocess.run(cmd + ["-movflags", "+faststart", str(temp)], check=True)
    subprocess.run([ffmpeg, "-nostdin", "-v", "error", "-xerror", "-i", str(temp), "-f", "null", "-"], check=True)
    if args.output.exists():
        raise FileExistsError(args.output)
    temp.replace(args.output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--plan", required=True, type=Path)
    parser.add_argument("--audio", type=Path, help="等长、已对齐、带 AAC 的成片，音轨原样复制")
    parser.add_argument("--ffmpeg", default=shutil.which("ffmpeg") or str(Path.home()/".local/bin/ffmpeg"))
    parser.add_argument("--font", default=MAC_FONT)
    args = parser.parse_args()
    args.source = args.source.expanduser().resolve(strict=True)
    args.plan = args.plan.expanduser().resolve(strict=True)
    args.output = args.output.expanduser().absolute()
    if args.audio:
        args.audio = args.audio.expanduser().resolve(strict=True)
    if args.output.suffix.lower() != ".mp4" or args.output.exists():
        parser.error("请给出一个尚不存在的 MP4 输出路径")
    plan = json.loads(args.plan.read_text(encoding="utf-8"))
    if plan["duration"] <= 0 or plan.get("start", 0) < 0:
        parser.error("视频时长或起点无效")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".folk-clip-", dir=args.output.parent) as work:
        render(args.ffmpeg, args, plan, Path(work))
    print(args.output)


if __name__ == "__main__":
    main()
