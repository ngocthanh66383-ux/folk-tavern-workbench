#!/usr/bin/env python3
"""Build the GitHub Pages site or a single-file HTML for WorkBuddy."""
import argparse
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
HOTSPOTS = ROOT / "hotspots"
sys.path.insert(0, str(HOTSPOTS / "脚本"))
from workbench import load_archive, load_theme, report_html

RELEASE = "https://github.com/ngocthanh66383-ux/folk-tavern-workbench/releases/download/v1.6.0/folk-tavern-recorder-macos-arm64-v1.6.0.zip"

def build(inline_art):
    reports = load_archive(HOTSPOTS / "日报归档")
    theme = load_theme(HOTSPOTS / "工作台风格.json")
    page = report_html(reports, theme, HOTSPOTS / "assets" / "workbench.html")
    if not inline_art:
        left = page.index('url("data:image/webp;base64,')
        right = page.index('")', left) + 2
        page = page[:left] + 'url("assets/folk-tavern.webp")' + page[right:]
    action = ('<a class="control release-download" href="' + RELEASE + '" '
              'title="macOS Apple 芯片版，录制在本机运行">下载直播录制 App</a>')
    page = page.replace('<details class="appearance">', action + '\n      <details class="appearance">', 1)
    return page.replace("</style>", """
.release-download { text-decoration:none; display:inline-flex; align-items:center; background:#344f43;
  border-color:#344f43; color:#fffaf0; font-weight:650; white-space:nowrap; }
.release-download:hover { background:#293e35; color:#fffaf0; }
</style>""", 1)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--single-file", action="store_true", help="Embed the hero artwork for WorkBuddy")
    parser.add_argument("--output", type=Path, default=ROOT / "docs" / "index.html")
    args = parser.parse_args()
    args.output.write_text(build(args.single_file), encoding="utf-8")

if __name__ == "__main__":
    main()
