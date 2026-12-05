#!/usr/bin/env python3
"""Build the workbench pages for GitHub Pages or single-file WorkBuddy uploads."""
import argparse
import base64
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
HOTSPOTS = ROOT / "hotspots"
ART = HOTSPOTS / "assets" / "folk-tavern.webp"
LIVE = ROOT / "web-live"
PAGES = "https://ngocthanh66383-ux.github.io/folk-tavern-workbench/"
WORKBUDDY_HOTSPOTS = "https://workbuddy.link/p/fa8ckvYTYuk6mRWiLEF0Ax"
sys.path.insert(0, str(HOTSPOTS / "脚本"))
from workbench import load_archive, load_theme, report_html


def workbench_art(inline, relative):
    if not inline:
        return relative
    return "data:image/webp;base64," + base64.b64encode(ART.read_bytes()).decode("ascii")


def build_hotspots(inline_art, live_url, art_url):
    reports = load_archive(HOTSPOTS / "日报归档")
    theme = load_theme(HOTSPOTS / "工作台风格.json")
    page = report_html(reports, theme, HOTSPOTS / "assets" / "workbench.html")
    if not inline_art:
        left = page.index('url("data:image/webp;base64,')
        right = page.index('")', left) + 2
        page = page[:left] + f'url("{art_url}")' + page[right:]
    page = page.replace("<title>热点监控工作台</title>", "<title>大冰的小屋 · 热点监控平台</title>", 1)
    page = page.replace("<h1>热点监控工作台</h1>", "<h1>大冰的小屋 · 热点监控平台</h1>", 1)
    action = ('<a class="control live-link" href="' + live_url + '" target="_blank" rel="noopener">'
              '打开直播监控 ↗</a>')
    page = page.replace('<details class="appearance">', action + '\n      <details class="appearance">', 1)
    return page.replace("</style>", """
.live-link { text-decoration:none; display:inline-flex; align-items:center; background:#344f43;
  border-color:#344f43; color:#fffaf0; font-weight:650; white-space:nowrap; }
.live-link:hover { background:#293e35; color:#fffaf0; }
</style>""", 1)


def build_live(inline_art, art_url):
    template = (LIVE / "index.html").read_text(encoding="utf-8")
    script = (LIVE / "recorder.js").read_text(encoding="utf-8")
    script = script.replace("__FOLDER_SAVE__", "true" if inline_art else "false")
    return (template.replace("__ART__", workbench_art(inline_art, art_url))
            .replace("__HOTSPOTS__", WORKBUDDY_HOTSPOTS if inline_art else "../")
            .replace("__SCRIPT__", script))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--single-file", action="store_true", help="Embed the hero artwork for WorkBuddy")
    parser.add_argument("--output", type=Path, default=ROOT / "docs" / "index.html")
    parser.add_argument("--live", action="store_true", help="Build the browser recorder")
    parser.add_argument("--live-url", default=None, help="Link to the published recorder from the hotspots page")
    args = parser.parse_args()
    docs = ROOT / "docs"
    output_dir = args.output.resolve().parent
    if output_dir == docs or docs in output_dir.parents:
        art_url = Path(os.path.relpath(docs / "assets" / ART.name, output_dir)).as_posix()
    else:
        art_url = "../assets/folk-tavern.webp" if args.live else "assets/folk-tavern.webp"
    if args.live:
        page = build_live(args.single_file, art_url)
    else:
        live_url = args.live_url or (PAGES + "live/" if args.single_file else "./live/")
        page = build_hotspots(args.single_file, live_url, art_url)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(page, encoding="utf-8")


if __name__ == "__main__":
    main()
