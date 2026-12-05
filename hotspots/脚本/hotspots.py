#!/usr/bin/env python3
"""Read public hotspot sources and leave editorial verification to the report."""

import argparse
import json
import re
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from html import unescape
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


BEIJING = timezone(timedelta(hours=8))
CHART_URLS = (
    'https://xingyuan.beer/charts.json',
    'https://raw.githubusercontent.com/gezhongjian/xingyuan-charts-data/main/data/latest.json',
)
MUSIC_BOARDS = {
    'hot': ('douyin', 'music_hot', '抖音热歌榜'),
    'rise': ('douyin', 'music_rise', '抖音音乐飙升榜'),
}
SUPPORTING_MUSIC_BOARDS = {
    'douyin_challenge': ('douyin', 'challenge', '抖音挑战榜'),
    'qishui_hot': ('qishui', '热歌榜', '汽水热歌榜'),
    'qishui_new': ('qishui', '新歌榜', '汽水新歌榜'),
    'netease_hot': ('netease', '3778678', '网易云热歌榜'),
    'netease_new': ('netease', '3779629', '网易云新歌榜'),
    'netease_rise': ('netease', '19723756', '网易云飙升榜'),
}
QQ_DOUYIN = 'https://y.qq.com/n/ryqq_v2/toplist/60'
QQ_DOUYIN_NAME = 'QQ 音乐抖音热歌榜'
MEME_WEEKLY = (
    'https://api.bilibili.com/x/polymer/web-space/seasons_archives_list'
    '?mid=646732586&season_id=1737772&sort_reverse=true&page_num=1&page_size=10'
)
MEME_DAILY = 'https://www.gengbook.com/feed.php'
MEME_STATE_KEYS = {'weekly': '断网补全计划', 'daily': '梗Book'}
FEIGUA_MUSIC = 'https://bz.feigua.cn/ranking/DailyHotVideoV2'
MUSIC_VIDEO = re.compile(r'弹唱|翻唱|独奏|指弹|清唱|乐器|合奏|一人多声部|一人乐队|音乐创意')
CONTENT_ERRORS = (ValueError, TypeError, KeyError, OverflowError, ET.ParseError)


def download(url, user_agent='HotspotTrial/1.0'):
    request = Request(url, headers={'User-Agent': user_agent})
    with urlopen(request, timeout=12) as response:
        return response.read().decode('utf-8')


def error_details(source, error):
    if isinstance(error, HTTPError):
        code = f'http_{error.code}'
    elif isinstance(error, OSError):
        code = 'network_error'
    else:
        code = 'invalid_source_data'
    return {'source': source, 'code': code, 'message': str(error)}


def track_key(track):
    return track.get('url') or ' / '.join([track['title'], *track['artists']])


def music_board_changes(tracks, previous_ranks):
    # Compare only tracks present in both snapshots so a new entry cannot make every lower track look cooler.
    surviving = [track_key(track) for track in tracks if track_key(track) in previous_ranks]
    old_order = sorted(surviving, key=previous_ranks.get)
    old_positions = {key: i for i, key in enumerate(old_order)}
    current_positions = {key: i for i, key in enumerate(surviving)}
    changes = []
    for track in tracks:
        key = track_key(track)
        previous_rank = previous_ranks.get(key)
        if previous_rank is None:
            changes.append({**track, 'change': '新进榜', 'previous_rank': None})
        elif abs(old_positions[key] - current_positions[key]) >= 5:
            changes.append({**track, 'change': '名次明显变化', 'previous_rank': previous_rank})
    return changes


def chart_capture(board):
    captured = datetime.fromisoformat(board['captured_at'])
    if captured.tzinfo is None:
        raise ValueError('榜单采集时间没有时区')
    return captured


def snapshot_error(captured, now, previous):
    if now - captured > timedelta(hours=14):
        return 'snapshot_too_old'
    if previous.get('captured_at') and captured < chart_capture(previous):
        return 'older_than_baseline'
    return None


def valid_tracks(board):
    tracks = board['tracks']
    if not isinstance(tracks, list) or not tracks:
        raise ValueError('榜单曲目为空或格式异常')
    positions = set()
    for track in tracks:
        rank = track['rank']
        artists = track['artists']
        if (
            type(rank) is not int or rank < 1 or rank in positions
            or not isinstance(track['title'], str) or not track['title'].strip()
            or not isinstance(artists, list) or not all(isinstance(artist, str) for artist in artists)
            or (track.get('url') and not isinstance(track['url'], str))
        ):
            raise ValueError('榜单曲目缺少有效名次、歌名或歌手字段')
        positions.add(rank)
    return sorted(tracks, key=lambda track: track['rank'])


def collect_music(now, state, include_supporting=False):
    requested_boards = dict(MUSIC_BOARDS)
    if include_supporting:
        requested_boards.update(SUPPORTING_MUSIC_BOARDS)
    selected = {}
    errors = []
    for url in CHART_URLS:
        try:
            payload = json.loads(download(url))
            if not payload['ok'] or not isinstance(payload['boards'], list):
                raise ValueError('没有取得有效的榜单列表')
        except (OSError, *CONTENT_ERRORS) as error:
            errors.append(error_details(url, error))
            continue

        for key, (platform, source_key, name) in requested_boards.items():
            try:
                board = next(
                    (item for item in payload['boards'] if isinstance(item, dict)
                     and item.get('platform') == platform and item.get('board') == source_key),
                    None,
                )
                if board is None:
                    raise ValueError('该地址暂未返回此榜')
                captured = chart_capture(board)
                if captured > now + timedelta(minutes=10):
                    raise ValueError('采集时间晚于当前时间')
                tracks = valid_tracks(board)
                if key not in selected or captured > selected[key][0]:
                    selected[key] = (captured, url, board, tracks)
            except CONTENT_ERRORS as error:
                details = error_details(url, error)
                errors.append({**details, 'board': name})

        if len(selected) == len(requested_boards) and all(
            not snapshot_error(selected[key][0], now, state.get(source_key, {}))
            for key, (_, source_key, _) in requested_boards.items()
        ):
            break

    reports = {}
    for key, (_, source_key, name) in requested_boards.items():
        report = {
            'name': name, 'key': source_key, 'status': 'unavailable',
            'comparison': 'unavailable', 'tracks': [], 'changes': [],
        }
        item = selected.get(key)
        if item is None:
            reports[key] = {**report, 'error_code': 'no_usable_snapshot'}
            continue

        captured, url, board, tracks = item
        previous = state.get(source_key, {})
        previous_ranks = previous.get('ranks')
        current_ranks = {track_key(track): track['rank'] for track in tracks}
        status = 'available'
        comparison = 'unavailable'
        unusable = snapshot_error(captured, now, previous)
        if unusable:
            status = 'stale'
            report['error_code'] = unusable
        elif not previous_ranks:
            comparison = 'no_baseline'
        else:
            unchanged = current_ranks == previous_ranks
            if unchanged:
                status = 'unchanged'
            if captured == chart_capture(previous):
                comparison = 'same_snapshot' if unchanged else 'same_timestamp_changed'
            else:
                comparison = 'newer_snapshot'
        changes = music_board_changes(tracks, previous_ranks) if status == 'available' and previous_ranks else []
        reports[key] = {
            **report, 'status': status, 'comparison': comparison, 'source': url, 'captured_at': captured.isoformat(),
            'released_at': board.get('released_at'), 'compared_at': board.get('compared_at'),
            'baseline_captured_at': previous.get('captured_at'), 'tracks': tracks,
            'changes': changes,
        }
    return reports, errors


def qq_douyin_chart(now):
    page = download(QQ_DOUYIN, user_agent='Mozilla/5.0')
    scripts = re.findall(r'<script\b[^>]*\btype=["\']application/ld\+json["\'][^>]*>(.*?)</script>', page, re.S)
    for script in scripts:
        graph = json.loads(script).get('@graph', [])
        chart = next(
            (item for item in graph if item.get('@type') == 'ItemList'
             and item.get('name') == '抖音热歌榜' and item.get('url') == QQ_DOUYIN),
            None,
        )
        if chart is None:
            continue
        songs = [
            {'rank': row['position'], 'title': row['item']['name'], 'url': row['item']['url'],
             'artists': [artist['name'] for artist in row['item']['byArtist']]}
            for row in chart['itemListElement']
        ]
        return {
            'name': QQ_DOUYIN_NAME, 'status': 'available', 'source': QQ_DOUYIN,
            'captured_at': now.isoformat(), 'released_at': chart['dateModified'],
            'scope': 'public_web_preview', 'reported_total': chart.get('numberOfItems'),
            'tracks': valid_tracks({'tracks': songs}),
        }
    raise ValueError('QQ 音乐官网未提供已核对榜名和榜号的公开曲目')


def weekly_memes():
    data = json.loads(download(MEME_WEEKLY, user_agent='Mozilla/5.0'))
    if data['code'] != 0:
        raise ValueError(f'B 站栏目暂不可用（{data["code"]}）')
    archives = data['data']['archives']
    if not isinstance(archives, list):
        raise ValueError('B 站栏目未返回有效的视频列表')
    entries = []
    for episode in archives:
        match = re.match(r'^[【〖]断网补全计划\s*\d+[】〗]\s*(.+)', episode['title'])
        if not match:
            continue
        entries.append({
            'id': episode['bvid'], 'title': episode['title'],
            'date': datetime.fromtimestamp(episode['pubdate'], BEIJING).isoformat(),
            'url': f'https://www.bilibili.com/video/{episode["bvid"]}/',
            'candidates': [item.strip() for item in re.split(r'[，、,]', match[1]) if item.strip()],
        })
    if archives and not entries:
        raise ValueError('栏目有作品，但未识别到带编号和梗名的正片')
    return entries


def daily_memes():
    feed = ET.fromstring(download(MEME_DAILY))
    channel = feed.find('channel')
    if channel is None:
        raise ValueError('梗 Book 未返回有效的 RSS 订阅')
    items = channel.findall('item')
    entries = []
    for item in items:
        title = item.findtext('title') or ''
        url = item.findtext('link')
        published = item.findtext('pubDate')
        match = re.match(r'^(.+?)(?:是什么梗|是什么意思)[？?]', title)
        if not (match and url and published):
            continue
        date = parsedate_to_datetime(published)
        if date.tzinfo is None:
            date = date.replace(tzinfo=BEIJING)
        parsed_url = urlsplit(url.strip())
        if parsed_url.scheme not in ('https', 'http') or parsed_url.hostname not in ('gengbook.com', 'www.gengbook.com'):
            continue
        key = 'https://www.gengbook.com' + parsed_url.path
        entries.append({
            'id': key, 'title': title, 'url': key, 'candidates': [match[1].strip()],
            'date': date.astimezone(BEIJING).isoformat(),
        })
    if items and not entries:
        raise ValueError('梗 Book 有文章，但未识别到带梗名和发布时间的条目')
    return entries


def collect_memes(key, source, read, state):
    state_key = MEME_STATE_KEYS[key]
    seen = set(state.get(state_key, []))
    entries = []
    ids = set()
    for row in read():
        if row['id'] in ids:
            continue
        ids.add(row['id'])
        entries.append({**row, 'seen': row['id'] in seen})
    if not entries and seen:
        raise ValueError('订阅结果为空，无法与已有订阅记录比较')
    return {
        'name': state_key, 'source': source,
        'status': 'available' if any(not row['seen'] for row in entries) else 'no_new',
        'comparison': 'seen_ids' if state_key in state else 'no_baseline',
        'entries': entries,
    }


def bilibili_music_candidates(day):
    url = f'{FEIGUA_MUSIC}/{day:%Y%m%d}/1/8.html'
    page = download(url, user_agent='Mozilla/5.0')
    captured = re.search(r'更新时间[：:]\s*(\d{4}-\d{2}-\d{2} [\d:]+)', page)
    if not captured or '新增播放' not in page or f'/{day:%Y%m%d}/' not in page:
        raise ValueError('无法确认音乐日榜时间或新增播放的口径')
    rows = re.split(r'<div\s+class="list-row"[^>]*>', page)[1:]
    if not rows:
        raise ValueError('榜页可访问，但未识别到作品列表')
    entries = []
    for row in rows:
        title = re.search(r'<a class="title rankjump\s*"[^>]*data-title="([^"]+)"', row)
        tags = re.search(r'\.data\("data",\s*(\[[^\n]*\])\)', row)
        if not title or not MUSIC_VIDEO.search(f'{unescape(title[1])} {tags[1] if tags else ""}'):
            continue
        rank = re.search(r'<span class="rank_index">\s*(\d+)\s*</span>', row)
        author = re.search(r'<span class="blogger-name">([^<]+)</span>', row)
        published = re.search(r'<span class="video-time">([^<]+)</span>', row)
        views = re.search(r'<div class="col-item import_red"[^>]*>\s*([\d.w万]+)\s*</div>', row)
        if not all((rank, author, published, views)):
            continue
        bvid = re.search(r'(?:bilibili\.com/video/|[?&]bvid=)(BV[A-Za-z0-9]{10})', row)
        entries.append({
            'rank': int(rank[1]), 'title': unescape(title[1]), 'author': unescape(author[1]),
            'published': published[1], 'views_added': views[1].replace('w', '万'),
            'url': f'https://www.bilibili.com/video/{bvid[1]}/' if bvid else None,
        })
    return {
        'status': 'available' if entries else 'no_candidates',
        'source': url, 'captured_at': captured[1], 'entries': entries[:8],
    }


def collect(now, meme_state, music_state, include_bilibili=False, include_supporting=False):
    day = now.date() - timedelta(days=1)
    meme_sources = {
        'weekly': (MEME_WEEKLY, weekly_memes),
        'daily': (MEME_DAILY, daily_memes),
    }
    memes = {'seen_names': meme_state.get('已给过的梗', [])}
    video = {
        'status': 'manual_review', 'platform': '抖音',
        'reason': '需要打开原帖核对画面、发布时间及赞评藏转，批量自动取数未经验证。',
        'bilibili_fallback': {'status': 'not_requested', 'entries': []},
    }
    with ThreadPoolExecutor(max_workers=5) as pool:
        music_job = pool.submit(collect_music, now, music_state, include_supporting)
        meme_jobs = {key: pool.submit(collect_memes, key, *spec, meme_state) for key, spec in meme_sources.items()}
        video_job = pool.submit(bilibili_music_candidates, day) if include_bilibili else None
        qq_job = pool.submit(qq_douyin_chart, now) if include_supporting else None
        music, errors = music_job.result()
        for key, job in meme_jobs.items():
            source = meme_sources[key][0]
            try:
                memes[key] = job.result()
            except (OSError, *CONTENT_ERRORS) as error:
                detail = error_details(source, error)
                errors.append(detail)
                memes[key] = {
                    'name': MEME_STATE_KEYS[key], 'status': 'unavailable', 'source': source,
                    'comparison': 'unavailable', 'error_code': detail['code'], 'entries': [],
                }
        if video_job is not None:
            source = f'{FEIGUA_MUSIC}/{day:%Y%m%d}/1/8.html'
            try:
                video['bilibili_fallback'] = video_job.result()
            except (OSError, *CONTENT_ERRORS) as error:
                detail = error_details(source, error)
                errors.append(detail)
                video['bilibili_fallback'] = {
                    'status': 'unavailable', 'source': source, 'error_code': detail['code'], 'entries': [],
                }
        if qq_job is not None:
            try:
                music['qq_douyin'] = qq_job.result()
            except (OSError, *CONTENT_ERRORS) as error:
                detail = error_details(QQ_DOUYIN, error)
                errors.append(detail)
                music['qq_douyin'] = {
                    'name': QQ_DOUYIN_NAME, 'status': 'unavailable', 'source': QQ_DOUYIN,
                    'error_code': detail['code'], 'tracks': [],
                }

    result = {'collected_at': now.isoformat(), 'music': music, 'memes': memes, 'video': video, 'errors': errors}
    if include_supporting:
        result['music'] = {key: music[key] for key in MUSIC_BOARDS}
        result['music_support'] = {key: tracklist for key, tracklist in music.items() if key not in MUSIC_BOARDS}
    return result


def read_state(path):
    if path is None:
        return {}
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        raise ValueError(f'状态文件应为 JSON 对象：{path}')
    return data


def main():
    parser = argparse.ArgumentParser(description='采集抖音音乐双榜与热梗订阅，提供待人工核对的视频线索。')
    commands = parser.add_subparsers(dest='command', required=True)
    command = commands.add_parser('collect', help='读取公开数据并写一份独立 JSON')
    command.add_argument('--output', type=Path, required=True, help='新输出文件，已有文件不会覆盖')
    command.add_argument('--meme-state', type=Path, help='可选，只读热梗订阅进度')
    command.add_argument('--music-state', type=Path, help='可选，只读抖音双榜监控进度')
    command.add_argument('--music-support', action='store_true', help='附读汽水、QQ 音乐、网易云及抖音挑战榜')
    command.add_argument('--bilibili-candidates', action='store_true', help='附查昨日 B 站音乐日榜候选')
    args = parser.parse_args()
    if args.output.exists():
        parser.error(f'输出路径已存在，请另选新路径：{args.output}')
    try:
        meme_state = read_state(args.meme_state)
        for key in [*MEME_STATE_KEYS.values(), '已给过的梗']:
            values = meme_state.get(key, [])
            if not isinstance(values, list) or not all(isinstance(value, str) for value in values):
                raise ValueError(f'热梗订阅进度字段应为字符串列表：{key}')
        music_state = read_state(args.music_state)
        for _, source_key, _ in MUSIC_BOARDS.values():
            if source_key not in music_state:
                continue
            baseline = music_state[source_key]
            chart_capture(baseline)
            if not isinstance(baseline['ranks'], dict) or not all(
                type(rank) is int and rank > 0 for rank in baseline['ranks'].values()
            ):
                raise ValueError(f'双榜进度缺少名次映射：{source_key}')
        result = collect(
            datetime.now(BEIJING), meme_state, music_state, args.bilibili_candidates, args.music_support,
        )
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open('x', encoding='utf-8') as out:
            json.dump(result, out, ensure_ascii=False, indent=2)
            out.write('\n')
    except (OSError, *CONTENT_ERRORS) as error:
        parser.error(str(error))
    print(args.output.absolute())


if __name__ == '__main__':
    main()
