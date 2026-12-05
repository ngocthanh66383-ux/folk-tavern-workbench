#!/usr/bin/env python3
"""更新公开榜单，核对抖音原声，发布到音乐热点工作台。"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from html import unescape
import json
from pathlib import Path
import re
import tempfile
from urllib.parse import unquote, urlsplit

from daily_sections import full_metrics, recent, topic_and_video_sources
from hotspots import BEIJING, collect, download
from prepare import BOARDS, prepare
from workbench import read_report, run, parser as workbench_parser


ROOT = Path(__file__).resolve().parents[1]
OBSERVATIONS = ROOT / '原声快照'
SOUND_PATH = re.compile(r'/music/([0-9]+)/?')
VIDEO_ID = re.compile(r'[0-9]{15,22}')
RENDER = re.compile(r'<script\b[^>]*\bid=["\']RENDER_DATA["\'][^>]*>(.*?)</script>', re.S)
FLIGHT = re.compile(r'self\.__pace_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)')
WINDOW = timedelta(hours=24)
TOLERANCE = timedelta(minutes=45)
METRIC = '抖音原声累计使用人数'


def sound_candidates(raw):
    items = {}
    for key, limit in (('rise', 8), ('hot', 5)):
        label, url = BOARDS[key]
        for track in raw['music'][key]['tracks'][:limit]:
            link = track.get('url', '')
            parts = urlsplit(link)
            match = SOUND_PATH.fullmatch(parts.path)
            if not match or parts.hostname != 'www.douyin.com':
                continue
            sound_id = match[1]
            item = items.setdefault(sound_id, {
                'id': sound_id, 'title': track['title'], 'artist': '、'.join(track['artists']),
                'url': 'https://www.douyin.com/music/' + sound_id, 'ranks': [], 'new_entry': False,
            })
            item['new_entry'] |= track.get('is_new') is True
            item['ranks'].append({'label': label, 'rank': track['rank'], 'url': url})
    return sorted(items.values(), key=lambda row: (
        not row['new_entry'], min(rank['rank'] for rank in row['ranks']),
    ))


def objects(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from objects(child)
    elif isinstance(value, list):
        for child in value:
            yield from objects(child)


def page_payloads(page):
    for match in RENDER.finditer(page):
        try:
            yield json.loads(unquote(unescape(match[1])))
        except ValueError:
            continue
    for match in FLIGHT.finditer(page):
        for line in json.loads(match[1]).splitlines():
            kind, _, body = line.partition(':')
            if re.fullmatch(r'[0-9a-f]+', kind) and body.startswith(('{', '[')):
                try:
                    yield json.loads(body)
                except ValueError:
                    continue


def audio_id(value):
    return str(next((value[key] for key in ('id_str', 'idStr', 'mid', 'music_id', 'id')
                     if value.get(key)), ''))


def read_sound_page(page, sound_id, checked_at):
    count = None
    posts = {}
    window_start = checked_at - WINDOW
    for payload in page_payloads(page):
        for obj in objects(payload):
            value = obj.get('user_count', obj.get('userCount'))
            if audio_id(obj) == sound_id:
                if type(value) is int and value >= 0:
                    count = value
            video_id = str(obj.get('aweme_id', obj.get('awemeId', '')))
            sound = obj.get('music')
            author = obj.get('author')
            timestamp = obj.get('create_time', obj.get('createTime'))
            if not (VIDEO_ID.fullmatch(video_id) and isinstance(sound, dict)
                    and isinstance(author, dict) and type(timestamp) is int):
                continue
            if audio_id(sound) != sound_id:
                continue
            if not window_start.timestamp() <= timestamp <= checked_at.timestamp():
                continue
            posts[video_id] = {
                'title': str(obj.get('desc') or '').strip()[:95] or '抖音作品',
                'author': str(author.get('nickname') or '').strip() or '抖音作者',
                'published_at': datetime.fromtimestamp(timestamp, BEIJING).isoformat(),
                'url': 'https://www.douyin.com/video/' + video_id,
            }
    return count, sorted(posts.values(), key=lambda post: post['published_at'], reverse=True)


def observe(item):
    count, posts = None, []
    checked_at = datetime.now(BEIJING).replace(microsecond=0)
    try:
        page = download(item['url'], user_agent='Mozilla/5.0')
        checked_at = datetime.now(BEIJING).replace(microsecond=0)
        count, posts = read_sound_page(page, item['id'], checked_at)
    except (OSError, ValueError, OverflowError):
        pass
    return {'id': item['id'], 'source': item['url'], 'checked_at': checked_at.isoformat(),
            'metric': METRIC, 'count': count, 'posts': posts}


def load_history(now):
    history = {}
    for path in sorted(OBSERVATIONS.glob('*.json')):
        if datetime.fromtimestamp(path.stat().st_mtime, BEIJING) < now - timedelta(days=5):
            continue
        for reading in json.loads(path.read_text(encoding='utf-8')):
            if reading['metric'] != METRIC or type(reading['count']) is not int:
                continue
            time = datetime.fromisoformat(reading['checked_at'])
            if now - timedelta(days=4) <= time <= now:
                history.setdefault((reading['id'], reading['source']), []).append(reading)
    return history


def compare(current, previous):
    if current['count'] is None:
        return None
    checked = datetime.fromisoformat(current['checked_at'])
    target = checked - WINDOW
    eligible = [row for row in previous
                if row['id'] == current['id'] and row['metric'] == current['metric']
                and row['source'] == current['source']
                and abs(datetime.fromisoformat(row['checked_at']) - target) <= TOLERANCE]
    if not eligible:
        return None
    before = min(eligible, key=lambda row: abs(datetime.fromisoformat(row['checked_at']) - target))
    elapsed = checked - datetime.fromisoformat(before['checked_at'])
    return {'before': before['count'], 'before_at': before['checked_at'],
            'minutes': round(elapsed.total_seconds() / 60), 'change': current['count'] - before['count']}


def read_sounds(raw):
    candidates = sound_candidates(raw)
    with ThreadPoolExecutor(max_workers=6) as pool:
        readings = list(pool.map(observe, candidates))
    stamp = datetime.now(BEIJING)
    history = load_history(stamp)
    rows = []
    for candidate, reading in zip(candidates, readings):
        previous = history.get((candidate['id'], candidate['url']), [])
        latest = max(previous, key=lambda row: row['checked_at'], default=None)
        rows.append({**candidate, **reading, 'posts': reading['posts'][:4],
                     'post_count': len(reading['posts']), 'latest': latest,
                     'window': compare(reading, previous)})
    rows.sort(key=lambda row: (row['window'] is None,
                              -(row['window']['change'] if row['window'] else 0),
                              -row['post_count']))
    valid = [row for row in readings if row['count'] is not None]
    if valid:
        OBSERVATIONS.mkdir(exist_ok=True)
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=OBSERVATIONS, delete=False) as handle:
            json.dump(valid, handle, ensure_ascii=False, indent=2)
        Path(handle.name).replace(OBSERVATIONS / (stamp.strftime('%Y%m%dT%H%M%S-%f') + '.json'))
    return rows


def read_douyin_video(video_id, rank):
    url = 'https://www.douyin.com/video/' + video_id
    page = download(url, user_agent='Mozilla/5.0')
    checked = datetime.now(BEIJING)
    for payload in page_payloads(page):
        for row in objects(payload):
            if str(row.get('aweme_id', row.get('awemeId', ''))) != video_id:
                continue
            raw_stats, author = row.get('statistics'), row.get('author')
            timestamp = row.get('create_time', row.get('createTime'))
            if not isinstance(raw_stats, dict) or not isinstance(author, dict) or type(timestamp) is not int:
                continue
            metrics = full_metrics(raw_stats, ('digg_count', 'comment_count', 'collect_count', 'share_count'))
            if not metrics:
                metrics = full_metrics(raw_stats, ('diggCount', 'commentCount', 'collectCount', 'shareCount'))
            published = datetime.fromtimestamp(timestamp, BEIJING)
            if metrics and recent(published, checked) and row.get('desc') and author.get('nickname'):
                return {'url': url, 'author': author['nickname'], 'title': row['desc'].strip(),
                        'published_at': published.isoformat(), 'checked_at': checked.isoformat(),
                        'reason': f'抖音低粉爆款榜 #{rank}，可参考该作品的音乐呈现形式。',
                        'source_url': 'https://okdata.online/zh/tools/hot-search/douyin/videos-low-fan/',
                        'status': 'new', **metrics}
    return None


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--collected', type=Path, help='使用本轮已采集的原始 JSON')
    cli.add_argument('--bilibili-video', action='append', default=[], help='补充已找到原帖的当日音乐榜 B 站视频号')
    args = cli.parse_args()
    raw = (json.loads(args.collected.read_text(encoding='utf-8')) if args.collected
           else collect(datetime.now(BEIJING), {}, {}, include_bilibili=True, include_supporting=True))
    report = prepare(raw)
    with ThreadPoolExecutor(max_workers=2) as pool:
        sections = pool.submit(topic_and_video_sources, raw, args.bilibili_video, read_douyin_video)
        report['music']['sounds'] = read_sounds(raw)
        report['topics'], report['videos'] = sections.result()
    report['updated_at'] = datetime.now(BEIJING).replace(microsecond=0).isoformat()
    archive = ROOT / '日报归档' / (report['date'] + '.json')
    if archive.exists():
        prior = read_report(archive)
        for section in ('topics', 'videos'):
            current = report[section]['items']
            previous = {row['url']: row for row in prior[section]['items']}
            if current and section == 'videos':
                for row in current:
                    if row['url'] in previous:
                        row['status'] = 'reviewed'
            latest = {row['url']: row for row in current}
            retained = [row for url, row in previous.items() if url not in latest]
            current.extend(retained)
            if retained:
                report[section]['note'] += ' 保留同日早前已核作品，取数时间见各条。'
        boards = report['topics']['boards']
        names = {board['name'] for board in boards}
        for board in prior['topics'].get('boards', []):
            if board['name'] not in names:
                boards.append(board)
        for chart in prior['music']['charts']:
            if not any(new['url'] == chart['url'] for new in report['music']['charts']):
                report['music']['charts'].append(chart)
    for board in report['topics']['boards']:
        report['sources'].append({'label': board['name'] + '榜单数据', 'url': board['url']})
    with tempfile.TemporaryDirectory() as temp:
        output = Path(temp) / '日报.json'
        output.write_text(json.dumps(report, ensure_ascii=False), encoding='utf-8')
        return run(workbench_parser().parse_args(['publish', '--workspace', str(ROOT), '--input', str(output)]))


if __name__ == '__main__':
    raise SystemExit(main())
