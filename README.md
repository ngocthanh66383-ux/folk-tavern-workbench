# 民谣酒馆工作台

- 热点监控是浏览器工作台，包含热门音乐、话题、作品和「小屋能拍」筛选。网页默认展示随仓库发布的公开日报快照。
- 直播录制是 macOS 桌面工具，支持直播预览、限时录制、标记、回顾和 9:16 导出。浏览器录制台使用 Chrome 或 Edge 共享正在播放的直播标签页，支持限时录制、分段保存、唱段标记、续录与本机回看。浏览器不会自动读取直播间指标和弹幕。

[大冰的小屋 · 热点监控平台](https://ngocthanh66383-ux.github.io/folk-tavern-workbench/dabingdexiaowu/) · [大冰的小屋 · 直播监控平台](https://ngocthanh66383-ux.github.io/folk-tavern-workbench/dabingdexiaowu/live/) · [桌面版发布页](https://github.com/ngocthanh66383-ux/folk-tavern-workbench/releases)

## 本地构建

运行 `python3 tools/build_site.py --output docs/dabingdexiaowu/index.html` 生成带拼音路径的热点网页。原入口 `docs/index.html` 也可用。需要独立文件时，运行 `python3 tools/build_site.py --single-file --output WorkBuddy.html`。运行 `python3 tools/build_site.py --live --output docs/dabingdexiaowu/live/index.html` 生成带拼音路径的直播网页。添加 `--single-file` 可生成 WorkBuddy 独立文件。在 `docs` 中可用 `python3 -m http.server 8000` 预览。

热榜采集器位于 `hotspots/脚本`。需要拉取公开榜单时运行 `python3 hotspots/脚本/refresh.py`，然后重新构建发布页。原声读数和近期同款证据会按页面可读取的数据展示。

桌面源码位于 `recorder`，用于 Electron 45.6.1。安装包适用于 Apple 芯片 Mac。切片和竖屏导出使用本机 FFmpeg。试唱单可从网页同步或下载后导入。

Electron 与 Chromium 的许可及声明随桌面安装包分发。仓库中的日报使用公开来源并保留原链接。
