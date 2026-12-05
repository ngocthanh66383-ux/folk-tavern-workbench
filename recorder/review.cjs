const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { createInterface } = require('node:readline');
const path = require('node:path');

const healthLabels = {
  quiet: '声音持续偏低', missing_audio: '缺少音轨', dark: '画面疑似黑屏', delayed: '分段写入延迟',
};
const markKinds = { singing: '开唱', chorus: '副歌', audience: '观众合唱', talk: '对白', moment: '现场高光' };
const reviewName = '场次回顾.html';

async function readRows(file, handle) {
  try {
    for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) handle(line);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function onlineValue(text) {
  const parsed = text?.replace(/,/g, '').match(/^(\d+(?:\.\d+)?)\s*([万亿])?$/);
  if (!parsed) return null;
  return Number(parsed[1]) * ({万: 10000, 亿: 100000000}[parsed[2]] ?? 1);
}

function mediaName(name) {
  return typeof name === 'string' && /^(?:分段\/\d{4,}|录像)\.(?:mp4|webm)$/.test(name) ? name : null;
}

async function reviewData(folder, preferredCrop) {
  const read = async (file) => JSON.parse(await fs.readFile(path.join(folder, file), 'utf8'));
  const session = await read('场次.json');
  const archived = session.status === 'saved' || session.status === 'incomplete';
  if (!archived) throw new Error('录制归档后即可打开场次回顾。');
  const duration = Number(session.duration_ms) || 0;
  const segments = (session.segments || []).filter(item => mediaName(item.file) && Number.isFinite(item.start_ms));
  if (!segments.length && mediaName(session.video)) segments.push({ file: session.video, start_ms: 0, end_ms: duration });
  if (!segments.length) throw new Error('这场归档没有可供回看的录像分段。');
  const markerFile = await read('唱段标记.json').catch(error => {
    if (error.code === 'ENOENT') return {marks: []};
    throw error;
  });
  const marks = markerFile.marks.filter(item => Number.isFinite(item.timeMs)).map(item => ({
    position: item.timeMs, text: [markKinds[item.kind] || '现场高光', item.song, item.cue].filter(Boolean).join(' · '),
  }));
  const span = 60_000 * Math.max(1, Math.ceil(duration / (60_000 * 90)));
  const samples = Array.from({length: Math.max(1, Math.ceil(duration / span))},
    (_, index) => ({position: index * span, chats: 0, online: null}));
  const bucket = ms => Number.isFinite(ms) && ms >= 0 && ms <= duration ?
    samples[Math.min(samples.length - 1, Math.floor(ms / span))] : null;
  await Promise.all([
    readRows(path.join(folder, '弹幕.jsonl'), line => {
      try {
        const item = bucket(Number(JSON.parse(line).video_ms));
        if (item) item.chats += 1;
      } catch {
        // A partial final line can remain if the app was interrupted.
      }
    }),
    readRows(path.join(folder, '数据.csv'), line => {
      const parts = line.match(/^(?:"[^"]*"|[^,]*),(?:"(\d+)"|(\d+)),(?:"([^"]*)"|([^,]*))/);
      if (!parts) return;
      const item = bucket(Number(parts[1] ?? parts[2]));
      const count = onlineValue(parts[3] ?? parts[4]);
      if (item && count !== null) item.online = Math.max(item.online ?? 0, count);
    }),
  ]);
  const chatRates = samples.map(item => item.chats).toSorted((a, b) => a - b);
  const median = chatRates[Math.floor(chatRates.length / 2)];
  const candidates = samples.filter(item => item.chats >= Math.max(3, median * 2))
    .toSorted((a, b) => b.chats - a.chats).slice(0, 4);
  return {
    title: session.title, started: session.start, duration, segments, marks, samples, candidates, span,
    faults: (session.health_log || []).filter(event => Object.hasOwn(healthLabels, event.kind))
      .map(event => ({position: event.timeMs, text: healthLabels[event.kind]})),
    gaps: (session.gaps || []).map(gap => ({position: gap.start_ms, text: '断线缺口 ' +
      Math.max(0, Math.round(((gap.end_ms ?? duration) - gap.start_ms) / 1000)) + ' 秒'})),
    preferredCrop: ['left', 'center', 'right'].includes(preferredCrop) ? preferredCrop : 'center',
  };
}

async function renderReview(folder, preferredCrop) {
  const data = await reviewData(folder, preferredCrop);
  const template = await fs.readFile(path.join(__dirname, 'review.html'), 'utf8');
  const embedded = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  return template.replace('__SCENE_DATA__', () => embedded);
}

module.exports = { renderReview, reviewName, healthLabels, markKinds };
