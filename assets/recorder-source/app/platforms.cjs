const { gunzipSync } = require('node:zlib');

const hosts = { douyin: 'douyin.com', kuaishou: 'kuaishou.com' };
const liveHome = { douyin: 'https://live.douyin.com/', kuaishou: 'https://live.kuaishou.com/' };

function platformURL(platform, input) {
  const candidate = String(input).match(/https?:\/\/[^\s<>，。；、\uFF01\uFF09]+/i)?.[0] ||
    (platform === 'douyin' && /^\d{4,20}$/.test(input) ? liveHome.douyin + input : input);
  try {
    const url = new URL(candidate.includes('://') ? candidate : 'https://' + candidate);
    const root = hosts[platform];
    if (!root || url.protocol !== 'https:' || url.username || url.password || url.port ||
      !(url.hostname === root || url.hostname.endsWith('.' + root))) return null;
    return url;
  } catch {
    return null;
  }
}

function recordingRoomURL(platform, source) {
  const url = platformURL(platform, source);
  if (!url) return null;
  if (platform === 'douyin' && url.hostname === 'live.douyin.com') {
    const direct = url.pathname.match(/^\/(\d{4,20})\/?$/)?.[1];
    const selected = /^\/categorynew\/[0-9_]+\/?$/.test(url.pathname) ? url.searchParams.get('live_web_rid') : null;
    const id = direct ?? selected;
    return id && /^\d{4,20}$/.test(id) ? new URL(id, liveHome.douyin).href : null;
  }
  if (platform === 'kuaishou' && url.hostname === 'live.kuaishou.com' && /^\/u\/[^/]+\/?$/.test(url.pathname)) {
    return url.origin + url.pathname.replace(/\/$/, '');
  }
  return null;
}

function protobuf(buffer) {
  const fields = new Map();
  let pos = 0;
  function varint() {
    let n = 0n;
    for (let shift = 0n; shift < 70n && pos < buffer.length; shift += 7n) {
      const byte = buffer[pos++];
      n |= BigInt(byte & 127) << shift;
      if (byte < 128) return n;
    }
    throw new Error('Invalid varint');
  }
  while (pos < buffer.length) {
    const tag = Number(varint());
    const wire = tag & 7;
    const key = tag >>> 3;
    if (!key) throw new Error('Invalid field');
    let value;
    if (wire === 0) {
      value = varint();
    } else {
      const length = wire === 2 ? Number(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (length < 0 || length > buffer.length - pos) throw new Error('Invalid field length');
      value = buffer.subarray(pos, pos + length);
      pos += length;
    }
    const prior = fields.get(key);
    if (prior) prior.push(value);
    else fields.set(key, [value]);
  }
  return fields;
}

const field = (map, key) => map.get(key)?.[0];
const text = (map, key) => {
  const value = field(map, key);
  return Buffer.isBuffer(value) ? value.toString('utf8') : undefined;
};
const number = (map, key) => {
  const value = field(map, key);
  if (typeof value === 'bigint') return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : String(value);
};
const nested = (map, key) => {
  const data = field(map, key);
  return Buffer.isBuffer(data) ? protobuf(data) : new Map();
};
const unpack = (data, gzip = false) => {
  if (!Buffer.isBuffer(data) || data.length > 4 * 1024 * 1024) return Buffer.alloc(0);
  return gzip || (data[0] === 0x1f && data[1] === 0x8b) ?
    gunzipSync(data, { maxOutputLength: 8 * 1024 * 1024 }) : data;
};

function douyinResponse(buffer, emit) {
  for (const entry of protobuf(buffer).get(1) ?? []) {
    if (!Buffer.isBuffer(entry)) continue;
    const message = protobuf(entry);
    const method = text(message, 1);
    if (!['WebcastChatMessage', 'WebcastRoomUserSeqMessage', 'WebcastLikeMessage'].includes(method)) continue;
    const body = nested(message, 2);
    if (method === 'WebcastChatMessage') {
      const user = nested(body, 2);
      emit({ type: 'chat', id: String(field(message, 3) ?? field(nested(body, 1), 2) ?? ''),
        nickname: text(user, 3), text: text(body, 3), serverTime: number(nested(body, 1), 4) });
    } else if (method === 'WebcastRoomUserSeqMessage') {
      emit({ type: 'stats', online: number(body, 3) ?? text(body, 9),
        cumulative: text(body, 11) || number(body, 7) || text(body, 8),
        cumulativeKind: text(body, 11) ? 'total_page_views' : 'total_unique_viewers' });
    } else {
      if (number(body, 9)) continue;
      emit({ type: 'stats', likes: number(body, 3) });
    }
  }
}

function kuaishouFrame(frame, emit) {
  const type = number(frame, 1);
  if (type !== 310 && type !== 340) return;
  const body = protobuf(unpack(field(frame, 3), number(frame, 2) === 2));
  if (type === 340) {
    emit({ type: 'stats', online: text(body, 2) });
    return;
  }
  emit({ type: 'stats', online: text(body, 1), likes: text(body, 2) });
  for (const entry of body.get(5) ?? []) {
    if (!Buffer.isBuffer(entry)) continue;
    const comment = protobuf(entry);
    if (number(comment, 7) === 2) continue;
    emit({ type: 'chat', id: text(comment, 1), nickname: text(nested(comment, 2), 2), text: text(comment, 3) });
  }
}

function socketFrame(platform, buffer, emit) {
  const frame = protobuf(buffer);
  if (platform === 'douyin') {
    const type = text(frame, 7);
    if (type && type !== 'msg') return;
    douyinResponse(unpack(field(frame, 8), text(frame, 6) === 'gzip'), emit);
  } else {
    kuaishouFrame(frame, emit);
  }
}

function firstCount(...values) {
  return values.find(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ||
    typeof value === 'string' && /^\s*\d[\d,.]*\s*[万亿wWkK]?\s*\+?\s*$/.test(value));
}

function roomStats(platform, json) {
  const root = json?.data ?? json;
  if (platform === 'douyin') {
    const data = root?.data?.[0] ?? root?.room ?? root?.roomInfo?.room ?? root?.roomStore?.roomInfo?.room;
    if (!data) return null;
    const watched = data.watched_show ?? data.watchedShow;
    const pageViews = firstCount(watched?.number, watched?.display_short, watched?.displayShort,
      data.stats?.total_pv, data.stats?.totalPv);
    return { type: 'stats', online: firstCount(data.user_count, data.userCount, root.user_count),
      likes: firstCount(data.stats?.like_count, data.roomStats?.likeCount, data.like_count),
      cumulative: pageViews ?? firstCount(data.stats?.total_user, data.stats?.totalUser),
      cumulativeKind: pageViews !== undefined ? 'total_page_views' : 'total_unique_viewers' };
  }
  const data = root?.liveStream ?? root?.liveRoom?.liveStream ?? root?.liveDetail?.liveStream ??
    root?.liveRoomInfo?.liveStream ?? root?.liveRoom?.liveStreamDetail?.liveStream ??
    root?.liveStreamDetails?.liveStream ?? root?.liveStreamDetail?.liveStream;
  if (!data) return null;
  return { type: 'stats', online: firstCount(data.watchingCount, data.displayWatchingCount),
    likes: firstCount(data.likeCount, data.displayLikeCount),
    cumulative: firstCount(data.totalWatchingCount, data.totalViewCount, data.displayTotalWatchingCount),
    cumulativeKind: 'platform_total_views' };
}

module.exports = { liveHome, platformURL, recordingRoomURL, firstCount, roomStats, douyinResponse, socketFrame };
