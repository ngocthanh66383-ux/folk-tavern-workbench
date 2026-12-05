"""Collect daily topic rankings and verify recent music videos."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
import json
import re
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen

from hotspots import BEIJING, CONTENT_ERRORS, download

TOPIC_FEED = 'https://douyinhuo.cn/api/data?platform=douyin&limit=12'
CHALLENGES = 'https://xingyuan.beer/board/douyin/douyin-challenge'
DOUYIN_VIDEOS = 'https://okdata.online/zh/tools/hot-search/douyin/videos-low-fan/'
BILI_POPULAR = 'https://www.bilibili.com/v/popular/all'
BILI_API = 'https://api.bilibili.com/x/web-interface/'
FORMAT = re.compile(r'翻唱|弹唱|清唱|我为你唱|戏腔|指弹|合奏|独奏|演奏|一人一句|一人一段|一人多声部|一人乐队')
SKIP = re.compile(r'AI翻唱|搬运|流量向合集|全员混剪|演唱会饭拍|百万大场面', re.I)
BV = r'BV[A-Za-z0-9]{10}'
METRICS = ('likes', 'comments', 'saves', 'shares')


def capture_topic_boards(raw, now):
    boards = []
    notes = []
    try:
        payload = json.loads(download(TOPIC_FEED))
        source = next(p for p in payload['platforms'] if p['id'] == 'douyin')
        captured = datetime.fromisoformat(payload['last_update'])
        captured = captured.astimezone(BEIJING) if captured.tzinfo else captured.replace(tzinfo=BEIJING)
        age = now - captured
        if source.get('stale') or source.get('status', 'ok') != 'ok' or captured.date() != now.date():
            raise ValueError('本日快照暂缺')
        if not -timedelta(minutes=5) <= age <= timedelta(hours=6):
            raise ValueError('快照时间无法作为本轮热榜')
        items = [
            {'rank': item['rank'], 'title': item['title'], 'url': item['url']}
            for item in source['items']
            if urlsplit(item['url']).hostname == 'www.douyin.com'
            and re.fullmatch(r'/hot/[0-9]+/?', urlsplit(item['url']).path)
        ]
        if not items:
            raise ValueError('没有可核对的抖音话题链接')
        boards.append({'name': '抖音热点榜', 'url': TOPIC_FEED, 'captured_at': captured.isoformat(), 'items': items})
    except (OSError, StopIteration, *CONTENT_ERRORS):
        notes.append('抖音热点榜本轮暂缺有效快照。')
    challenge = raw.get('music_support', {}).get('douyin_challenge', {})
    if challenge.get('status') in {'available', 'unchanged'}:
        captured = datetime.fromisoformat(challenge['captured_at'])
        if captured.date() == now.date():
            items = []
            for track in challenge['tracks'][:10]:
                title = track['title']
                item = {'rank': track['rank'], 'title': title,
                        'url': 'https://www.douyin.com/search/' + quote(title)}
                original = urlsplit(track.get('url') or '')
                if original.hostname == 'www.douyin.com' and re.fullmatch(r'/music/[0-9]+/?', original.path):
                    item['audio_url'] = track['url']
                items.append(item)
            boards.append({'name': '抖音挑战榜', 'url': CHALLENGES,
                           'captured_at': captured.isoformat(), 'items': items})
    if not any(board['name'] == '抖音挑战榜' for board in boards):
        notes.append('抖音挑战榜本轮暂缺有效快照。')
    notes.append('榜单显示当前排名，涉及的原声可从对应话题打开。')
    return {'items': [], 'boards': boards, 'note': ' '.join(notes)}


def topic_and_video_sources(raw, extra_bvids, read_douyin_video):
    with ThreadPoolExecutor(max_workers=3) as pool:
        topic_job = pool.submit(capture_topic_boards, raw, datetime.now(BEIJING))
        douyin_job = pool.submit(capture_douyin_videos, read_douyin_video)
        bili_job = pool.submit(capture_bili_videos, raw, extra_bvids)
        topics = topic_job.result()
        douyin, douyin_note = douyin_job.result()
        bili, bili_note = bili_job.result()
    videos = sorted(douyin + bili, key=lambda row: (not row['url'].startswith('https://www.douyin.com/'),
                                                    -row['likes']))
    return topics, {'items': videos[:6], 'note': ' '.join([douyin_note, bili_note])}


def music_format(title, category=''):
    return FORMAT.search(title) or category in ('翻唱', '演奏')


def recent(published, checked):
    return timedelta(0) <= checked - published <= timedelta(days=7)


def full_metrics(stats, mapping):
    values = {name: stats.get(field) for name, field in zip(METRICS, mapping)}
    return values if all(type(value) is int and value >= 0 for value in values.values()) else None


def capture_douyin_videos(read_video):
    try:
        page = download(DOUYIN_VIDEOS, user_agent='Mozilla/5.0')
        blocks = re.findall(r'<script[^>]*type=["\']application/ld\+json["\'][^>]*>(.*?)</script>', page, re.S)
        rows = []
        for block in blocks:
            document = json.loads(block)
            for node in document.get('@graph', [document]):
                if node.get('@type') == 'ItemList':
                    rows.extend(node.get('itemListElement', []))
        if not rows:
            raise ValueError('榜单暂缺')
        result = []
        for row in rows:
            name = row.get('name', '')
            path = urlsplit(row.get('url', '')).path
            vid = re.fullmatch(r'/video/([0-9]{15,22})/?', path)
            if vid and music_format(name) and not SKIP.search(name):
                try:
                    item = read_video(vid[1], row['position'])
                except (OSError, *CONTENT_ERRORS):
                    continue
                if item:
                    result.append(item)
        return result, ('抖音低粉爆款榜已核对。' if result else '抖音低粉爆款榜本轮暂无四项互动齐全的音乐作品。')
    except (OSError, *CONTENT_ERRORS):
        return [], '抖音低粉爆款榜本轮暂不可用。'


def bili_data(path):
    request = Request(BILI_API + path, headers={'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.bilibili.com/'})
    with urlopen(request, timeout=12) as response:
        payload = json.load(response)
    if payload.get('code') != 0:
        raise ValueError('B 站公开数据暂不可用')
    return payload['data']


def bili_candidates():
    data = bili_data('popular?ps=50&pn=1')
    return [(row['bvid'], rank) for rank, row in enumerate(data['list'], 1)
            if music_format(row['title'], row.get('tname')) and not SKIP.search(row['title'])]


def capture_bili_videos(raw, extra_bvids):
    failure = False
    try:
        candidates = dict(bili_candidates())
    except (OSError, *CONTENT_ERRORS):
        failure = True
        candidates = {}
    feigua = raw.get('video', {}).get('bilibili_fallback', {})
    daily_chart = {entry['title']: entry for entry in feigua.get('entries', [])}
    for entry in daily_chart.values():
        match = re.search(BV, entry.get('url') or '')
        if match:
            candidates.setdefault(match[0], None)
    for bvid in extra_bvids:
        candidates.setdefault(bvid, None)
    videos = []
    missing = 0
    for bvid, rank in list(candidates.items())[:12]:
        if not re.fullmatch(BV, bvid):
            continue
        try:
            row = bili_data('view?bvid=' + bvid)
            checked = datetime.now(BEIJING)
            published = datetime.fromtimestamp(row['pubdate'], BEIJING)
            metrics = full_metrics(row['stat'], ('like', 'reply', 'favorite', 'share'))
            if not metrics or row['bvid'] != bvid:
                missing += 1
                continue
            title = row['title'].strip()
            category = row.get('tname', '')
            if not recent(published, checked) or not music_format(title, category) or SKIP.search(title):
                continue
            daily_row = daily_chart.get(title)
            if daily_row and daily_row['author'] == row['owner']['name']:
                evidence = f'飞瓜 B 站音乐日榜 #{daily_row["rank"]}，当日新增播放 {daily_row["views_added"]}。'
                source_url = feigua['source']
            elif rank is not None:
                evidence = f'B 站综合热门 #{rank}。'
                source_url = BILI_POPULAR
            else:
                continue
            format_match = FORMAT.search(title)
            style = format_match[0] if format_match else category
            videos.append({'title': title, 'author': row['owner']['name'],
                           'published_at': published.isoformat(), 'checked_at': checked.isoformat(),
                           'url': 'https://www.bilibili.com/video/' + bvid + '/',
                           'reason': f'{evidence}可参考{style}的呈现形式。', 'source_url': source_url,
                           'status': 'new', **metrics})
        except (OSError, *CONTENT_ERRORS):
            missing += 1
    note = 'B 站综合热门暂不可用。' if failure else 'B 站按近 7 天发布的音乐作品筛选。'
    if missing:
        note += f' {missing} 条 B 站候选的原帖数据暂缺。'
    return videos, note
