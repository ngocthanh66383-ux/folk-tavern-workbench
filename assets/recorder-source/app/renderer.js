const api = window.recorder;
const capture = new Map();
const $ = id => document.getElementById(id);
const names = { douyin: '抖音', kuaishou: '快手' };
const kindLabels = { singing:'开唱', chorus:'副歌', audience:'观众合唱', talk:'对白', moment:'现场高光' };
const states = { empty: '等待链接', loading: '加载中', waiting: '等待播放', paused: '播放中断',
  ready: '正在播放', offline: '已下播', verify: '待验证', error: '加载失败',
  starting: '启动中', recording: '录制中', reconnecting: '重连中', saving: '归档中' };
const models = {};
const cards = {};
let selected = 'douyin';
let appNotice = '';
let alertNotice = false;
let queuedTrial = null;
let recentArchive = null;
let lastNotes = '';
const clockMs = () => Math.round(performance.timeOrigin + performance.now());

function clock(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

function tell(message, alert = true) {
  appNotice = message;
  alertNotice = alert;
  updatePreview();
}

async function action(work) {
  try {
    await work();
  } catch (error) {
    tell(String(error.message || error).split('Error: ').at(-1));
  }
}

function setFolder(folder) {
  const shown = folder.replace(/^\/Users\/[^/]+\//, '~/');
  $('path').textContent = shown;
  $('path').title = folder;
}

function status(room) {
  return room.phase !== 'idle' ? room.phase : room.status;
}

function updatePreview() {
  const room = models[selected];
  if (!room) return;
  const label = names[selected];
  $('empty').hidden = room.status !== 'empty';
  $('empty-title').textContent = '打开' + label + '直播间';
  $('browse').textContent = '浏览' + label + '直播';
  $('preview-status').textContent = room.status === 'empty' ? '' :
    states[room.status] + (room.title ? ' · ' + room.title : '');
  $('tab-douyin').setAttribute('aria-selected', selected === 'douyin');
  $('tab-kuaishou').setAttribute('aria-selected', selected === 'kuaishou');
  const hints = { waiting: '请在直播页面点击播放，或打开正在直播的房间', offline: '此直播间已下播',
    verify: '请按直播页提示登录或验证。若提示请求过快，稍后再打开。', paused: '播放已中断，请检查页面，必要时结束录制' };
  const notice = $('notice');
  notice.textContent = appNotice || room.warning || room.result?.message || hints[room.status] ||
    (room.audioMuted && room.status === 'ready' ? '直播播放器已静音，点网页里的扬声器即可录入声音' :
      '录像、弹幕和数据按场次一起保存');
  notice.title = notice.textContent;
  notice.classList.toggle('alert', Boolean((appNotice && alertNotice) || room.warning));
  $('data-title').textContent = label + '数据';
  $('chat-count').textContent = '弹幕 ' + room.count + ' 条';
  for (const key of ['online', 'likes', 'cumulative']) {
    $(key).textContent = room.stats[key] ?? (room.status === 'ready' ? '未提供' : '—');
    $(key).title = String(room.stats[key] ?? '');
  }
  $('manual').hidden = room.phase !== 'recording' || room.stats.cumulative !== null;
  updateSceneNotes(room);
  const health = $('record-health');
  health.hidden = !['recording', 'reconnecting'].includes(room.phase);
  const signals = room.health || {};
  const problems = [['quiet','音量持续偏低'],['missing_audio','缺少音轨'],['dark','画面疑似黑屏'],['delayed','文件写入延迟']]
    .filter(([key]) => signals[key]).map(([, label]) => label);
  health.textContent = room.phase === 'reconnecting' ? '直播信号中断，已封存片段可保留' :
    (problems.join(' · ') || (signals.detected ? '画面播放中 · 文件持续写入' : '正在检测录制信号'));
  health.classList.toggle('warn', problems.length > 0 || room.phase === 'reconnecting');
  const comments = $('comments');
  comments.replaceChildren();
  for (const message of room.comments) {
    const li = document.createElement('li');
    const time = document.createElement('time');
    time.textContent = clock(message.video_ms);
    const nick = document.createElement('span');
    nick.className = 'nick';
    nick.textContent = message.nickname ? message.nickname + '  ' : '';
    li.append(time, nick, document.createTextNode(message.text));
    comments.append(li);
  }
  if (!room.comments.length) {
    const empty = document.createElement('li');
    empty.className = 'no-comment';
    empty.textContent = room.phase === 'recording' ? '等待直播间弹幕' : '录制后在这里显示收到的弹幕';
    comments.append(empty);
  }
}

function updateSceneNotes(room) {
  const active = room.phase === 'recording';
  const marks = recentArchive?.marks ?? room.marks;
  const planned = recentArchive ? recentArchive.trial : room.phase === 'idle' ? queuedTrial : room.trial;
  $('current-trial').hidden = !planned;
  $('clear-trial').hidden = Boolean(recentArchive || room.phase !== 'idle');
  $('trial-song').textContent = planned?.song || '';
  $('trial-cue').textContent = planned?.cue || '';
  $('mark-actions').hidden = !active || Boolean(recentArchive);
  $('recent-heading').hidden = !recentArchive;
  $('recent-title').textContent = recentArchive?.title || '';
  $('scene-marks').hidden = !marks.length;
  const content = JSON.stringify([room.platform, Boolean(recentArchive), room.phase, marks]);
  if (content === lastNotes) return;
  lastNotes = content;
  const list = $('scene-marks');
  list.replaceChildren();
  for (const mark of [...marks].reverse()) {
    const item = document.createElement('li');
    const caption = document.createElement('p');
    caption.textContent = clock(mark.timeMs) + '  ' + (kindLabels[mark.kind] || '高光') + ' · ' + mark.song + (mark.cue ? ' · ' + mark.cue : '');
    item.append(caption);
    if (mark.clip?.status === 'ready') {
      const actions = document.createElement('div');
      actions.className = 'mark-actions';
      for (const [operation, label] of [['play', '播放片段'], ['export', '导出 MP4']]) {
        const button = document.createElement('button');
        button.textContent = label;
        button.addEventListener('click', () => action(async () => {
          if (await api.clipAction(room.platform, mark.number, Boolean(recentArchive), operation)) {
            tell('唱段 MP4 已导出', false);
          }
        }));
        actions.append(button);
      }
      const position = document.createElement('select');
      position.className = 'duration';
      position.setAttribute('aria-label', '9:16 裁切位置');
      for (const [value, label] of [['left','靠左'],['center','居中'],['right','靠右']]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        position.append(option);
      }
      position.value = recentArchive?.crop || room.crop || 'center';
      const vertical = document.createElement('button');
      vertical.textContent = '导出 9:16';
      vertical.addEventListener('click', () => action(async () => {
        vertical.disabled = true;
        try {
          if (await api.clipAction(room.platform, mark.number, Boolean(recentArchive), 'vertical', position.value)) {
            if (recentArchive) recentArchive.crop = position.value;
            else room.crop = position.value;
            tell('9:16 唱段已导出', false);
          }
        } finally {
          vertical.disabled = false;
        }
      }));
      actions.append(position, vertical);
      const length = document.createElement('span');
      length.textContent = (mark.clip.coveredMs / 1000).toFixed(1) + ' 秒';
      actions.append(length);
      item.append(actions);
    } else if (mark.clip) {
      const state = document.createElement('span');
      state.textContent = mark.clip.status === 'pending' ? '正在生成片段…' : mark.clip.error;
      item.append(state);
    }
    list.append(item);
  }
}

function updateRoom(room) {
  models[room.platform] = room;
  const card = cards[room.platform];
  if (room.platform === selected && room.phase === 'starting') recentArchive = null;
  const live = room.phase === 'recording' || room.phase === 'reconnecting';
  const state = status(room);
  card.root.classList.toggle('recording', live);
  card.badge.textContent = states[state];
  card.badge.dataset.state = state;
  card.label.textContent = room.title || '链接或分享口令中的网址';
  card.label.title = room.title;
  card.form.querySelector('button').disabled = room.phase !== 'idle';
  card.input.disabled = room.phase !== 'idle';
  card.record.disabled = !(live || room.phase === 'idle' && room.status === 'ready');
  card.record.querySelector('b').textContent = live ? '结束录制' :
    room.phase === 'starting' ? '正在启动' : room.phase === 'saving' ? '正在保存' : '开始录制';
  card.duration.disabled = room.phase !== 'idle';
  card.archive.hidden = !room.result;
  card.review.hidden = !room.result?.segments;
  card.export.hidden = !room.result?.canExport;
  card.export.disabled = Boolean(room.result?.exporting);
  if (room.result) {
    card.result.textContent = '查看归档';
    card.export.textContent = room.result.exporting ? '正在导出…' : room.result.exported ? '播放整段 MP4' : '导出整段 MP4';
  }
  card.time.title = [room.plannedDuration ? '计划 ' + clock(room.plannedDuration) : '',
    room.segments ? '已封存 ' + room.segments + ' 个分段' : ''].filter(Boolean).join(' · ');
  if (!room.started) card.time.textContent = '00:00:00';
  const count = Object.values(models).filter(item => item.phase === 'recording').length;
  const reconnecting = Object.values(models).filter(item => item.phase === 'reconnecting').length;
  $('running').textContent = count + ' 路录制中' + (reconnecting ? ' · ' + reconnecting + ' 路重连中' : '');
  $('running').classList.toggle('active', count + reconnecting > 0);
  if (room.platform === selected) updatePreview();
}

async function select(platform) {
  if (platform !== selected) {
    appNotice = '';
    $('manual-count').value = '';
  }
  selected = platform;
  await api.select(platform);
  updatePreview();
}

for (const [platform, label] of Object.entries(names)) {
  const root = $('card').content.firstElementChild.cloneNode(true);
  const card = { root, input: root.querySelector('input'), badge: root.querySelector('.badge'),
    label: root.querySelector('.room-label'), record: root.querySelector('.record'),
    form: root.querySelector('form'), result: root.querySelector('.result'), time: root.querySelector('time'),
    duration: root.querySelector('.duration'), review: root.querySelector('.review'), archive: root.querySelector('.archive-actions'), export: root.querySelector('.export') };
  root.classList.add(platform);
  root.querySelector('h3').textContent = label;
  root.querySelector('.platform-icon').textContent = label[0];
  card.input.placeholder = '粘贴' + label + '直播间链接';
  card.input.setAttribute('aria-label', label + '直播间链接');
  card.record.setAttribute('aria-label', label + '录制');
  card.duration.setAttribute('aria-label', label + '录制时长');
  const setOpenLabel = () => {
    card.form.querySelector('button').textContent = card.input.value.trim() ? '打开' : '浏览直播';
  };
  card.input.addEventListener('input', setOpenLabel);
  setOpenLabel();
  card.form.addEventListener('submit', event => {
    event.preventDefault();
    action(async () => {
      await select(platform);
      tell('', false);
      updateRoom(await api.open(platform, card.input.value));
    });
  });
  card.record.addEventListener('click', () => action(async () => {
    tell('', false);
    if (['recording', 'reconnecting'].includes(models[platform].phase)) {
      await api.stop(platform);
    } else {
      await api.start(platform, Number(card.duration.value));
    }
  }));
  card.result.addEventListener('click', () => action(() => api.openResult(platform)));
  card.review.addEventListener('click', () => action(() => api.review(platform, true)));
  card.export.addEventListener('click', () => action(async () => {
    const alreadyExported = models[platform].result?.exported;
    await api.exportVideo(platform);
    if (!alreadyExported && models[platform].result?.exported) tell('整段 MP4 已保存到归档', false);
  }));
  $('tab-' + platform).addEventListener('click', () => action(() => select(platform)));
  cards[platform] = card;
  $('cards').append(root);
}

function showIncomingTrial(trial, label) {
  queuedTrial = trial;
  recentArchive = null;
  const room = models[selected];
  const suffix = room && room.phase !== 'idle' ? '，用于下次录制' : '';
  tell(label + ' · ' + trial.song + suffix, false);
}

$('import-trial').addEventListener('click', () => action(async () => {
  const imported = await api.importTrial();
  if (imported) showIncomingTrial(imported, '已导入试唱单');
}));
$('clear-trial').addEventListener('click', () => action(async () => {
  await api.clearTrial();
  queuedTrial = null;
  tell('', false);
}));
$('recent-marks').addEventListener('click', () => action(async () => {
  recentArchive = await api.recentArchive();
  tell('', false);
}));
$('back-marks').addEventListener('click', () => {
  recentArchive = null;
  updatePreview();
});
$('review-recent').addEventListener('click', () => action(() => api.review(selected, false)));
const addMoment = duration => action(() => api.addMark(selected, duration, $('mark-kind').value));
$('mark-song').addEventListener('click', () => addMoment(0));
$('save-recent-clip').addEventListener('click', () => addMoment(30));
$('save-recent-minute').addEventListener('click', () => addMoment(60));

$('choose').addEventListener('click', () => action(async () => setFolder(await api.chooseFolder())));
$('folder').addEventListener('click', () => action(() => api.openFolder()));
$('browse').addEventListener('click', () => action(async () => updateRoom(await api.open(selected, ''))));
$('manual').addEventListener('submit', event => {
  event.preventDefault();
  action(async () => {
    await api.manual(selected, $('manual-count').value);
    $('manual-count').value = '';
    tell('已补记累计观看', false);
  });
});

api.onRoom(updateRoom);
api.onTrialSync(result => {
  if (result.trial) showIncomingTrial(result.trial, '已从热点工作台同步');
  else tell(result.error);
});
action(async () => {
  const initial = await api.state();
  queuedTrial = initial.trial;
  setFolder(initial.folder);
  for (const room of initial.rooms) {
    updateRoom(room);
    const input = cards[room.platform].input;
    input.value = initial.links[room.platform] || '';
    input.dispatchEvent(new Event('input'));
  }
});

setInterval(() => {
  for (const room of Object.values(models)) {
    if (room.started) cards[room.platform].time.textContent = clock(clockMs() - room.started);
  }
}, 200);

async function fixedVideo(platform, input) {
  // Tab capture can change dimensions when the window or another preview changes.
  // Keep a constant video size so every fragment uses a compatible MP4 header.
  const player = document.createElement('video');
  player.muted = true;
  player.playsInline = true;
  player.srcObject = new MediaStream(input.getVideoTracks());
  let timer, sampling, audioContext;
  let stream;
  const release = () => {
    clearInterval(timer);
    clearInterval(sampling);
    if (audioContext) void audioContext.close().catch(() => {});
    player.srcObject = null;
    stream?.getVideoTracks().forEach(track => track.stop());
    input.getTracks().forEach(track => track.stop());
  };
  try {
    let deadline;
    try {
      await Promise.race([
        player.play(), new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error('未收到直播画面，请确认直播仍在播放。')), 7000);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
    const sourceWidth = player.videoWidth;
    const sourceHeight = player.videoHeight;
    if (!sourceWidth || !sourceHeight) throw new Error('未收到有效的直播画面。');
    const scale = Math.min(1, 1440 / sourceWidth, 1080 / sourceHeight);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(sourceWidth * scale / 2) * 2;
    canvas.height = Math.round(sourceHeight * scale / 2) * 2;
    const context = canvas.getContext('2d', { alpha: false });
    function draw() {
      if (player.readyState < 2 || !player.videoWidth || !player.videoHeight) return;
      const fit = Math.min(canvas.width / player.videoWidth, canvas.height / player.videoHeight);
      const width = player.videoWidth * fit;
      const height = player.videoHeight * fit;
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(player, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
    }
    draw();
    timer = setInterval(draw, 1000 / 30);
    stream = canvas.captureStream(30);
    for (const track of input.getAudioTracks()) stream.addTrack(track);
    const preview = document.createElement('canvas');
    preview.width = preview.height = 16;
    const probe = preview.getContext('2d', {willReadFrequently: true});
    let analyser, values;
    if (stream.getAudioTracks().length) {
      try {
        audioContext = new AudioContext();
        analyser = audioContext.createAnalyser();
        analyser.fftSize = 2048;
        audioContext.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(analyser);
        values = new Uint8Array(analyser.fftSize);
        void audioContext.resume().catch(() => {});
      } catch {
        analyser = null;
      }
    }
    sampling = setInterval(() => {
      const index = capture.get(platform)?.section?.index;
      if (!index) return;
      let peak = null;
      if (analyser && audioContext.state === 'running') {
        analyser.getByteTimeDomainData(values);
        peak = values.reduce((max, sample) => Math.max(max, Math.abs(sample - 128)), 0);
      }
      let dark = false;
      try {
        probe.drawImage(canvas, canvas.width * .32, canvas.height * .23, canvas.width * .36, canvas.height * .54, 0, 0, 16, 16);
        const data = probe.getImageData(0, 0, 16, 16).data;
        let lit = 0;
        for (let i = 0; i < data.length; i += 4) if (Math.max(data[i], data[i + 1], data[i + 2]) > 23) lit++;
        dark = lit < 10;
      } catch {
        // Keep the recording usable when the frame cannot be sampled.
      }
      void api.signals(platform, index, peak, dark).catch(() => {});
    }, 1200);
    return { stream, release };
  } catch (error) {
    release();
    throw error;
  }
}

function reportCaptureFault(platform, section, reason) {
  if (section.fault) return;
  section.fault = reason;
  section.ended ??= clockMs();
  if (section.recorder.state !== 'inactive') section.recorder.stop();
  void api.ended(platform, section.index, reason, section.ended).catch(() => {});
}

window.captureNext = async (platform, index) => {
  const current = capture.get(platform);
  if (!current || current.section || current.input.getVideoTracks()[0]?.readyState !== 'live') {
    throw new Error('直播画面已中断，正在重新连接。');
  }
  const { stream } = current;
  const audio = stream.getAudioTracks().some(track => track.readyState === 'live');
  const formats = [audio ? 'video/mp4;codecs=avc1.420028,mp4a.40.2' : 'video/mp4;codecs=avc1.420028',
    audio ? 'video/webm;codecs=vp8,opus' : 'video/webm;codecs=vp8', 'video/webm'];
  const mimeType = formats.find(format => MediaRecorder.isTypeSupported(format));
  if (!mimeType) throw new Error('当前环境无法编码直播录像。');
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 4500000, audioBitsPerSecond: 128000 });
  const section = { index, recorder, pending: Promise.resolve(), ended: null, fault: null, started: false };
  current.section = section;
  section.done = new Promise(resolve => {
    recorder.addEventListener('stop', async () => {
      section.ended ??= clockMs();
      await section.pending;
      resolve();
    }, { once: true });
  });
  recorder.addEventListener('dataavailable', event => {
    if (!event.data.size) return;
    section.pending = section.pending.then(async () => {
      if (section.fault !== 'write_error') await api.write(platform, index, await event.data.arrayBuffer());
    }).catch(() => reportCaptureFault(platform, section, 'write_error'));
  });
  recorder.addEventListener('error', () => reportCaptureFault(platform, section, 'encoder_error'));
  await api.initMedia(platform, index, mimeType.startsWith('video/mp4') ? 'mp4' : 'webm', audio);
  let deadline;
  try {
    const started = new Promise((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error('没有收到直播画面，请重新打开房间。')), 7000);
      recorder.addEventListener('start', () => resolve(clockMs()), { once: true });
      recorder.addEventListener('error', event => reject(event.error), { once: true });
    });
    recorder.start(1600);
    section.started = true;
    await api.mediaStarted(platform, index, await started);
  } finally {
    clearTimeout(deadline);
  }
};

window.captureStart = async (platform, index) => {
  const input = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 30 } }, audio: true });
  const current = { ...await fixedVideo(platform, input), input, section: null };
  capture.set(platform, current);
  input.getVideoTracks()[0].addEventListener('ended', () => {
    if (current.section) reportCaptureFault(platform, current.section, 'source_ended');
  }, { once: true });
  await window.captureNext(platform, index);
};

window.captureStop = async (platform, keepStream = false) => {
  const current = capture.get(platform);
  if (!current) return null;
  const section = current.section;
  try {
    if (!section?.started) return null;
    section.ended ??= clockMs();
    if (section.recorder.state !== 'inactive') section.recorder.stop();
    await section.done;
    return { ended: section.ended };
  } finally {
    current.section = null;
    if (!keepStream) {
      current.release();
      capture.delete(platform);
    }
  }
};
