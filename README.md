# 民谣酒馆工作台

- 热点监控是浏览器工作台，包含热门音乐、话题、作品和「小屋能拍」筛选。网页默认展示随仓库发布的公开日报快照。
- 直播录制是 macOS 桌面工具，支持直播预览、限时录制、标记、回顾和 9:16 导出。网页版提供安装包入口，录制、媒体处理和归档在使用者本机运行。

[在线工作台](https://ngocthanh66383-ux.github.io/folk-tavern-workbench/) · [桌面版发布页](https://github.com/ngocthanh66383-ux/folk-tavern-workbench/releases)

## 本地构建

运行 `python3 tools/build_site.py` 生成 GitHub Pages 入口 `docs/index.html`。需要独立文件时，运行 `python3 tools/build_site.py --single-file --output WorkBuddy.html`。在 `docs` 中可用 `python3 -m http.server 8000` 预览。

热榜采集器位于 `hotspots/脚本`。需要拉取公开榜单时运行 `python3 hotspots/脚本/refresh.py`，然后重新构建发布页。原声读数和近期同款证据会按页面可读取的数据展示。

桌面源码位于 `recorder`，用于 Electron 45.6.1。安装包适用于 Apple 芯片 Mac。切片和竖屏导出使用本机 FFmpeg。试唱单可从网页同步或下载后导入。

Electron 与 Chromium 的许可及声明随桌面安装包分发。仓库中的日报使用公开来源并保留原链接。
