#!/usr/bin/env python3
"""Turn public snapshots into an editable, conservatively labeled report."""
import argparse
import json
import re
import sys
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit


BEIJING = timezone(timedelta(hours=8))
BOARDS = {
    'hot': ('抖音热歌', 'https://xingyuan.beer/board/douyin/douyin-music-hot'),
    'rise': ('抖音飙升', 'https://xingyuan.beer/board/douyin/douyin-music-rise'),
    'qishui_hot': ('汽水热歌', 'https://xingyuan.beer/board/qishui/qishui-hot'),
    'qishui_new': ('汽水新歌', 'https://xingyuan.beer/board/qishui/qishui-new'),
    'qq_douyin': ('QQ 抖音热歌', 'https://y.qq.com/n/ryqq_v2/toplist/60'),
    'netease_hot': ('网易云热歌', 'https://xingyuan.beer/board/netease/netease-hot'),
    'netease_new': ('网易云新歌', 'https://xingyuan.beer/board/netease/netease-new'),
    'netease_rise': ('网易云飙升', 'https://xingyuan.beer/board/netease/netease-rise'),
}
BGM = re.compile(r'伴奏|纯音乐|纯音|氛围|remix|剪辑|降速|变速|纯享|\bbgm\b|\bdj\b', re.I)


def identity(song):
    def normalized(text):
        value = unicodedata.normalize('NFKC', text).casefold()
        return ' '.join(value.split())

    return normalized(song['title']), tuple(sorted(normalized(artist) for artist in song['artists']))


def playable_rows(board):
    for song in board.get('tracks', []):
        url = song.get('url')
        if not isinstance(url, str):
            continue
        parsed = urlsplit(url)
        if parsed.scheme in {'http', 'https'} and parsed.hostname and song.get('artists'):
            yield song


def make_song(records, summary):
    links = []
    for key, song in records:
        label, url = BOARDS[key]
        links.append({'label': label, 'rank': song['rank'], 'url': url})
    _, first = records[0]
    return {
        'title': first['title'], 'artist': '、'.join(first['artists']), 'ranks': links,
        'summary': summary, 'url': first['url'], 'playback': 'unchecked',
        'action': '原声页' if urlsplit(first['url']).path.startswith('/music/') else '曲目页',
    }


def prepare(raw):
    when = datetime.fromisoformat(raw['collected_at'].replace('Z', '+00:00'))
    if when.tzinfo is None:
        raise ValueError('取数记录缺少时区')
    original = {**raw['music'], **raw.get('music_support', {})}
    collected = {key: original[key] for key in BOARDS if original.get(key, {}).get('tracks')}
    charts, grouped = [], {}
    for key, board in collected.items():
        label, url = BOARDS[key]
        charts.append({
            'name': board['name'], 'url': url, 'captured_at': board['captured_at'],
            'released_at': board.get('released_at') or '',
            'tracks': [{k: song[k] for k in ('rank', 'title', 'artists')} for song in board['tracks']],
        })
        for song in playable_rows(board):
            grouped.setdefault(identity(song), {}).setdefault(key, song)

    multi = []
    available = [(key, entries) for key, entries in grouped.items()
                 if len(entries) >= 2 and not BGM.search(key[0])]
    available.sort(key=lambda pair: (-len(pair[1]), min(song['rank'] for song in pair[1].values())))
    occupied = set()
    for song_id, entries in available[:8]:
        ordered = sorted(entries.items(), key=lambda pair: (pair[0] in {'hot', 'rise'}, pair[1]['rank']))
        multi.append(make_song(ordered, f'同歌名、同歌手见于 {len(entries)} 张榜。'))
        occupied.add(song_id)

    rising = []
    for key, label, limit in [('rise', '抖音飙升榜', 5), ('netease_rise', '网易云飙升榜', 3)]:
        selection = [song for song in playable_rows(collected.get(key, {})) if identity(song) not in occupied]
        for song in selection[:limit]:
            same_snapshot = collected[key].get('comparison') == 'same_snapshot'
            timing = '；本轮沿用上一份快照。' if same_snapshot else '；这里显示榜位。'
            rising.append(make_song([(key, song)], f'{label}第 {song["rank"]} 名{timing}'))
            occupied.add(identity(song))

    bgm = []
    for key in ('hot', 'rise', 'qishui_hot'):
        for song in playable_rows(collected.get(key, {})):
            if identity(song) in occupied or not BGM.search(song['title']):
                continue
            bgm.append(make_song([(key, song)], '上榜名称带有配乐或剪辑版提示，可先试听核对。'))
            occupied.add(identity(song))
            if len(bgm) == 7:
                break
        if len(bgm) == 7:
            break

    meme = raw.get('memes', {})
    sources = [{'label': '抖音热榜', 'url': 'https://www.douyin.com/share/billboard'},
               {'label': '抖音挑战榜', 'url': 'https://xingyuan.beer/board/douyin/douyin-challenge'}]
    notes = []
    for kind in ('weekly', 'daily'):
        source = meme.get(kind, {})
        if not source:
            continue
        name = source['name']
        value = {'unavailable': '暂未取到', 'no_new': '已读取，本轮无新增'}.get(source['status'], '已读取，待核原帖')
        notes.append(f'{name}：{value}。')
        sources.append({'label': name, 'url': source['source']})
    unavailable = [BOARDS[k][0] for k in original if k in BOARDS and k not in collected]
    music_note = ('已读取 ' + str(len(charts)) + ' 张音乐榜，试听状态等待实查。') if charts else '本轮音乐榜暂未取到。'
    if unavailable:
        music_note += '缺数：' + '、'.join(unavailable) + '。'
    return {
        'date': when.astimezone(BEIJING).date().isoformat(), 'updated_at': when.isoformat(),
        'music': {'groups': {'multi': multi, 'rising': rising, 'bgm': bgm}, 'charts': charts, 'note': music_note},
        'topics': {'items': [], 'note': '候选等待核对原帖、近期热度和跟进理由。'},
        'videos': {'items': [], 'note': '等待确认原帖画面、近期热度和同一时点的赞评藏转。'},
        'sources': sources, 'notes': notes,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    try:
        report = prepare(json.loads(args.input.read_text(encoding='utf-8')))
        with args.output.open('x', encoding='utf-8') as file:
            print(json.dumps(report, ensure_ascii=False, indent=2), file=file)
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f'准备日报草稿失败：{error}', file=sys.stderr)
        return 1
    print(args.output.resolve())
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
