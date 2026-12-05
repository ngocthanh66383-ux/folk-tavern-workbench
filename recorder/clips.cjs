const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const runFile = promisify(execFile);
const planName = '试唱单.json';
const markerName = '唱段标记.json';
const clipFolder = '唱段片段';

function textField(value, max, required = false) {
  if (typeof value !== 'string') return required ? null : '';
  const field = value.trim().replace(/[\x00-\x1f\x7f]/g, ' ');
  return field && field.length <= max ? field : required ? null : '';
}

function parseTrial(data) {
  if (data?.type !== 'music-hotspot-trial' || data.version !== 1) {
    throw new Error('请选择从热点工作台下载的试唱单 JSON。');
  }
  const song = textField(data.song, 120, true);
  const cue = textField(data.cue, 160, true);
  let source;
  try {
    source = new URL(data.sourceUrl);
  } catch {
    throw new Error('试唱单里的参考原帖链接无效。');
  }
  if (!song || !cue || !['https:', 'http:'].includes(source.protocol) || source.username || source.password ||
      !/^\d{4}-\d{2}-\d{2}$/.test(data.reportDate) || !Number.isFinite(Date.parse(data.pickedAt))) {
    throw new Error('试唱单缺少有效的歌名、段落或日期。');
  }
  return {
    type: data.type, version: 1, song, cue, sourceUrl: source.href,
    referenceTitle: textField(data.referenceTitle, 300), versionLabel: textField(data.versionLabel, 300),
    author: textField(data.author, 120), pickedAt: data.pickedAt, reportDate: data.reportDate,
    checkedAt: textField(data.checkedAt, 40),
  };
}

function parseTrialLink(value) {
  if (typeof value !== 'string' || value.length > 16000) throw new Error('试唱单链接过长。');
  let data;
  try {
    const url = new URL(value);
    if (url.protocol !== 'liveroomrecorder:' || url.hostname !== 'trial' || url.pathname !== '/sync' ||
        url.username || url.password || url.port || url.hash ||
        url.searchParams.size !== 1 || !url.searchParams.has('plan')) {
      throw new Error('Invalid trial link');
    }
    data = JSON.parse(url.searchParams.get('plan'));
  } catch {
    throw new Error('试唱同步链接无效，请从热点工作台重新同步。');
  }
  return parseTrial(data);
}

function safeFilename(value) {
  return value.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48);
}

async function ffmpegPath(home) {
  const candidates = [path.join(home, '.local', 'bin', 'ffmpeg'), '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'];
  for (const file of candidates) {
    try {
      await fs.access(file, fs.constants.X_OK);
      return file;
    } catch {
      continue;
    }
  }
  throw new Error('当前找不到 FFmpeg，已录分段和标记仍可打开。');
}

function seconds(ms) {
  return (ms / 1000).toFixed(3);
}

async function buildClip(home, folder, segments, mark) {
  const start = Math.max(0, mark.timeMs - (mark.windowMs || 30000));
  const slices = [];
  for (const part of segments) {
    const left = Math.max(start, part.start_ms);
    const right = Math.min(mark.timeMs, part.valid_end_ms ?? part.end_ms);
    if (right - left < 80) continue;
    if (!/^分段\/\d{4,}\.(mp4|webm)$/.test(part.file)) throw new Error('分段文件名无效。');
    slices.push({file: part.file, offset: left - part.start_ms, duration: right - left, audio: part.has_audio_track});
  }
  if (!slices.length) throw new Error('还没有可保存的有效画面，请稍后再试。');

  const executable = await ffmpegPath(home);
  const destination = path.join(folder, clipFolder);
  await fs.mkdir(destination, {recursive: true});
  const temp = await fs.mkdtemp(path.join(destination, '.生成-'));
  const sceneSecond = String(Math.floor(mark.timeMs / 1000)).padStart(4, '0');
  const name = sceneSecond + '秒-' + String(mark.number).padStart(2, '0') + '-' + safeFilename(mark.song) + '.mp4';
  const output = path.join(temp, 'clip.mp4');
  const args = ['-nostdin', '-v', 'error', '-xerror', '-filter_complex_threads', '2'];
  const filters = [];
  slices.forEach((slice, index) => {
    const length = seconds(slice.duration);
    args.push('-ss', seconds(slice.offset), '-t', length, '-i', path.join(folder, slice.file));
    filters.push(
      '[' + index + ':v]scale=1440:1080:force_original_aspect_ratio=decrease:force_divisible_by=2,' +
      'pad=1440:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p,setpts=PTS-STARTPTS[v' + index + ']',
      (slice.audio ? '[' + index + ':a]aresample=48000,aformat=channel_layouts=stereo'
        : 'anullsrc=r=48000:cl=stereo') +
      ',apad,atrim=duration=' + length + ',asetpts=PTS-STARTPTS[a' + index + ']',
    );
  });
  const streams = slices.map((_, index) => '[v' + index + '][a' + index + ']').join('');
  filters.push(streams + 'concat=n=' + slices.length + ':v=1:a=1[v][a]');
  try {
    await runFile(executable, [...args, '-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-threads', '2',
      '-c:a', 'aac', '-movflags', '+faststart', output], {timeout: 90000, maxBuffer: 1024 * 1024});
    await fs.rename(output, path.join(destination, name));
  } catch {
    throw new Error('片段生成失败，标记和原始分段已保留。');
  } finally {
    await fs.rm(temp, {recursive: true, force: true}).catch(() => {});
  }
  return {status: 'ready', file: name, fromMs: start, toMs: mark.timeMs,
    coveredMs: slices.reduce((sum, slice) => sum + slice.duration, 0)};
}

async function exportVertical(home, input, destination, crop) {
  const executable = await ffmpegPath(home);
  const work = await fs.mkdtemp(path.join(path.dirname(destination), '.竖屏-'));
  const offset = {left: '0', center: '(iw-ow)/2', right: 'iw-ow'}[crop];
  const filter = 'crop=trunc(ih*9/32)*2:ih:' + offset + ':0,scale=720:1280,setsar=1';
  try {
    const output = path.join(work, 'vertical.mp4');
    await runFile(executable, ['-nostdin', '-v', 'error', '-xerror', '-i', input, '-vf', filter,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-threads', '2', '-c:a', 'aac',
      '-movflags', '+faststart', output], {timeout: 90000, maxBuffer: 1024 * 1024});
    await fs.rename(output, destination);
  } finally {
    await fs.rm(work, {recursive: true, force: true}).catch(() => {});
  }
}

async function checkedClip(folder, file) {
  if (typeof file !== 'string' || file !== path.basename(file) || !/^\d+秒-\d+-.+\.mp4$/.test(file)) {
    throw new Error('没有可导出的片段。');
  }
  const base = await fs.realpath(folder);
  const address = await fs.realpath(path.join(base, clipFolder, file));
  if (path.dirname(address) !== path.join(base, clipFolder)) throw new Error('片段路径无效。');
  return address;
}

module.exports = { planName, markerName, parseTrial, parseTrialLink, ffmpegPath, buildClip, exportVertical, checkedClip, safeFilename };
