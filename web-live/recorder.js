"use strict";

const find = id => document.getElementById(id);
const choose = find("platform");
const roomInput = find("room-url");
const titleInput = find("title");
const limitInput = find("limit");
const preview = find("preview");
const start = find("start");
const resume = find("resume");
const stop = find("stop");
const mark = find("mark");
const status = find("status");
const clock = find("clock");
const partCount = find("part-count");
const marks = find("marks");
const sessions = find("sessions");
const platforms = {
  douyin: {name: "抖音", domain: "douyin.com", home: "https://live.douyin.com/"},
  kuaishou: {name: "快手", domain: "kuaishou.com", home: "https://live.kuaishou.com/"},
};
const minute = 60_000;
let active = null;
let previous = null;
let busy = false;
let playbackUrl = null;
let dbPromise;
let folder;
const saveToFolder = __FOLDER_SAVE__;
const folderPrefix = "小屋直播-";

async function saveFile(directory, name, data) {
  const handle = await directory.getFileHandle(name, {create: true});
  const writer = await handle.createWritable();
  try {
    await writer.write(data);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}

async function readFile(directory, name) {
  return (await directory.getFileHandle(name)).getFile();
}

function partFilename(part) {
  return `分段-${String(part.number).padStart(3, "0")}.${extension(part.type)}`;
}

function database() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open("dabing-live-workbench", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("sessions", {keyPath: "id"});
        request.result.createObjectStore("parts", {keyPath: ["id", "number"]});
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return dbPromise;
}

async function write(session, part = null) {
  if (saveToFolder) {
    const directory = await folder.getDirectoryHandle(folderPrefix + session.id, {create: true});
    if (part) await saveFile(directory, partFilename(part), part.blob);
    await saveFile(directory, "场次.json", JSON.stringify(session, null, 2));
    return;
  }
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(part ? ["sessions", "parts"] : ["sessions"], "readwrite");
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("保存失败"));
    tx.objectStore("sessions").put(session);
    if (part) tx.objectStore("parts").put(part);
  });
}

async function read(store, key) {
  if (saveToFolder) {
    if (!folder) return [];
    if (store === "parts") {
      const [id, number] = key;
      const directory = await folder.getDirectoryHandle(folderPrefix + id);
      const session = JSON.parse(await (await readFile(directory, "场次.json")).text());
      const part = session.parts.find(item => item.number === number);
      return part ? {blob: await readFile(directory, partFilename(part))} : null;
    }
    const records = [];
    for await (const [name, entry] of folder.entries()) {
      if (entry.kind !== "directory" || !name.startsWith(folderPrefix)) continue;
      try {
        const session = JSON.parse(await (await readFile(entry, "场次.json")).text());
        if (name === folderPrefix + session.id && Array.isArray(session.parts) && Array.isArray(session.marks)) records.push(session);
      } catch {}
    }
    return records;
  }
  const db = await database();
  return new Promise((resolve, reject) => {
    const request = key === undefined ? db.transaction(store).objectStore(store).getAll()
      : db.transaction(store).objectStore(store).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function notice(text, error = false) {
  status.textContent = text;
  status.dataset.error = String(error);
}

function time(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
}

function element(tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

function changeControls() {
  find("folder").disabled = busy || Boolean(active);
  start.disabled = busy || Boolean(active);
  resume.hidden = !previous || Boolean(active);
  resume.disabled = busy;
  stop.disabled = !active || Boolean(active?.reason);
  mark.disabled = stop.disabled;
  for (const field of [choose, roomInput, titleInput, limitInput]) field.disabled = busy || Boolean(active);
}

function draw(session) {
  const elapsed = active && !active.reason ? active.partOffset + (active.closedAt ?? Date.now()) - active.openedAt : session.recordedMs;
  clock.textContent = time(elapsed);
  partCount.textContent = `已保存 ${session.parts.length} 段`;
  marks.replaceChildren(...session.marks.map(item => {
    const row = element("li", "");
    row.append(element("time", time(item.offset)), document.createTextNode(item.text));
    return row;
  }));
}

function roomURL() {
  const platform = platforms[choose.value];
  const raw = roomInput.value.trim();
  if (!raw) return platform.home;
  const match = raw.match(/https?:\/\/[^\s<>，。！？、]+/i);
  try {
    const url = new URL(match?.[0]);
    const validHost = url.hostname === platform.domain || url.hostname.endsWith("." + platform.domain)
      || (choose.value === "kuaishou" && /(^|\.)gifshow\.com$/.test(url.hostname));
    if (url.protocol === "https:" && validHost && !url.username && !url.password && !url.port) return url.href;
  } catch {}
  throw new Error(`请粘贴${platform.name}的 HTTPS 直播链接，或清空后打开直播首页。`);
}

find("room").addEventListener("submit", event => {
  event.preventDefault();
  try {
    window.open(roomURL(), "_blank", "noopener");
    notice("直播已在新标签页打开。播放后回到这里开始录制。");
  } catch (error) {
    notice(error.message, true);
  }
});

function clearPlayback() {
  preview.pause();
  preview.srcObject = null;
  preview.removeAttribute("src");
  if (playbackUrl) {
    URL.revokeObjectURL(playbackUrl);
    playbackUrl = null;
  }
  preview.controls = false;
  preview.muted = true;
}

function stopTracks(stream) {
  stream?.getTracks().forEach(track => track.stop());
}

function requestFinish(reason) {
  const run = active;
  if (!run || run.reason) return;
  run.reason = reason;
  clearTimeout(run.cutTimer);
  changeControls();
  if (run.recorder?.state === "recording") {
    run.closedAt = Date.now();
    run.recorder.stop();
  }
}

function recordingType() {
  return ["video/webm;codecs=vp8,opus", "video/webm", "video/mp4"]
    .find(type => MediaRecorder.isTypeSupported(type));
}

function startPart(run) {
  const {session, stream} = run;
  const type = recordingType();
  const recorder = new MediaRecorder(stream, { ...(type && {mimeType: type}), videoBitsPerSecond: 2_000_000 });
  const offset = session.recordedMs;
  const openedAt = Date.now();
  const chunks = [];
  run.recorder = recorder;
  run.openedAt = openedAt;
  run.partOffset = offset;
  recorder.ondataavailable = event => {
    if (event.data.size) chunks.push(event.data);
  };
  recorder.onerror = () => {
    run.reason = "录制中断";
    notice("录制出错，已保存的分段会保留。", true);
  };
  recorder.onstop = async () => {
    clearTimeout(run.cutTimer);
    const duration = Math.max(0, (run.closedAt ?? Date.now()) - openedAt);
    const blob = new Blob(chunks, {type: recorder.mimeType || chunks[0]?.type || "video/webm"});
    if (blob.size) {
      const part = {number: session.parts.length + 1, offset, duration, type: blob.type};
      session.recordedMs += duration;
      session.parts.push(part);
      try {
        await write(session, {...part, id: session.id, blob});
      } catch {
        session.parts.pop();
        session.recordedMs = offset;
        run.reason = "存储失败";
        downloadBlob(blob, `${session.title}-未保存分段.${extension(blob.type)}`);
      }
    }
    run.closedAt = null;
    if (!run.reason && stream.getVideoTracks().some(track => track.readyState === "live")) {
      try {
        startPart(run);
        draw(session);
        return;
      } catch {
        run.reason = "录制中断";
      }
    }
    await endRun(run);
  };
  recorder.start(1000);
  const remaining = session.limitMs ? session.limitMs - offset : Infinity;
  run.cutTimer = setTimeout(() => {
    if (remaining <= minute) {
      requestFinish("时长已到");
    } else if (recorder.state === "recording") {
      run.closedAt = Date.now();
      recorder.stop();
    }
  }, Math.max(0, Math.min(remaining, minute)));
}

async function endRun(run) {
  const {session} = run;
  clearInterval(run.uiTimer);
  clearPlayback();
  stopTracks(run.stream);
  session.endedAt = Date.now();
  session.reason = run.reason || "共享已结束";
  active = null;
  previous = session.reason === "共享已结束" || session.reason === "录制中断" ? session : null;
  try {
    await write(session);
    notice(`${session.reason}，已保存 ${session.parts.length} 段。`, session.reason === "存储失败");
  } catch {
    notice("浏览器存储不可用，无法更新归档。", true);
  }
  changeControls();
  draw(session);
  await listSessions();
}

function displayAllowed() {
  const permissions = document.permissionsPolicy || document.featurePolicy;
  return !permissions?.allowsFeature || permissions.allowsFeature("display-capture");
}

async function begin(session) {
  if (busy || active) return;
  if (!displayAllowed() || (saveToFolder && window.top !== window)) {
    find("full-page").hidden = false;
    notice("当前预览禁止共享标签页，请在独立标签页打开录制台。", true);
    return;
  }
  if (!navigator.mediaDevices?.getDisplayMedia || !window.MediaRecorder || (!saveToFolder && !window.indexedDB)) {
    notice("当前浏览器不支持录制，请用电脑端 Chrome 或 Edge 打开。", true);
    return;
  }
  if (saveToFolder && !folder) {
    notice("请先选择本机保存文件夹，再开始录制。");
    return;
  }
  if (session?.limitMs && session.recordedMs >= session.limitMs) {
    notice("这场已达到时长上限，请开始新场。", true);
    return;
  }
  let url;
  try {
    url = session ? session.url : roomURL();
  } catch (error) {
    notice(error.message, true);
    return;
  }
  let stream;
  busy = true;
  changeControls();
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {displaySurface: "browser", frameRate: {ideal: 25, max: 30}},
      audio: {suppressLocalAudioPlayback: false},
      selfBrowserSurface: "exclude",
      monitorTypeSurfaces: "exclude",
      surfaceSwitching: "exclude",
    });
    const [video] = stream.getVideoTracks();
    if (!video || (video.getSettings().displaySurface && video.getSettings().displaySurface !== "browser")) {
      throw new Error("请选择直播所在的浏览器标签页。");
    }
    if (!stream.getAudioTracks().length) {
      throw new Error("没有收到直播声音。请重新选择直播标签页，并勾选共享标签页音频。");
    }
    const current = session || {
      id: crypto.randomUUID(), title: titleInput.value.trim() || `${platforms[choose.value].name}直播`,
      url, platform: choose.value, startedAt: Date.now(), limitMs: Number(limitInput.value) * minute,
      recordedMs: 0, parts: [], marks: [], endedAt: null, reason: "",
    };
    current.endedAt = null;
    current.reason = "";
    await write(current);
    if (video.readyState === "ended") throw new Error("直播标签页共享已结束，请重新选择。");
    const run = {session: current, stream, reason: null, closedAt: null};
    clearPlayback();
    preview.srcObject = stream;
    preview.play().catch(() => {});
    startPart(run);
    active = run;
    previous = null;
    video.addEventListener("ended", () => requestFinish("共享已结束"), {once: true});
    run.uiTimer = setInterval(() => draw(current), 1000);
    draw(current);
    notice("录制中，每分钟保存一个独立分段。");
  } catch (error) {
    stopTracks(stream);
    clearPlayback();
    const cancelled = ["NotAllowedError", "AbortError"].includes(error.name);
    notice(cancelled ? "没有开始共享。请允许共享并选择直播标签页。" : error.message, !cancelled);
  } finally {
    busy = false;
    changeControls();
  }
}

function extension(type) {
  return type.includes("mp4") ? "mp4" : "webm";
}

function downloadBlob(blob, name) {
  const anchor = element("a", "");
  const url = URL.createObjectURL(blob);
  anchor.href = url;
  anchor.download = name.replace(/[\\/:*?"<>|]/g, "_");
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function viewPart(session, part, download) {
  try {
    const saved = await read("parts", [session.id, part.number]);
    if (!saved) throw new Error("找不到这个分段。");
    if (download) {
      downloadBlob(saved.blob, `${session.title}-${part.number}.${extension(part.type)}`);
    } else if (!active && !busy) {
      clearPlayback();
      playbackUrl = URL.createObjectURL(saved.blob);
      preview.src = playbackUrl;
      preview.controls = true;
      preview.muted = false;
      preview.scrollIntoView({block: "nearest"});
      await preview.play().catch(() => {});
      draw(session);
      notice(`正在回看 ${session.title} · 第 ${part.number} 段`);
    } else {
      notice("录制期间可以保存历史分段，结束录制后再回看。");
    }
  } catch (error) {
    notice(error.message, true);
  }
}

async function listSessions() {
  try {
    const records = (await read("sessions")).filter(item => item.parts.length);
    if (!records.length) {
      sessions.replaceChildren(element("p", "暂无录制场次"));
      return;
    }
    sessions.replaceChildren(...records.sort((a, b) => b.startedAt - a.startedAt).map(session => {
      const details = element("details", "");
      details.append(element("summary", `${session.title} · ${session.parts.length} 段 · ${new Date(session.startedAt).toLocaleString("zh-CN")}`));
      const parts = element("ol", "");
      parts.className = "parts";
      for (const part of session.parts) {
        const row = element("li", "");
        const play = element("button", "回看");
        const save = element("button", "保存录像");
        play.addEventListener("click", () => void viewPart(session, part, false));
        save.addEventListener("click", () => void viewPart(session, part, true));
        row.append(element("span", `第 ${part.number} 段 · ${time(part.duration)}`), play, save);
        parts.append(row);
      }
      const meta = element("button", "保存场次与唱段标记");
      meta.addEventListener("click", () => downloadBlob(new Blob([JSON.stringify(session, null, 2)], {type: "application/json"}), session.title + ".json"));
      const action = element("div", "");
      action.className = "actions";
      action.append(meta);
      details.append(parts, action);
      return details;
    }));
  } catch {
    sessions.textContent = "当前浏览器无法读取本地归档。";
  }
}

start.addEventListener("click", () => void begin(null));
resume.addEventListener("click", () => void begin(previous));
stop.addEventListener("click", () => requestFinish("已结束录制"));
find("mark-form").addEventListener("submit", event => {
  event.preventDefault();
  if (!active || active.reason) return;
  const input = find("mark-text");
  const {session, openedAt, partOffset} = active;
  session.marks.push({offset: partOffset + Date.now() - openedAt, text: input.value.trim() || "唱段标记"});
  input.value = "";
  draw(session);
});
window.addEventListener("beforeunload", event => {
  if (active) {
    event.preventDefault();
    event.returnValue = true;
  }
});
find("folder-actions").hidden = !saveToFolder;
find("folder").addEventListener("click", async () => {
  if (!displayAllowed() || (saveToFolder && window.top !== window)) {
    find("full-page").hidden = false;
    notice("请在独立标签页打开录制台后选择保存文件夹。");
    return;
  }
  if (!window.showDirectoryPicker) {
    notice("请用电脑端 Chrome 或 Edge 打开后选择保存文件夹。", true);
    return;
  }
  try {
    folder = await window.showDirectoryPicker({mode: "readwrite", id: "dabing-live"});
    previous = null;
    find("folder-name").textContent = folder.name;
    notice("已选择文件夹，可以开始录制。");
    changeControls();
    await listSessions();
  } catch (error) {
    if (error.name !== "AbortError") notice("无法访问文件夹，请在独立标签页重新选择。", true);
  }
});
const fullPage = find("full-page");
fullPage.href = location.href;
if (window.top !== window && (saveToFolder || !displayAllowed())) {
  fullPage.hidden = false;
  notice("使用独立标签页录制，浏览器才能选择共享来源和保存文件夹。");
}
void listSessions();
