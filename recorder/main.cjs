const { app, BrowserWindow, WebContentsView, dialog, ipcMain, powerSaveBlocker, session, shell } = require('electron');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { platformURL, recordingRoomURL, liveHome, firstCount, roomStats, douyinResponse, socketFrame } = require('./platforms.cjs');
const { planName, markerName, parseTrial, parseTrialLink, ffmpegPath, buildClip, exportVertical, checkedClip, safeFilename } = require('./clips.cjs');

app.setName('直播录制');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const pollInterval = 1800;
const stalledAfter = 8000;
const offlineAfter = 4600;
const timeOptions = new Set([0, 1, 5, 10, 30]);
const runFile = promisify(execFile);

const { renderReview, reviewName, markKinds } = require('./review.cjs');
const crops = new Set(['left', 'center', 'right']);
const cropFor = url => (settings.cropByRoom ?? {})[url] || 'center';
const labels = { douyin: '抖音', kuaishou: '快手' };
const keys = Object.keys(labels);
const now = () => Math.round(performance.timeOrigin + performance.now());
const readableTime = ms => new Date(ms).toISOString();
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const defaultFolder = () => fixtureRoot && process.env.LIVE_RECORDER_TEST_FOLDER || path.join(app.getPath('videos'), '直播录制');
const fixtureRoot = !app.isPackaged && process.env.LIVE_RECORDER_FIXTURES;
const fixtureSegmentLength = fixtureRoot && Number(process.env.LIVE_RECORDER_TEST_SEGMENT_MS);
const fixtureMinute = fixtureRoot && Number(process.env.LIVE_RECORDER_TEST_MINUTE_MS);
const minuteLength = fixtureMinute >= 2000 ? fixtureMinute : 60000;
const segmentLength = fixtureSegmentLength >= 2000 ? fixtureSegmentLength : 60000;
if (fixtureRoot) app.setPath('userData', process.env.LIVE_RECORDER_TEST_PROFILE);
const emptyStats = () => ({ online: null, likes: null, cumulative: null, cumulativeKind: null });
const errorText = e => e?.message || String(e);

let win;
let settings;
let selected = 'douyin';
let closing = false;
let armed;
let wakeLock;
let reopenedArchive;
let windowReady = false;
let pendingTrialLink;
const rooms = new Map(keys.map(platform => [platform, {
  platform, stats: emptyStats(), seen: new Set(), comments: [], count: 0,
  status: 'empty', link: '', title: '', audioMuted: false,
}]));

function info(room) {
  return { platform: room.platform, status: room.status, link: room.link, title: room.title,
    stats: room.stats, started: room.recording?.start ?? null, plannedDuration: room.recording?.limitMs ?? null, phase: room.recording?.phase ?? 'idle',
    count: room.count, comments: room.comments, audioMuted: room.audioMuted, result: room.result, trial: room.recording?.trial ?? room.markArchive?.trial ?? null,
    health: room.recording?.signals ?? null, crop: cropFor(room.recording?.url ?? room.markArchive?.url ?? room.observedRoom),
    marks: room.recording?.marks ?? room.markArchive?.marks ?? [], warning: room.warning, segments: room.recording?.segments.length ?? room.result?.segments ?? 0 };
}

function publish(room) {
  if (win && !win.isDestroyed()) win.webContents.send('room:update', info(room));
}

function metricRow(room, ms, manual) {
  const rec = room.recording;
  const { online, likes, cumulative, cumulativeKind } = room.stats;
  const cells = [readableTime(ms), Math.max(0, ms - rec.start), online, likes, cumulative, cumulativeKind];
  if (manual !== undefined) {
    cells[4] = manual;
    cells[5] = 'manual';
  }
  rec.rows.push(cells.map(value => value == null ? '' : '"' + String(value).replaceAll('"', '""') + '"').join(',') + '\n');
}

async function flushLogs(rec) {
  const work = async () => {
    if (rec.lines.length) await rec.chat.writeFile(rec.lines.splice(0).join(''));
    if (rec.rows.length) await rec.metrics.writeFile(rec.rows.splice(0).join(''));
  };
  rec.logTail = rec.logTail.then(work);
  await rec.logTail;
}

function onData(room, event, received = now()) {
  if (!event) return;
  const rec = room.recording;
  if (event.type === 'stats') {
    let changed = false;
    for (const key of ['online', 'likes', 'cumulative']) {
      const value = firstCount(event[key]);
      if (value === undefined || value === room.stats[key]) continue;
      if (key === 'cumulative' && room.stats.cumulativeKind === 'total_page_views' &&
          event.cumulativeKind === 'total_unique_viewers') continue;
      room.stats[key] = value;
      if (key === 'cumulative') room.stats.cumulativeKind = event.cumulativeKind;
      changed = true;
    }
    if (changed) publish(room);
    return;
  }
  if (event.source !== 'page') room.wireChatAt = received;
  const nickname = String(event.nickname || '').slice(0, 200);
  const message = String(event.text || '').trim().slice(0, 3000);
  if (!message || (event.id && room.seen.has(event.id))) return;
  if (event.id) {
    room.seen.add(event.id);
    if (room.seen.size > 20000) room.seen.delete(room.seen.values().next().value);
  }
  if (!rec?.start || rec.phase !== 'recording' || received < rec.start) return;
  const item = { timestamp: readableTime(received), video_ms: received - rec.start, nickname, text: message };
  if (typeof event.serverTime === 'number' && event.serverTime > 0) {
    const ts = event.serverTime < 1e12 ? event.serverTime * 1000 : event.serverTime;
    if (ts >= 1e12 && ts < 5e12) item.platform_timestamp = readableTime(ts);
  }
  rec.lines.push(JSON.stringify(item) + '\n');
  room.count++;
  room.comments = [item, ...room.comments].slice(0, 12);
  if (!room.updatePending) {
    room.updatePending = setTimeout(() => {
      room.updatePending = null;
      publish(room);
    }, 260);
  }
}

const readPage = `(() => {
  const player = document.querySelector('[data-e2e="living-container"]') || document;
  const video = Array.from(player.querySelectorAll('video'))
    .filter(v => v.videoWidth && v.getBoundingClientRect().width > 100)
    .sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height -
      a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0];
  const text = document.body?.innerText?.slice(0, 8000) || '';
  const count = '(\\\\d[\\\\d,.]*\\\\s*[万亿wWkK]?\\\\s*\\\\+?)';
  function metric(label) {
    return text.match(new RegExp('(?:' + label + ')[：:\\\\s]*' + count, 'm'))?.[1]?.trim() ??
      text.match(new RegExp('(?:^|\\\\n|\\\\s)' + count + '\\\\s*(?:' + label + ')(?!\\\\S)', 'm'))?.[1]?.trim();
  }
  const chatSelector = '.webcast-chatroom___content-with-emoji-text';
  const chatKey = Symbol.for('local.live-recorder.chat');
  const chatRoot = document.querySelector('.webcast-chatroom');
  if (chatRoot && !window[chatKey]) {
    const seen = new WeakMap();
    const queue = [];
    function read(el) {
      if (!el) return;
      const row = el.closest('.webcast-chatroom___item');
      const message = el.textContent.trim();
      const full = row?.textContent.trim() || '';
      const name = full.endsWith(message) ? full.slice(0, -message.length).trim().replace(/[：:]$/, '').trim() : '';
      if (!message || !name || seen.get(el) === full) return;
      seen.set(el, full);
      queue.push({ type: 'chat', nickname: name, text: message, at: Date.now(), source: 'page' });
      if (queue.length > 350) queue.shift();
    }
    chatRoot.querySelectorAll(chatSelector).forEach(el => seen.set(el, el.closest('.webcast-chatroom___item')?.textContent.trim()));
    const observer = new MutationObserver(records => {
      for (const record of records) {
        const changed = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        read(changed?.closest(chatSelector));
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.matches(chatSelector)) read(node);
          node.querySelectorAll(chatSelector).forEach(read);
        }
      }
    });
    observer.observe(chatRoot, { childList: true, subtree: true, characterData: true });
    window[chatKey] = queue;
  }
  const initial = window.__INITIAL_STATE__;
  const liveroom = initial?.liveroom;
  const active = liveroom?.playList?.[liveroom.activeIndex || 0]?.liveStream;
  const douyinLikes = document.querySelector('[data-e2e="rooom-info-bar-anchor"]')
    ?.textContent.match(/([0-9][0-9,.]*[万亿]?[+]?)\\s*本场点赞/)?.[1];
  const state = active ?? initial?.liveRoom?.liveStream ?? initial?.liveRoom?.liveStreamDetail?.liveStream ??
    initial?.liveRoom?.liveStreamDetails?.liveStream ?? initial?.liveStream?.liveStream ??
    initial?.liveRoom?.liveStreamDetails ?? initial?.liveRoom?.liveStreamDetail;
  return {
    playing: Boolean(video && !video.paused && !video.ended && video.readyState >= 2),
    playhead: video?.currentTime ?? null,
    audioMuted: Boolean(video?.muted || video?.volume === 0),
    text: text.slice(0, 1800), title: document.title,
    comments: window[chatKey]?.splice(0) ?? [],
    nickname: document.querySelector('[data-e2e="live-room-nickname"]')?.textContent.trim(),
    stats: { online: state?.watchingCount ?? document.querySelector('[data-e2e="live-room-audience"]')?.textContent.trim() ??
      metric('在线人数|当前在线'),
      likes: state?.likeCount ?? douyinLikes ?? metric('本场点赞|点赞数|获赞'),
      cumulative: state?.totalWatchingCount ?? state?.totalViewCount ??
        metric('累计观看人次|累计观看|累计观众|总观看人次') }
  };
})()`;

function resetRoom(room) {
  room.stats = emptyStats();
  room.seen.clear();
  room.wireChatAt = null;
  room.title = '';
  room.hasPlayed = false;
  room.playhead = null;
  room.offlineSince = null;
  room.navigation = (room.navigation || 0) + 1;
  room.status = 'loading';
  if (!room.recording) {
    room.warning = null;
    room.lastPictureAt = null;
  }
  publish(room);
}

function roomAddress(platform, url) {
  if (typeof url !== 'string') return null;
  if (fixtureRoot && url.startsWith(fixtureRoot)) return url;
  return recordingRoomURL(platform, url);
}

async function inspectPage(room) {
  const wc = room.view?.webContents;
  if (!wc || wc.isDestroyed() || room.inspecting || room.status === 'empty') return;
  const url = wc.getURL();
  if (!url || url === 'about:blank') return;
  const navigation = room.navigation;
  room.inspecting = true;
  let deadline;
  try {
    const read = wc.debugger.isAttached()
      ? wc.debugger.sendCommand('Runtime.evaluate', { expression: readPage, returnByValue: true }).then(value => value.result.value)
      : wc.executeJavaScript(readPage);
    const result = await Promise.race([read, new Promise(resolve => { deadline = setTimeout(resolve, 2500); })]);
    if (!result) return;
    if (wc.getURL() !== url || room.navigation !== navigation) return;
    const title = (result.nickname || result.title || '').trim();
    const address = roomAddress(room.platform, url);
    const limited = /请求过快|请完成安全验证|网络环境存在异常|滑块验证|访问过于频繁|登录后观看直播|登录后可观看|请先登录/.test(result.text);
    const offline = /直播已结束|直播间已关闭|主播已下播|主播暂未开播|暂未开播|主播不在/.test(result.text);
    const playing = Boolean(address && result.playing);
    const status = playing ? 'ready' : limited ? 'verify' : offline ? 'offline' :
      room.hasPlayed ? 'paused' : 'waiting';
    const observed = now();
    if (playing) {
      room.hasPlayed = true;
      if ((!room.recording || room.recording.url === address) &&
          (room.playhead === null || Math.abs(result.playhead - room.playhead) > 0.01)) {
        room.lastPictureAt = observed;
        room.playhead = result.playhead;
      }
    }
    if (status === 'offline') {
      if (!room.observedAt || observed - room.observedAt > 2 * pollInterval + 650) room.offlineSince = null;
      room.offlineSince ??= observed;
    } else {
      room.offlineSince = null;
    }
    room.observedAt = observed;
    room.observedRoom = address;
    if (room.status !== status || room.title !== title || room.audioMuted !== result.audioMuted) {
      room.status = status;
      room.title = title;
      room.audioMuted = result.audioMuted;
      publish(room);
    }
    const fallback = { type: 'stats', cumulativeKind: 'page_display' };
    for (const key of ['online', 'likes', 'cumulative']) {
      if (room.stats[key] === null) fallback[key] = result.stats[key];
    }
    onData(room, fallback);
    if (room.platform === 'douyin' && (!room.wireChatAt || now() - room.wireChatAt > 10000)) {
      for (const item of result.comments) onData(room, item, item.at);
    }
  } catch {
    // The page may have navigated during evaluation.
  } finally {
    clearTimeout(deadline);
    room.inspecting = false;
  }
}

function watchNetwork(room, wc) {
  const dev = wc.debugger;
  const sockets = new Set();
  const responses = new Map();
  dev.on('message', async (_, method, event, targetSession) => {
    const requestId = (targetSession || '') + ':' + event.requestId;
    try {
      if (method === 'Target.attachedToTarget') {
        await dev.sendCommand('Network.enable', {}, event.sessionId);
      } else if (method === 'Network.webSocketCreated') {
        const url = new URL(event.url);
        const domain = url.hostname;
        const pattern = room.platform === 'douyin' ? /(?:^|\.)(?:douyin\.com|amemv\.com|bytegoofy\.com)$/ :
          /(?:^|\.)(?:kuaishou\.com|gifshow\.com|ksapisrv\.com|kwaixiaodian\.com|kwai\.com|kskwai\.com|yximgs\.com)$/;
        if (pattern.test(domain) || (fixtureRoot && domain === '127.0.0.1')) sockets.add(requestId);
      } else if (method === 'Network.webSocketClosed') {
        sockets.delete(requestId);
      } else if (method === 'Network.webSocketFrameReceived' && sockets.has(requestId) &&
        event.response.opcode === 2 && event.response.payloadData.length <= 6 * 1024 * 1024) {
        const received = now();
        socketFrame(room.platform, Buffer.from(event.response.payloadData, 'base64'), item => onData(room, item, received));
      } else if (method === 'Network.responseReceived' && event.response.status === 200) {
        const url = new URL(event.response.url);
        if (!platformURL(room.platform, url.href)) return;
        if (/\/webcast\/im\/fetch\/?$/.test(url.pathname)) responses.set(requestId, 'poll');
        else if (/\/webcast\/room\/web\/enter\/?$/.test(url.pathname) || /\/(?:live_graphql|live_api\/liveroom\/livedetail)\/?$/.test(url.pathname)) {
          responses.set(requestId, 'room');
        }
      } else if (method === 'Network.loadingFailed') {
        responses.delete(requestId);
      } else if (method === 'Network.loadingFinished' && responses.has(requestId)) {
        const type = responses.get(requestId);
        responses.delete(requestId);
        if (event.encodedDataLength > 3 * 1024 * 1024) return;
        const { body, base64Encoded } = await dev.sendCommand('Network.getResponseBody', { requestId: event.requestId }, targetSession);
        if (body.length > 4 * 1024 * 1024) return;
        if (type === 'poll') douyinResponse(Buffer.from(body, base64Encoded ? 'base64' : 'utf8'), item => onData(room, item));
        else {
          const json = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
          for (const item of Array.isArray(json) ? json : [json]) onData(room, roomStats(room.platform, item));
        }
      }
    } catch {
      // Other payloads and packets from a protocol revision can be skipped independently.
    }
  });
  dev.attach('1.3');
  // Enable before sending the first platform navigation.
  return Promise.all([
    dev.sendCommand('Network.enable', { maxPostDataSize: 0 }),
    dev.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }),
  ]);
}

function layout() {
  const [width, height] = win.getContentSize();
  for (const room of rooms.values()) {
    room.view?.setBounds({ x: 413, y: 132, width: width - 433, height: height - 183 });
  }
  const front = rooms.get(selected)?.view;
  for (const { view } of rooms.values()) view?.setVisible(Boolean(front));
  if (front) win.contentView.addChildView(front);
}

async function makeRoom(room) {
  if (room.view) return room.view.webContents;
  const view = new WebContentsView({ webPreferences: {
    partition: 'persist:live-' + room.platform, sandbox: true, contextIsolation: true,
    nodeIntegration: false, backgroundThrottling: false,
  } });
  view.setBackgroundColor('#171a1e');
  room.view = view;
  const wc = view.webContents;
  win.contentView.addChildView(view, 0);
  layout();
  const ses = wc.session;
  ses.setPermissionRequestHandler((_, __, respond) => respond(false));
  ses.setPermissionCheckHandler(() => false);
  const allowed = url => Boolean(platformURL(room.platform, url) || (fixtureRoot && url.startsWith(fixtureRoot)));
  wc.setWindowOpenHandler(({ url }) => {
    if (allowed(url) && !room.recording) wc.loadURL(url).catch(() => {});
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => {
    if (!allowed(url) || room.recording) event.preventDefault();
  });
  wc.on('will-redirect', (event, url, _, main) => {
    if (main && !allowed(url)) event.preventDefault();
  });
  wc.on('did-start-navigation', (_event, url, sameDocument, main) => {
    if (main && !sameDocument && url !== 'about:blank') resetRoom(room);
  });
  wc.on('dom-ready', () => inspectPage(room));
  wc.on('did-finish-load', () => inspectPage(room));
  wc.on('did-fail-load', (_, code, description, __, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    room.status = 'error';
    room.offlineSince = null;
    room.warning = '直播页加载失败（' + description + '）';
    publish(room);
  });
  wc.on('render-process-gone', () => {
    room.status = 'error';
    room.warning = '直播页面已退出，正在尝试重新连接。';
    room.offlineSince = null;
    const segment = room.recording?.segment;
    if (segment) segment.fault ??= 'source_closed';
    publish(room);
  });
  await wc.loadURL('about:blank');
  try {
    await Promise.race([watchNetwork(room, wc), new Promise(resolve => setTimeout(resolve, 1600))]);
  } catch {
    room.warning = '实时消息连接未启用，网页数据仍可显示。';
  }
  return wc;
}

async function openRoom(room, input) {
  if (room.recording) throw new Error('请先结束这一路录制。');
  if (room.opening) return info(room);
  const url = input ? platformURL(room.platform, input)?.href : liveHome[room.platform];
  const local = fixtureRoot && input.startsWith(fixtureRoot) ? input : null;
  if (!url && !local) throw new Error('请粘贴' + labels[room.platform] + '直播间的分享链接。');
  room.opening = true;
  room.link = input;
  room.result = null;
  room.exportSource = null;
  room.markArchive = null;
  resetRoom(room);
  try {
    const wc = await makeRoom(room);
    const userAgent = wc.userAgent.replace(/Electron\/\S+\s?/g, '').replace(/live-room-recorder\/\S+\s?/g, '').replace(/直播录制\/\S+\s?/g, '');
    if (input) {
      settings.links[room.platform] = input;
      await saveSettings();
    }
    // Internal room navigation uses the same user agent as the preview.
    wc.setUserAgent(userAgent);
    const referrer = url?.startsWith(liveHome[room.platform]) ? { httpReferrer: liveHome[room.platform] } : {};
    wc.loadURL(local || url, referrer).catch(() => {});
  } finally {
    room.opening = false;
  }
  return info(room);
}

let settingsTail = Promise.resolve();
function saveSettings() {
  const data = JSON.stringify(settings, null, 2);
  const file = settingsFile();
  settingsTail = settingsTail.catch(() => {}).then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file + '.tmp', data);
    await fs.rename(file + '.tmp', file);
  });
  return settingsTail;
}

function manageWakeLock() {
  if ([...rooms.values()].some(room => room.recording)) {
    wakeLock ??= powerSaveBlocker.start('prevent-app-suspension');
  } else if (wakeLock !== undefined) {
    powerSaveBlocker.stop(wakeLock);
    wakeLock = undefined;
  }
}

const pendingName = '分段清单.json';

function clockRange(start, end, origin) {
  return {
    start: readableTime(start), end: end == null ? null : readableTime(end),
    start_ms: Math.max(0, start - origin), end_ms: end == null ? null : Math.max(0, end - origin),
  };
}

async function writeAtomic(folder, name, data) {
  const dest = path.join(folder, name);
  const temporary = dest + '.tmp';
  await fs.writeFile(temporary, data);
  await fs.rename(temporary, dest);
}

async function describe(room, rec, ended, status, stopReason = null) {
  const gaps = rec.gaps.map(gap => ({ ...clockRange(gap.start, gap.end, rec.start), reason: gap.reason }));
  if (rec.gap) gaps.push({ ...clockRange(rec.gap.start, null, rec.start), reason: rec.gap.reason });
  const manifest = { version: 1, session_id: rec.id, status, stop_reason: stopReason,
    segments: rec.segments, gaps, unsealed_files: rec.unsealed };
  await writeAtomic(rec.folder, pendingName, JSON.stringify(manifest, null, 2) + '\n');
  const metadata = {
    ...manifest, platform: labels[room.platform], title: rec.title, url: rec.url,
    video: rec.videoName ?? null, playlist: rec.playlist ?? null,
    start: rec.start ? readableTime(rec.start) : null, end: ended ? readableTime(ended) : null,
    duration_ms: ended && rec.start ? Math.max(0, ended - rec.start) : null,
    requested_duration_ms: rec.limitMs || null,
    has_audio_track: rec.segments.some(segment => segment.has_audio_track) || Boolean(rec.segment?.audio),
    comments: room.count, manifest: pendingName,
    health_log: rec.healthEvents,
    trial_plan: rec.trial ? planName : null, markers: rec.marks.length ? markerName : null,
    quality: status === 'incomplete' ? 'needs_review' : gaps.length ? 'with_gaps' : status === 'saved' ? 'complete' : null,
    timing: 'video_ms 按场次时间轴计算。分段清单标明每个片段和缺口的场次时间。弹幕按工具接收时间记录。',
    metrics: '数值沿用平台原始口径。空白表示未读到。total_page_views 为累计观看人次，total_unique_viewers 为累计观看人数。',
  };
  await writeAtomic(rec.folder, '场次.json', JSON.stringify(metadata, null, 2) + '\n');
}

function control(action, ...args) {
  const argumentsText = args.map(arg => JSON.stringify(arg)).join(',');
  return win.webContents.executeJavaScript('window.' + action + '(' + argumentsText + ')', true);
}

function queueRecording(rec, work) {
  const result = rec.operations.then(work);
  rec.operations = result.catch(() => {});
  return result;
}

async function createRecordingFolder(room, title) {
  const folder = settings.folder;
  const date = new Date().toLocaleDateString('sv-SE');
  const dayFolder = path.join(folder, date);
  await fs.mkdir(dayFolder, { recursive: true });
  const stamp = new Date().toLocaleTimeString('en-GB', { hour12: false }).replaceAll(':', '');
  const safeTitle = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim().slice(0, 35);
  const prefix = [labels[room.platform], stamp, safeTitle].filter(Boolean).join(' ');
  for (let suffix = 1; ; suffix++) {
    const target = path.join(dayFolder, prefix + (suffix === 1 ? '' : ' ' + suffix));
    try {
      await fs.mkdir(target);
      return target;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

async function beginSegment(room, rec, reuseCapture = false) {
  const segment = { index: ++rec.serial, bytes: 0, tail: Promise.resolve() };
  rec.segment = segment;
  if (!reuseCapture) armed = room;
  try {
    await control(reuseCapture ? 'captureNext' : 'captureStart', room.platform, segment.index);
    if (!segment.start) throw new Error('未收到有效录像。');
  } catch (error) {
    await endSegment(room, rec).catch(() => {});
    if (segment.writeFailed || error.code === 'ENOSPC') rec.storageError = true;
    throw error;
  } finally {
    if (!reuseCapture && armed === room) armed = undefined;
  }
}

async function endSegment(room, rec, keepStream = false) {
  const segment = rec.segment;
  let outcome;
  let failure;
  try {
    outcome = await control('captureStop', room.platform, keepStream);
    await segment?.tail;
  } catch (error) {
    failure = error;
  }
  rec.segment = null;
  if (!segment?.handle) {
    if (failure) throw failure;
    return;
  }

  try {
    const usable = !failure && !segment.writeFailed && segment.start && outcome?.ended && segment.bytes;
    if (usable) await segment.handle.sync();
    await segment.handle.close();
    if (usable) {
      await fs.rename(segment.temporary, path.join(rec.folder, segment.name));
      const end = Math.max(segment.start, outcome.ended);
      const validEnd = segment.validUntil == null ? end : Math.max(segment.start, Math.min(end, segment.validUntil));
      rec.segments.push({
        number: segment.index, file: segment.name, ...clockRange(segment.start, end, rec.start),
        valid_end_ms: validEnd - rec.start, bytes: segment.bytes, has_audio_track: segment.audio,
      });
      rec.bytes += segment.bytes;
    } else if (segment.bytes || segment.writeFailed) {
      rec.unsealed.push(segment.name + '.part');
    } else {
      await fs.unlink(segment.temporary).catch(() => {});
    }
  } catch (error) {
    await segment.handle.close().catch(() => {});
    rec.unsealed.push(segment.name + '.part');
    failure ??= error;
  }
  if (failure) throw failure;
}

function closeGap(rec, time) {
  if (!rec.gap) return;
  rec.gaps.push({ ...rec.gap, end: Math.max(rec.gap.start, time) });
  rec.gap = null;
}

async function start(room, duration = 0) {
  if (room.recording || armed) throw new Error('正在启动录制，请稍后。');
  if (!timeOptions.has(duration)) throw new Error('请选择有效的录制时长。');
  const url = roomAddress(room.platform, room.view?.webContents.getURL());
  if (room.status !== 'ready' || !url || room.observedRoom !== url) {
    throw new Error('请先在右侧打开正在播放的直播间。');
  }
  const rec = { phase: 'starting', title: room.title, url, serial: 0, limitMs: duration * minuteLength,
    id: randomUUID(), lines: [], rows: [], logTail: Promise.resolve(), operations: Promise.resolve(),
    bytes: 0, segments: [], gaps: [], unsealed: [], start: null, lastMetrics: 0,
    trial: settings.trial ?? null, marks: [], healthEvents: [], signals: {}, signalStarts: {}, markWrites: Promise.resolve(), clipTail: Promise.resolve() };
  room.recording = rec;
  room.result = null;
  room.exportSource = null;
  room.markArchive = null;
  room.count = 0;
  room.comments = [];
  room.warning = null;
  armed = room;
  publish(room);
  manageWakeLock();
  try {
    await queueRecording(rec, async () => {
      rec.folder = await createRecordingFolder(room, rec.title);
      await fs.mkdir(path.join(rec.folder, '分段'));
      if (rec.trial) await writeAtomic(rec.folder, planName, JSON.stringify(rec.trial, null, 2) + '\n');
      rec.chat = await fs.open(path.join(rec.folder, '弹幕.jsonl'), 'wx');
      rec.metrics = await fs.open(path.join(rec.folder, '数据.csv'), 'wx');
      await rec.metrics.writeFile('\uFEFFtimestamp,video_ms,online,likes,cumulative,cumulative_kind\n');
      await beginSegment(room, rec);
      await describe(room, rec, null, 'recording');
      rec.phase = 'recording';
      if (rec.limitMs) {
        rec.timer = setTimeout(() => {
          if (room.recording === rec) void stop(room, 'time_limit');
        }, Math.max(0, rec.start + rec.limitMs - now()));
      }
    });
  } catch (error) {
    if (rec.segment) await endSegment(room, rec).catch(() => {});
    await Promise.allSettled([rec.chat?.close(), rec.metrics?.close()]);
    if (rec.bytes || rec.unsealed.length) {
      room.result = { folder: rec.folder, bytes: rec.bytes, segments: rec.segments.length, status: 'incomplete' };
      await describe(room, rec, now(), 'incomplete', 'start_error').catch(() => {});
    } else if (rec.folder) {
      await fs.rm(rec.folder, { recursive: true, force: true }).catch(() => {});
    }
    room.recording = undefined;
    manageWakeLock();
    throw error;
  } finally {
    if (armed === room) armed = undefined;
    publish(room);
  }
}

async function finish(room, rec, reason) {
  if (rec.finishing) return;
  rec.finishing = true;
  clearTimeout(rec.timer);
  const ended = now();
  rec.phase = 'saving';
  publish(room);
  let status = 'saved';
  let error;
  try {
    await endSegment(room, rec);
  } catch (failure) {
    error = failure;
  }
  closeGap(rec, ended);
  try {
    await rec.clipTail;
    await rec.markWrites;
    if (rec.start && rec.phaseBeforeSaving !== 'reconnecting') metricRow(room, ended);
    await flushLogs(rec);
    await Promise.all([rec.chat.sync(), rec.metrics.sync()]);
    if (!rec.segments.length) throw new Error('没有保存到可用的录像分段。');
    if (rec.segments.length === 1) {
      const clip = rec.segments[0];
      const name = '录像' + path.extname(clip.file);
      try {
        await fs.link(path.join(rec.folder, clip.file), path.join(rec.folder, name));
        rec.videoName = name;
      } catch {
        rec.videoName = clip.file;
      }
    }
    const playlist = ['#EXTM3U', ...rec.segments.map(segment => segment.file)].join('\n') + '\n';
    await writeAtomic(rec.folder, '录像.m3u8', playlist);
    rec.playlist = '录像.m3u8';
  } catch (failure) {
    error ??= failure;
  }
  if (error || rec.unsealed.length || reason === 'write_error') status = 'incomplete';
  try {
    await describe(room, rec, ended, status, reason);
  } catch (failure) {
    status = 'incomplete';
    error ??= failure;
  } finally {
    await Promise.allSettled([rec.chat?.close(), rec.metrics?.close()]);
    if (rec.marks.length) {
      room.markArchive = archiveView(room, rec);
      settings.latestMarkerFolders = [rec.folder, ...(settings.latestMarkerFolders || []).filter(item => item !== rec.folder)].slice(0, 12);
    }
    if (rec.segments.length) {
      settings.latestReviewFolders = [rec.folder, ...(settings.latestReviewFolders || []).filter(item => item !== rec.folder)].slice(0, 12);
      await saveSettings().catch(() => {});
    }
    room.result = { folder: rec.folder, file: rec.videoName ?? rec.playlist, bytes: rec.bytes,
      segments: rec.segments.length, gaps: rec.gaps.length, status, reason };
    if (status === 'saved' && rec.segments.length > 1 && !rec.gaps.length &&
        rec.segments.every(segment => segment.file.endsWith('.mp4') &&
          segment.has_audio_track === rec.segments[0].has_audio_track)) {
      room.exportSource = { folder: rec.folder, segments: rec.segments.map(segment => segment.file) };
      room.result.canExport = true;
    }
    if (status === 'incomplete') {
      room.warning = '归档需检查，已封存分段仍可打开。' + (error ? errorText(error) : '');
    } else {
      const label = { stream_offline: '已下播，自动归档', time_limit: '录制到时，自动归档' }[reason] || '录制已归档';
      room.warning = null;
      room.result.message = label + ' · ' + rec.segments.length + ' 个分段'
        + (rec.gaps.length ? ' · ' + rec.gaps.length + ' 处缺口' : '');
    }
    room.recording = undefined;
    manageWakeLock();
    publish(room);
  }
}

function stop(room, reason = 'manual') {
  const rec = room.recording;
  if (!rec?.start) return;
  rec.phaseBeforeSaving ??= rec.phase;
  rec.stopPromise ??= queueRecording(rec, () => finish(room, rec, reason));
  return rec.stopPromise;
}

async function enterReconnect(room, rec, reason, since) {
  rec.gap ??= { start: Math.max(rec.start, since), reason };
  if (rec.segment) rec.segment.validUntil = rec.gap.start;
  rec.phase = 'reconnecting';
  rec.nextRetry = now() + 3600;
  rec.retryDelay = 4500;
  room.warning = '直播信号中断，正在等待恢复。已保存的分段会保留。';
  publish(room);
  await endSegment(room, rec);
  await describe(room, rec, null, 'reconnecting');
}

async function monitorRecording(room, rec) {
  const observed = now();
  const lastPicture = room.lastPictureAt ?? rec.start;
  const sameRoom = room.observedRoom === rec.url;
  const fresh = observed - room.observedAt <= 2 * pollInterval + 650;
  const healthy = sameRoom && room.status === 'ready' && observed - lastPicture < 2 * pollInterval + 150;
  const confirmedOffline = sameRoom && fresh && room.status === 'offline' && room.offlineSince &&
    observed - room.offlineSince >= offlineAfter && observed - lastPicture >= stalledAfter;
  const segment = rec.segment;
  if (segment?.writeFailed || rec.storageError) {
    rec.phaseBeforeSaving = rec.phase;
    await finish(room, rec, 'write_error');
    return;
  }
  if (confirmedOffline) {
    if (segment && lastPicture < observed - stalledAfter) segment.validUntil = lastPicture;
    if (rec.gap?.reason === 'source_offline') rec.gap = null;
    rec.phaseBeforeSaving = rec.phase;
    await finish(room, rec, 'stream_offline');
    return;
  }

  if (rec.phase === 'recording') {
    if (segment && checkSignal(rec, 'delayed', observed - segment.lastWrite >= 6500, 0)) publish(room);
    const explicitSignal = fresh && (room.status === 'verify' || sameRoom && room.status === 'offline');
    const otherRoom = fresh && room.observedRoom && !sameRoom;
    if (segment?.fault || otherRoom || observed - lastPicture >= stalledAfter || explicitSignal) {
      const reason = segment?.fault || (otherRoom ? 'room_changed' : room.status === 'offline' ? 'source_offline' :
        room.status === 'verify' ? 'verification' : 'signal_lost');
      const since = segment?.fault ? Math.min(lastPicture, segment.faultAt ?? observed) : lastPicture;
      await enterReconnect(room, rec, reason, since);
      return;
    }
    if (observed - segment.start >= segmentLength && healthy) {
      await rotateSegment(room, rec);
      publish(room);
      return;
    }
    if (observed - rec.lastMetrics >= 4900) {
      rec.lastMetrics = observed;
      metricRow(room, observed);
    }
  } else if (rec.phase === 'reconnecting') {
    if (fresh && room.status === 'verify') {
      const warning = '请在直播页完成登录或验证，画面恢复后会续录。';
      if (room.warning !== warning) {
        room.warning = warning;
        publish(room);
      }
    } else if (healthy && !armed && observed >= (rec.nextCapture || 0)) {
      try {
        await beginSegment(room, rec);
        closeGap(rec, rec.segment.start);
        rec.lastMetrics = rec.segment.start;
        metricRow(room, rec.lastMetrics);
        room.warning = rec.segment.audio ? null : '续录分段没有可用音轨。';
        await describe(room, rec, null, 'recording');
        rec.phase = 'recording';
        publish(room);
      } catch (error) {
        if (rec.storageError) throw error;
        rec.nextCapture = observed + 4000;
      }
    } else if (observed >= rec.nextRetry && !healthy && (!fresh || room.status !== 'offline')) {
      const wc = room.view?.webContents;
      if (wc && !wc.isDestroyed()) {
        rec.nextRetry = observed + rec.retryDelay;
        rec.retryDelay = Math.min(rec.retryDelay * 2, 60000);
        wc.loadURL(rec.url).catch(() => {});
      }
    }
  }
  if (rec.lines.length || rec.rows.length) await flushLogs(rec);
}

async function exportVideo(room) {
  const source = room.exportSource;
  const result = room.result;
  if (!source || !result?.canExport) return;
  if (result.exported) {
    const error = await shell.openPath(path.join(source.folder, '录像.mp4'));
    if (error) throw new Error(error);
    return;
  }
  if (result.exporting) return;
  result.exporting = true;
  publish(room);
  let workFolder;
  try {
    const executable = await ffmpegPath(app.getPath('home'));
    workFolder = await fs.mkdtemp(path.join(source.folder, '.导出-'));
    const entries = source.segments.map(file => {
      if (!/^分段\/\d{4,}\.mp4$/.test(file)) throw new Error('录像分段文件名无效。');
      return "file '../" + file + "'";
    });
    const list = path.join(workFolder, 'segments.txt');
    const merged = path.join(workFolder, 'joined.mp4');
    await fs.writeFile(list, entries.join('\n') + '\n');
    try {
      await runFile(executable, ['-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file',
        '-f', 'concat', '-safe', '0', '-i', list, '-map', '0', '-c', 'copy',
        '-movflags', '+faststart', merged], { timeout: 180000, maxBuffer: 1024 * 1024 });
    } catch {
      throw new Error('分段无法合并成同一 MP4。请分别打开归档中的分段。');
    }
    const video = path.join(source.folder, '录像.mp4');
    try {
      await fs.link(merged, video);
    } catch (error) {
      if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV'].includes(error.code)) throw error;
      await fs.copyFile(merged, video, fs.constants.COPYFILE_EXCL);
    }
    result.exported = true;
    result.file = '录像.mp4';
    const metadata = JSON.parse(await fs.readFile(path.join(source.folder, '场次.json'), 'utf8'));
    metadata.video = result.file;
    await writeAtomic(source.folder, '场次.json', JSON.stringify(metadata, null, 2) + '\n');
  } finally {
    result.exporting = false;
    if (workFolder) await fs.rm(workFolder, { recursive: true, force: true }).catch(() => {});
    if (room.result === result) publish(room);
  }
}

async function rotateSegment(room, rec) {
  await endSegment(room, rec, true);
  await describe(room, rec, null, 'recording');
  if (rec.stopPromise) return;
  try {
    await beginSegment(room, rec, true);
  } catch (error) {
    if (rec.storageError) throw error;
    await enterReconnect(room, rec, 'capture_restart', now());
  }
}

function archiveView(room, rec) {
  return {version: 1, folder: rec.folder, title: rec.title, platform: room.platform,
    started: rec.start, url: rec.url, crop: cropFor(rec.url), trial: rec.trial, marks: rec.marks};
}

function saveMarks(room, rec) {
  const write = rec.markWrites.catch(() => {}).then(() => {
    const {folder, ...data} = archiveView(room, rec);
    return writeAtomic(folder, markerName, JSON.stringify(data, null, 2) + '\n');
  });
  rec.markWrites = write;
  return write;
}

async function storeTrial(trial) {
  settings.trial = trial;
  await saveSettings();
  return trial;
}

async function syncTrialLink(link) {
  let outcome;
  try {
    outcome = {trial: await storeTrial(parseTrialLink(link))};
  } catch (error) {
    outcome = {error: errorText(error)};
  }
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  win.webContents.send('trial:sync', outcome);
}

async function importTrial() {
  const result = await dialog.showOpenDialog(win, {
    defaultPath: app.getPath('downloads'), properties: ['openFile'],
    filters: [{name: '今晚试唱单', extensions: ['json']}],
  });
  if (result.canceled) return null;
  const file = await fs.open(result.filePaths[0], 'r');
  let trial;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 32768) throw new Error('试唱单文件无效或过大。');
    trial = parseTrial(JSON.parse(await file.readFile({encoding: 'utf8'})));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('试唱单不是有效的 JSON。');
    throw error;
  } finally {
    await file.close();
  }
  return storeTrial(trial);
}

function saveRecentClip(room, rec, mark, parts) {
  rec.clipTail = rec.clipTail.then(async () => {
    try {
      mark.clip = await buildClip(app.getPath('home'), rec.folder, parts, mark);
    } catch (error) {
      mark.clip = {status: 'failed', error: errorText(error)};
    }
    await saveMarks(room, rec).catch(error => {
      room.warning = '片段状态未能写入归档。' + errorText(error);
    });
    publish(room);
  });
}

async function markSong(room, selection, category) {
  const windowMs = selection === 60 ? 60000 : selection === true || selection === 30 ? 30000 : 0;
  const withClip = Boolean(windowMs);
  const kind = Object.hasOwn(markKinds, category) ? category : 'moment';
  const rec = room.recording;
  if (rec?.phase !== 'recording' || rec.stopPromise) throw new Error('开始录制后即可标记和保存唱段。');
  const timeMs = Math.max(0, now() - rec.start);
  if (withClip && timeMs < 1000) throw new Error('请先录制至少一秒。');
  return queueRecording(rec, async () => {
    if (room.recording !== rec || rec.finishing) throw new Error('此场次已经结束。');
    if (withClip && rec.marks.filter(mark => mark.clip?.status === 'pending').length >= 3) {
      throw new Error('正在生成前面的片段，稍后可再保存。');
    }
    const mark = {number: rec.marks.length + 1, timeMs, kind, windowMs,
      song: rec.trial?.song || '现场唱段', cue: rec.trial?.cue || '',
      clip: withClip ? {status: 'pending'} : null};
    rec.marks.push(mark);
    await saveMarks(room, rec);
    publish(room);
    if (!withClip) return;
    try {
      // Request a seal so even footage in the open minute is available to the clip encoder.
      if (rec.phase === 'recording' && rec.segment && rec.segment.start - rec.start < timeMs) {
        await rotateSegment(room, rec);
      }
    } catch (error) {
      if (rec.phase === 'recording' && !rec.segment) void stop(room, 'write_error');
      room.warning = '当前分段未能封存。' + errorText(error);
    }
    saveRecentClip(room, rec, mark, rec.segments.slice());
  });
}

async function openRecentArchive() {
  for (const folder of settings.latestMarkerFolders || []) {
    try {
      const data = JSON.parse(await fs.readFile(path.join(folder, markerName), 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.marks) || !data.marks.length) continue;
      const metadata = await fs.readFile(path.join(folder, '场次.json'), 'utf8').then(JSON.parse).catch(() => ({}));
      const url = data.url ?? metadata.url;
      reopenedArchive = {...data, folder, url, crop: cropFor(url)};
      return reopenedArchive;
    } catch {
      continue;
    }
  }
  throw new Error('还没有可打开的标记归档。');
}

async function actOnClip(room, number, fromRecent, action, crop) {
  const source = fromRecent ? reopenedArchive : room.recording ? archiveView(room, room.recording) : room.markArchive;
  const mark = source?.marks.find(item => item.number === number);
  if (!mark || mark.clip?.status !== 'ready') throw new Error('片段尚未生成。');
  const input = await checkedClip(source.folder, mark.clip.file);
  if (action === 'play') {
    const error = await shell.openPath(input);
    if (error) throw new Error(error);
    return false;
  }
  const vertical = action === 'vertical';
  if (vertical && !crops.has(crop)) throw new Error('请选择竖屏构图位置。');
  const result = await dialog.showSaveDialog(win, {
    title: vertical ? '导出 9:16 竖屏唱段' : '导出唱段 MP4', defaultPath: path.join(app.getPath('downloads'),
      (safeFilename(mark.song) || '唱段') + '-' + Math.floor(mark.timeMs / 1000) + '秒' + (vertical ? '-竖屏' : '') + '.mp4'),
    filters: [{name: 'MP4 录像', extensions: ['mp4']}],
  });
  if (result.canceled) return false;
  if (path.resolve(result.filePath) === path.resolve(input)) {
    if (vertical) throw new Error('请选择一个不同的文件名，保留原唱段。');
    return true;
  }
  if (vertical) {
    await exportVertical(app.getPath('home'), input, result.filePath, crop);
    if (source.url) {
      settings.cropByRoom ??= {};
      settings.cropByRoom[source.url] = crop;
      await saveSettings();
    }
  } else {
    await fs.copyFile(input, result.filePath);
  }
  return true;
}

async function openReview(room, current = false) {
  const candidates = current && room.result ? [room.result.folder] :
    [...new Set([...(settings.latestReviewFolders || []), ...(settings.latestMarkerFolders || [])])];
  for (const folder of candidates) {
    let metadata;
    try {
      metadata = JSON.parse(await fs.readFile(path.join(folder, '场次.json'), 'utf8'));
    } catch (error) {
      if (!current && error.code === 'ENOENT') continue;
      throw error;
    }
    const html = await renderReview(folder, cropFor(metadata.url));
    const file = path.join(folder, reviewName);
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temporary, html, {flag: 'wx'});
      await fs.rename(temporary, file);
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
    if (!fixtureRoot) {
      const error = await shell.openPath(file);
      if (error) throw new Error(error);
    }
    return file;
  }
  throw new Error('完成一场录制后，就可以打开回顾。');
}

function checkSignal(rec, key, bad, duration) {
  const time = now() - rec.start;
  if (bad) rec.signalStarts[key] ??= time;
  else delete rec.signalStarts[key];
  const warned = bad && time - rec.signalStarts[key] >= duration;
  if (warned && !rec.signals[key] && rec.healthEvents.length < 1000) {
    rec.healthEvents.push({timeMs: rec.signalStarts[key], kind: key});
  }
  const changed = Boolean(rec.signals[key]) !== warned;
  rec.signals[key] = warned;
  return changed;
}

function registerChannels() {
  const local = handler => (event, ...args) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('Invalid sender');
    }
    return handler(...args);
  };
  const withRoom = handler => local((platform, ...args) => {
    const room = rooms.get(platform);
    if (!room) throw new Error('不支持此平台');
    return handler(room, ...args);
  });

  ipcMain.handle('state', local(() => ({ folder: settings.folder, links: settings.links,
    trial: settings.trial ?? null, rooms: [...rooms.values()].map(info) })));
  ipcMain.handle('trial:import', local(importTrial));
  ipcMain.handle('trial:clear', local(() => storeTrial(null)));
  ipcMain.handle('marks:recent', local(openRecentArchive));
  ipcMain.handle('marks:add', withRoom(markSong));
  ipcMain.handle('scene:review', withRoom(openReview));
  ipcMain.handle('media:signals', withRoom((room, index, peak, dark) => {
    const rec = room.recording;
    if (rec?.phase !== 'recording' || rec.segment?.index !== index) return;
    const hasPeak = Number.isInteger(peak) && peak >= 0 && peak <= 128;
    const changed = [
      checkSignal(rec, 'quiet', hasPeak && peak < 3, 8000),
      checkSignal(rec, 'missing_audio', !rec.segment.audio, 0),
      checkSignal(rec, 'dark', dark === true, 6200),
    ].some(Boolean);
    if (changed || rec.signals.detected !== true) {
      rec.signals.detected = true;
      publish(room);
    }
  }));
  ipcMain.handle('marks:act', withRoom(actOnClip));
  ipcMain.handle('room:open', withRoom((room, input) => openRoom(room, String(input ?? '').trim())));
  ipcMain.handle('room:select', withRoom(room => {
    selected = room.platform;
    layout();
  }));
  ipcMain.handle('room:start', withRoom(start));
  ipcMain.handle('room:stop', withRoom(room => stop(room)));
  ipcMain.handle('room:ended', withRoom((room, index, reason, time) => {
    const segment = room.recording?.segment;
    if (segment?.index !== index) return;
    segment.fault ??= reason;
    segment.faultAt ??= time;
    if (reason === 'write_error') segment.writeFailed = true;
  }));
  ipcMain.handle('room:manual', withRoom((room, count) => {
    if (room.recording?.phase !== 'recording') throw new Error('录制中可补记累计观看。');
    const value = firstCount(String(count).trim());
    if (value === undefined) throw new Error('请输入人数或人次，例如 1200 或 1.2万。');
    metricRow(room, now(), value);
  }));
  ipcMain.handle('media:init', withRoom(async (room, index, format, audio) => {
    const rec = room.recording;
    const segment = rec?.segment;
    if (segment?.index !== index || segment.handle) throw new Error('没有待启动的录像分段。');
    segment.name = '分段/' + String(index).padStart(4, '0') + (format === 'mp4' ? '.mp4' : '.webm');
    segment.temporary = path.join(rec.folder, segment.name + '.part');
    segment.audio = Boolean(audio);
    try {
      segment.handle = await fs.open(segment.temporary, 'wx');
    } catch (error) {
      rec.storageError = true;
      throw error;
    }
    if (!segment.audio) room.warning = '当前分段没有可用音轨。';
  }));
  ipcMain.handle('media:started', withRoom((room, index, time) => {
    const rec = room.recording;
    const segment = rec?.segment;
    if (segment?.index !== index || !segment.handle || !Number.isFinite(time)) throw new Error('录像未就绪。');
    segment.start = time;
    segment.lastWrite = now();
    if (!rec.start) {
      rec.start = time;
      rec.lastMetrics = time;
      metricRow(room, time);
    }
  }));
  ipcMain.handle('media:chunk', withRoom(async (room, index, chunk) => {
    const segment = room.recording?.segment;
    if (segment?.index !== index || !segment.handle ||
        !(chunk instanceof ArrayBuffer) || chunk.byteLength > 128 * 1024 * 1024) throw new Error('录像分段已关闭。');
    segment.tail = segment.tail.then(async () => {
      const buffer = Buffer.from(chunk);
      await segment.handle.writeFile(buffer);
      segment.bytes += buffer.length;
      segment.lastWrite = now();
    });
    try {
      await segment.tail;
    } catch (error) {
      segment.writeFailed = true;
      throw error;
    }
  }));
  ipcMain.handle('folder:choose', local(async () => {
    const result = await dialog.showOpenDialog(win, { title: '选择录制保存位置', defaultPath: settings.folder,
      properties: ['openDirectory', 'createDirectory'] });
    if (!result.canceled) {
      settings.folder = result.filePaths[0];
      await saveSettings();
    }
    return settings.folder;
  }));
  ipcMain.handle('folder:open', local(async () => {
    await fs.mkdir(settings.folder, { recursive: true });
    const error = await shell.openPath(settings.folder);
    if (error) throw new Error(error);
  }));
  ipcMain.handle('folder:export', withRoom(exportVideo));
  ipcMain.handle('folder:result', withRoom(async room => {
    if (!room.result) return;
    const error = await shell.openPath(room.result.folder);
    if (error) throw new Error(error);
  }));
}

async function createWindow() {
  win = new BrowserWindow({ title: '直播录制', width: 1360, height: 850, minWidth: 1040, minHeight: 700,
    backgroundColor: '#f3eadb', show: false, titleBarStyle: 'hiddenInset',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true,
      backgroundThrottling: false, devTools: Boolean(fixtureRoot),
    } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    if (!armed || request.frame !== win.webContents.mainFrame) return callback(null);
    const frame = armed.view?.webContents.mainFrame;
    armed = undefined;
    if (!frame || frame.detached) return callback(null);
    try {
      callback({ video: frame, audio: frame, enableLocalEcho: true });
    } catch {
      callback(null);
    }
  });

  win.on('resize', layout);
  win.on('close', event => {
    if (closing || ![...rooms.values()].some(room => room.recording)) return;
    event.preventDefault();
    if ([...rooms.values()].some(room => room.recording?.phase === 'starting')) return;
    if (win._savingBeforeClose) return;
    win._savingBeforeClose = true;
    void (async () => {
      const { response } = await dialog.showMessageBox(win, { type: 'warning', buttons: ['继续录制', '保存并退出'],
        defaultId: 0, cancelId: 0, message: '还有直播正在录制' });
      if (response === 1) {
        await Promise.allSettled([...rooms.values()].map(room => stop(room)));
        closing = true;
        win.close();
      } else win._savingBeforeClose = false;
    })();
  });
  win.on('closed', () => {
    for (const room of rooms.values()) room.view?.webContents.close();
    app.quit();
  });
  await win.loadFile('index.html');
  if (!fixtureRoot || !process.env.LIVE_RECORDER_HIDE) win.show();
}

app.on('open-url', (event, link) => {
  event.preventDefault();
  if (windowReady) void syncTrialLink(link);
  else pendingTrialLink = link;
});

const locked = app.requestSingleInstanceLock();
if (!locked) app.quit();
else {
  app.on('second-instance', () => {
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });
  app.whenReady().then(async () => {
    settings = { folder: defaultFolder(), links: {} };
    try { Object.assign(settings, JSON.parse(await fs.readFile(settingsFile(), 'utf8'))); } catch {}
    registerChannels();
    await createWindow();
    windowReady = true;
    if (pendingTrialLink) {
      const link = pendingTrialLink;
      pendingTrialLink = undefined;
      void syncTrialLink(link);
    }
    setInterval(() => {
      for (const room of rooms.values()) {
        void inspectPage(room);
        const rec = room.recording;
        if (!rec?.start || rec.phase === 'starting' || rec.phase === 'saving' || rec.stopPromise || rec.monitoring) continue;
        rec.monitoring = true;
        void queueRecording(rec, async () => {
          if (!rec.stopPromise && room.recording === rec) await monitorRecording(room, rec);
        }).catch(error => {
          room.warning = errorText(error);
          if (room.recording === rec) void stop(room, 'write_error');
        }).finally(() => { rec.monitoring = false; });
      }
    }, pollInterval).unref();
  }).catch(error => {
    dialog.showErrorBox('直播录制无法启动', errorText(error));
    app.quit();
  });
}
