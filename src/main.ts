import MediaInfoFactory from "mediainfo.js";
import { FFmpeg } from "@ffmpeg/ffmpeg";

type AudioTrack = {
  audioStreamIndex: number;
  codec: string;
  language: string;
  title: string;
  channels: string;
  isDefault: boolean;
};

type SubtitleTrack = {
  subtitleStreamIndex: number;
  codec: string;
  language: string;
  title: string;
  isDefault: boolean;
  isTextBased: boolean;
};

type SubtitleChoice = {
  id: string;
  origin: "internal" | "external";
  label: string;
  language: string;
  internalIndex?: number;
  codec?: string;
  unsupportedReason?: string;
};

type ManagedSubtitle = {
  id: string;
  element: HTMLTrackElement;
  objectUrl: string;
};

const fileInput = document.querySelector<HTMLInputElement>("#file")!;
const analyzeBtn = document.querySelector<HTMLButtonElement>("#analyze")!;
const loadFfmpegBtn = document.querySelector<HTMLButtonElement>("#loadFfmpeg")!;
const trackOut = document.querySelector<HTMLPreElement>("#trackOut")!;
const trackSelect = document.querySelector<HTMLSelectElement>("#trackSelect")!;
const remuxPlayBtn = document.querySelector<HTMLButtonElement>("#remuxPlay")!;
const switchTrackBtn = document.querySelector<HTMLButtonElement>("#switchTrack")!;
const clipSecondsInput = document.querySelector<HTMLInputElement>("#clipSeconds")!;
const aacFallbackInput = document.querySelector<HTMLInputElement>("#aacFallback")!;
const subtitleSelect = document.querySelector<HTMLSelectElement>("#subtitleSelect")!;
const loadSubtitleBtn = document.querySelector<HTMLButtonElement>("#loadSubtitle")!;
const disableSubtitleBtn = document.querySelector<HTMLButtonElement>("#disableSubtitle")!;
const extSubtitleFileInput = document.querySelector<HTMLInputElement>("#extSubtitleFile")!;
const addExtSubtitleBtn = document.querySelector<HTMLButtonElement>("#addExtSubtitle")!;
const player = document.querySelector<HTMLVideoElement>("#player")!;
const progressBar = document.querySelector<HTMLProgressElement>("#progress")!;
const logOut = document.querySelector<HTMLPreElement>("#logOut")!;

const ffmpeg = new FFmpeg();
let ffmpegLoaded = false;
let currentBlobUrl: string | null = null;
let audioTracks: AudioTrack[] = [];
let subtitleTracks: SubtitleTrack[] = [];
let subtitleChoices: SubtitleChoice[] = [];
let managedSubtitles: ManagedSubtitle[] = [];
let activeSubtitleId: string | null = null;
let externalSubtitleSeq = 0;

ffmpeg.on("log", ({ message }) => {
  appendLog(message);
});

ffmpeg.on("progress", ({ progress }) => {
  progressBar.value = Math.max(0, Math.min(1, progress));
});

function appendLog(line: string): void {
  const prev = logOut.textContent ?? "";
  const next = `${prev}\n${line}`.trim();
  const lines = next.split("\n");
  logOut.textContent = lines.slice(-120).join("\n");
  logOut.scrollTop = logOut.scrollHeight;
}

function getSelectedFile(): File {
  const file = fileInput.files?.[0];
  if (!file) {
    throw new Error("请先选择 MKV 文件");
  }
  return file;
}

function parseDefaultValue(value: unknown): boolean {
  if (value === true || value === 1 || value === "1") return true;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "yes" || normalized === "true";
  }
  return false;
}

function codecLooksTextBased(codec: string): boolean {
  const normalized = codec.trim().toLowerCase();
  return /utf-?8|subrip|srt|ass|ssa|webvtt|text/.test(normalized);
}

async function analyzeTracks(file: File): Promise<{ audio: AudioTrack[]; subtitle: SubtitleTrack[] }> {
  const mediaInfo = await MediaInfoFactory({
    format: "JSON",
    locateFile: (path: string) => `${import.meta.env.BASE_URL}mediainfo/${path}`,
  });
  const result = await mediaInfo.analyzeData(
    () => file.size,
    async (chunkSize, offset) => {
      const buf = await file.slice(offset, offset + chunkSize).arrayBuffer();
      return new Uint8Array(buf);
    }
  );

  const json = JSON.parse(result) as {
    media?: { track?: Array<Record<string, unknown>> };
  };
  const tracks = json.media?.track ?? [];

  const audios = tracks
    .filter((t) => t["@type"] === "Audio")
    .map((t, idx) => {
      const language =
        (t.Language as string | undefined) ??
        (t.Language_String as string | undefined) ??
        "und";
      return {
        audioStreamIndex: idx,
        codec: String(t.Format ?? "unknown"),
        language,
        title: String(t.Title ?? ""),
        channels: String(t.Channels ?? ""),
        isDefault: parseDefaultValue(t.Default),
      } satisfies AudioTrack;
    });

  const subtitles = tracks
    .filter((t) => t["@type"] === "Text" || t["@type"] === "Menu")
    .map((t, idx) => {
      const language =
        (t.Language as string | undefined) ??
        (t.Language_String as string | undefined) ??
        "und";
      const codec = String(t.Format ?? t.CodecID ?? "unknown");
      return {
        subtitleStreamIndex: idx,
        codec,
        language,
        title: String(t.Title ?? ""),
        isDefault: parseDefaultValue(t.Default),
        isTextBased: codecLooksTextBased(codec),
      } satisfies SubtitleTrack;
    });

  return { audio: audios, subtitle: subtitles };
}

function renderTracks(audio: AudioTrack[], subtitle: SubtitleTrack[]): void {
  if (!audio.length && !subtitle.length) {
    trackOut.textContent = "未找到音轨或字幕轨";
    trackSelect.innerHTML = "";
    subtitleSelect.innerHTML = "";
    return;
  }

  const audioLines = audio.map((a) =>
    JSON.stringify({
      type: "audio",
      streamIndex: a.audioStreamIndex,
      codec: a.codec,
      lang: a.language,
      title: a.title,
      channels: a.channels,
      default: a.isDefault,
    })
  );
  const subtitleLines = subtitle.map((s) =>
    JSON.stringify({
      type: "subtitle",
      streamIndex: s.subtitleStreamIndex,
      codec: s.codec,
      lang: s.language,
      title: s.title,
      textBased: s.isTextBased,
      default: s.isDefault,
    })
  );
  trackOut.textContent = [...audioLines, ...subtitleLines].join("\n");

  trackSelect.innerHTML = audio
    .map((a) => {
      const defaultTag = a.isDefault ? " [default]" : "";
      const title = a.title ? ` / ${a.title}` : "";
      return `<option value="${a.audioStreamIndex}">a:${a.audioStreamIndex} | ${a.codec} | ${a.language}${title}${defaultTag}</option>`;
    })
    .join("");

  const defaultTrack = audio.find((x) => x.isDefault) ?? audio[0];
  if (defaultTrack) {
    trackSelect.value = String(defaultTrack.audioStreamIndex);
  }

  subtitleChoices = subtitle.map((s) => {
    const title = s.title ? ` / ${s.title}` : "";
    const defaultTag = s.isDefault ? " [default]" : "";
    return {
      id: `in-${s.subtitleStreamIndex}`,
      origin: "internal",
      label: `内封 s:${s.subtitleStreamIndex} | ${s.codec} | ${s.language}${title}${defaultTag}`,
      language: s.language,
      internalIndex: s.subtitleStreamIndex,
      codec: s.codec,
      unsupportedReason: s.isTextBased ? undefined : "图像字幕(PGS/VobSub)目前未实现纯前端解码",
    } satisfies SubtitleChoice;
  });
  renderSubtitleChoices();
}

function renderSubtitleChoices(): void {
  const options = [
    '<option value="">请选择字幕轨</option>',
    ...subtitleChoices.map((s) => {
      const disabled = s.unsupportedReason ? " disabled" : "";
      const note = s.unsupportedReason ? " (仅识别，不支持显示)" : "";
      return `<option value="${s.id}"${disabled}>${s.label}${note}</option>`;
    }),
  ];
  subtitleSelect.innerHTML = options.join("");
}

async function loadFFmpeg(): Promise<void> {
  if (ffmpegLoaded) return;
  appendLog("Loading ffmpeg.wasm ...");

  const base = import.meta.env.BASE_URL;
  const coreURL = new URL(`${base}ffmpeg/ffmpeg-core.js`, window.location.href).toString();
  const wasmURL = new URL(
    `${base}ffmpeg/ffmpeg-core.wasm`,
    window.location.href
  ).toString();

  await ffmpeg.load({ coreURL, wasmURL });
  ffmpegLoaded = true;
  appendLog("ffmpeg loaded");
}

async function remuxToMp4(file: File, audioStreamIndex: number): Promise<Blob> {
  await loadFFmpeg();
  progressBar.value = 0;
  appendLog(
    `Remux start: a:${audioStreamIndex}, name=${file.name}, size=${file.size} bytes`
  );

  const inputDir = "/input";
  const inputName = file.name;
  const inputPath = `${inputDir}/${inputName}`;
  const outputName = "out.mp4";
  const clipSeconds = Math.max(0, Number(clipSecondsInput.value || "0"));

  try {
    await ffmpeg.deleteFile(outputName);
  } catch {
    // ignore if not exists
  }
  try {
    await ffmpeg.deleteDir(inputDir);
  } catch {
    // ignore if not exists
  }

  await ffmpeg.createDir(inputDir);
  await ffmpeg.mount("WORKERFS" as any, { files: [file] }, inputDir);
  appendLog(`Input mounted via WORKERFS: ${inputPath}`);

  const selectedTrack = audioTracks.find((t) => t.audioStreamIndex === audioStreamIndex);
  const audioCodec = (selectedTrack?.codec ?? "").toLowerCase();
  const needsAacFallback =
    aacFallbackInput.checked &&
    /^(e-?ac-?3|ac-?3|dts|truehd|pcm|flac|opus)$/i.test(audioCodec);
  if (needsAacFallback) {
    appendLog(`Audio codec ${selectedTrack?.codec ?? "unknown"} not web-safe, transcoding to AAC`);
  }

  const runRemux = async (args: string[]) => {
    const code = await ffmpeg.exec(args);
    if (code !== 0) {
      throw new Error(`ffmpeg exited with code ${code}`);
    }
  };

  const baseArgs = [
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-map",
    `0:a:${audioStreamIndex}`,
    "-c:v",
    "copy",
    ...(needsAacFallback
      ? ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]
      : ["-c:a", "copy"]),
    "-movflags",
    "+faststart",
  ];
  if (clipSeconds > 0) {
    baseArgs.push("-t", String(clipSeconds));
  }

  try {
    await runRemux([...baseArgs, outputName]);
  } catch (firstErr) {
    const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
    appendLog(`First remux attempt failed: ${msg}`);
    if (file.name.toLowerCase().endsWith(".mkv")) {
      appendLog("Retrying with explicit demuxer: -f matroska");
      await runRemux(["-f", "matroska", ...baseArgs, outputName]);
    } else {
      throw firstErr;
    }
  } finally {
    try {
      await ffmpeg.unmount(inputDir);
    } catch {
      // ignore
    }
    try {
      await ffmpeg.deleteDir(inputDir);
    } catch {
      // ignore
    }
  }

  const out = await ffmpeg.readFile(outputName);
  if (!(out instanceof Uint8Array)) {
    throw new Error("readFile output type error");
  }
  appendLog("Remux done");
  const copied = new Uint8Array(out.byteLength);
  copied.set(out);
  return new Blob([copied.buffer], { type: "video/mp4" });
}

function stripAssTags(s: string): string {
  return s
    .replace(/\{[^}]*\}/g, "")
    .replace(/\\N/g, "\n")
    .replace(/\\n/g, "\n")
    .trim();
}

function assTimeToVtt(s: string): string {
  const m = s.trim().match(/^(\d+):(\d{2}):(\d{2})[.,](\d{2})$/);
  if (!m) return "00:00:00.000";
  const hour = m[1].padStart(2, "0");
  const min = m[2];
  const sec = m[3];
  const centi = m[4];
  return `${hour}:${min}:${sec}.${centi}0`;
}

function assToVttSimple(assText: string): string {
  const lines = assText.replace(/\r+/g, "").split("\n");
  let inEvents = false;
  let formatFields: string[] = [];
  let startIdx = -1;
  let endIdx = -1;
  let textIdx = -1;
  const cues: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      inEvents = line.toLowerCase() === "[events]";
      continue;
    }
    if (!inEvents) continue;

    if (line.toLowerCase().startsWith("format:")) {
      formatFields = line
        .slice(7)
        .split(",")
        .map((x) => x.trim().toLowerCase());
      startIdx = formatFields.indexOf("start");
      endIdx = formatFields.indexOf("end");
      textIdx = formatFields.indexOf("text");
      continue;
    }

    if (!line.toLowerCase().startsWith("dialogue:")) continue;
    if (startIdx < 0 || endIdx < 0 || textIdx < 0) continue;

    const payload = line.slice(9).trim();
    const parts: string[] = [];
    let rest = payload;
    for (let i = 0; i < formatFields.length - 1; i++) {
      const commaPos = rest.indexOf(",");
      if (commaPos < 0) {
        parts.push(rest);
        rest = "";
      } else {
        parts.push(rest.slice(0, commaPos));
        rest = rest.slice(commaPos + 1);
      }
    }
    parts.push(rest);

    const start = assTimeToVtt(parts[startIdx] || "");
    const end = assTimeToVtt(parts[endIdx] || "");
    const text = stripAssTags(parts[textIdx] || "");
    if (!text) continue;
    cues.push(`${start} --> ${end}\n${text}`);
  }

  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

function srtToVtt(srt: string): string {
  const body = srt
    .replace(/\r+/g, "")
    .replace(/^\s+|\s+$/g, "")
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  return `WEBVTT\n\n${body}\n`;
}

function normalizeSubtitleToVtt(fileName: string, content: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".vtt")) {
    if (/^\s*webvtt/i.test(content)) return content;
    return `WEBVTT\n\n${content}`;
  }
  if (lower.endsWith(".srt")) return srtToVtt(content);
  if (lower.endsWith(".ass") || lower.endsWith(".ssa") || lower.endsWith(".txt")) {
    return assToVttSimple(content);
  }
  return srtToVtt(content);
}

function disableAllSubtitleTracks(): void {
  for (let i = 0; i < player.textTracks.length; i++) {
    player.textTracks[i].mode = "disabled";
  }
}

function registerAndShowSubtitle(id: string, label: string, lang: string, vttText: string): void {
  const existing = managedSubtitles.find((x) => x.id === id);
  if (!existing) {
    const blob = new Blob([vttText], { type: "text/vtt" });
    const objectUrl = URL.createObjectURL(blob);

    const track = document.createElement("track");
    track.kind = "subtitles";
    track.label = label;
    track.srclang = lang || "und";
    track.src = objectUrl;
    track.default = false;
    track.dataset.codexSubtitleId = id;

    player.appendChild(track);
    managedSubtitles.push({ id, element: track, objectUrl });
  }

  disableAllSubtitleTracks();
  const target = managedSubtitles.find((x) => x.id === id);
  if (target) {
    target.element.track.mode = "showing";
    activeSubtitleId = id;
  }
}

function clearManagedSubtitleTracks(): void {
  disableAllSubtitleTracks();
  for (const x of managedSubtitles) {
    URL.revokeObjectURL(x.objectUrl);
    x.element.remove();
  }
  managedSubtitles = [];
  activeSubtitleId = null;
}

async function extractSubtitleToVtt(file: File, subtitleStreamIndex: number): Promise<string> {
  await loadFFmpeg();

  const inputDir = "/subinput";
  const inputName = file.name;
  const inputPath = `${inputDir}/${inputName}`;
  const outputName = `subtitle_${subtitleStreamIndex}.vtt`;

  try {
    await ffmpeg.deleteFile(outputName);
  } catch {
    // ignore
  }
  try {
    await ffmpeg.deleteDir(inputDir);
  } catch {
    // ignore
  }

  await ffmpeg.createDir(inputDir);
  await ffmpeg.mount("WORKERFS" as any, { files: [file] }, inputDir);

  try {
    const args = [
      "-i",
      inputPath,
      "-map",
      `0:s:${subtitleStreamIndex}`,
      "-c:s",
      "webvtt",
      "-f",
      "webvtt",
      outputName,
    ];
    const code = await ffmpeg.exec(args);
    if (code !== 0) {
      throw new Error(`ffmpeg exited with code ${code}`);
    }
  } finally {
    try {
      await ffmpeg.unmount(inputDir);
    } catch {
      // ignore
    }
    try {
      await ffmpeg.deleteDir(inputDir);
    } catch {
      // ignore
    }
  }

  const out = await ffmpeg.readFile(outputName);
  if (!(out instanceof Uint8Array)) {
    throw new Error("subtitle output type error");
  }

  const text = new TextDecoder("utf-8").decode(out);
  if (!/^\s*WEBVTT/i.test(text)) {
    return `WEBVTT\n\n${text}`;
  }
  return text;
}

function setBusy(busy: boolean): void {
  analyzeBtn.disabled = busy;
  remuxPlayBtn.disabled = busy;
  switchTrackBtn.disabled = busy;
  loadFfmpegBtn.disabled = busy;
  loadSubtitleBtn.disabled = busy;
  disableSubtitleBtn.disabled = busy;
  addExtSubtitleBtn.disabled = busy;
  subtitleSelect.disabled = busy;
  extSubtitleFileInput.disabled = busy;
}

async function handleAnalyze(): Promise<void> {
  setBusy(true);
  try {
    const file = getSelectedFile();
    const tracks = await analyzeTracks(file);
    audioTracks = tracks.audio;
    subtitleTracks = tracks.subtitle;
    renderTracks(audioTracks, subtitleTracks);
    appendLog(`Found ${audioTracks.length} audio track(s), ${subtitleTracks.length} subtitle track(s)`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog(`Analyze error: ${msg}`);
    alert(msg);
  } finally {
    setBusy(false);
  }
}

async function handleRemuxAndPlay(keepTime: boolean): Promise<void> {
  setBusy(true);
  try {
    const file = getSelectedFile();
    const selected = Number(trackSelect.value);
    const oldTime = keepTime ? player.currentTime : 0;

    const selectedTrack = audioTracks.find((t) => t.audioStreamIndex === selected);
    if (selectedTrack && /^(e-?ac-?3|ac-?3|dts|truehd|pcm|flac|opus)$/i.test(selectedTrack.codec)) {
      appendLog(
        `Warning: selected audio codec=${selectedTrack.codec}, browser may be silent if not transcoded`
      );
    }

    const blob = await remuxToMp4(file, selected);
    const nextUrl = URL.createObjectURL(blob);

    if (currentBlobUrl) {
      URL.revokeObjectURL(currentBlobUrl);
    }
    currentBlobUrl = nextUrl;
    player.src = nextUrl;

    await player.play().catch(() => undefined);

    if (keepTime && Number.isFinite(oldTime) && oldTime > 0) {
      const seek = () => {
        player.currentTime = oldTime;
        void player.play().catch(() => undefined);
        player.removeEventListener("loadedmetadata", seek);
      };
      player.addEventListener("loadedmetadata", seek);
    }

    if (activeSubtitleId) {
      disableAllSubtitleTracks();
      const active = managedSubtitles.find((x) => x.id === activeSubtitleId);
      if (active) {
        active.element.track.mode = "showing";
      }
    }
  } catch (err) {
    let msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Array buffer allocation failed")) {
      msg =
        "输出文件过大导致浏览器内存不足。请把“截取秒数”调小（如 60/120）先验证流程，或改用服务端/原生 ffmpeg。";
    }
    appendLog(`Remux error: ${msg}`);
    alert(msg);
  } finally {
    setBusy(false);
  }
}

async function handleLoadInternalSubtitle(): Promise<void> {
  const choiceId = subtitleSelect.value;
  if (!choiceId) {
    throw new Error("请先选择字幕轨");
  }
  const choice = subtitleChoices.find((x) => x.id === choiceId);
  if (!choice) throw new Error("字幕轨不存在");
  if (choice.unsupportedReason) throw new Error(choice.unsupportedReason);

  const existing = managedSubtitles.find((x) => x.id === choiceId);
  if (existing) {
    disableAllSubtitleTracks();
    existing.element.track.mode = "showing";
    activeSubtitleId = choiceId;
    appendLog(`subtitle switched: ${choice.label}`);
    return;
  }

  const file = getSelectedFile();
  const idx = choice.internalIndex;
  if (typeof idx !== "number" || !Number.isInteger(idx)) throw new Error("字幕流索引无效");

  appendLog(`Extract subtitle stream s:${idx} (${choice.codec || "unknown"}) ...`);
  const vtt = await extractSubtitleToVtt(file, idx);
  registerAndShowSubtitle(choice.id, choice.label, choice.language, vtt);
  appendLog(`subtitle loaded: ${choice.label}`);
}

function handleDisableSubtitle(): void {
  disableAllSubtitleTracks();
  activeSubtitleId = null;
  appendLog("subtitle disabled");
}

async function handleAddExternalSubtitle(): Promise<void> {
  const file = extSubtitleFileInput.files?.[0];
  if (!file) {
    throw new Error("请先选择外挂字幕文件");
  }

  const raw = await file.text();
  const vtt = normalizeSubtitleToVtt(file.name, raw);
  const id = `ext-${externalSubtitleSeq++}`;
  const label = `外挂 ${file.name}`;

  subtitleChoices.push({
    id,
    origin: "external",
    label,
    language: "und",
  });
  renderSubtitleChoices();
  subtitleSelect.value = id;

  registerAndShowSubtitle(id, label, "und", vtt);
  appendLog(`external subtitle loaded: ${file.name}`);
}

analyzeBtn.addEventListener("click", () => {
  void handleAnalyze();
});

loadFfmpegBtn.addEventListener("click", () => {
  setBusy(true);
  void loadFFmpeg()
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      appendLog(`Load ffmpeg error: ${msg}`);
      alert(msg);
    })
    .finally(() => setBusy(false));
});

remuxPlayBtn.addEventListener("click", () => {
  void handleRemuxAndPlay(false);
});

switchTrackBtn.addEventListener("click", () => {
  void handleRemuxAndPlay(true);
});

loadSubtitleBtn.addEventListener("click", () => {
  setBusy(true);
  void handleLoadInternalSubtitle()
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      appendLog(`Load subtitle error: ${msg}`);
      alert(msg);
    })
    .finally(() => setBusy(false));
});

disableSubtitleBtn.addEventListener("click", () => {
  handleDisableSubtitle();
});

addExtSubtitleBtn.addEventListener("click", () => {
  setBusy(true);
  void handleAddExternalSubtitle()
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      appendLog(`Add external subtitle error: ${msg}`);
      alert(msg);
    })
    .finally(() => setBusy(false));
});

fileInput.addEventListener("change", () => {
  trackOut.textContent = "文件已选择，可点击“Demo 1: 读取轨道”";
  audioTracks = [];
  subtitleTracks = [];
  subtitleChoices = [];
  trackSelect.innerHTML = "";
  subtitleSelect.innerHTML = "<option value=\"\">请选择字幕轨</option>";
  clearManagedSubtitleTracks();
  progressBar.value = 0;
});

player.addEventListener("loadedmetadata", () => {
  if (!activeSubtitleId) return;
  disableAllSubtitleTracks();
  const active = managedSubtitles.find((x) => x.id === activeSubtitleId);
  if (active) active.element.track.mode = "showing";
});

window.addEventListener("beforeunload", () => {
  clearManagedSubtitleTracks();
  if (currentBlobUrl) {
    URL.revokeObjectURL(currentBlobUrl);
    currentBlobUrl = null;
  }
});
