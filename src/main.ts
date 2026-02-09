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

const fileInput = document.querySelector<HTMLInputElement>("#file")!;
const analyzeBtn = document.querySelector<HTMLButtonElement>("#analyze")!;
const loadFfmpegBtn = document.querySelector<HTMLButtonElement>("#loadFfmpeg")!;
const trackOut = document.querySelector<HTMLPreElement>("#trackOut")!;
const trackSelect = document.querySelector<HTMLSelectElement>("#trackSelect")!;
const remuxPlayBtn = document.querySelector<HTMLButtonElement>("#remuxPlay")!;
const switchTrackBtn = document.querySelector<HTMLButtonElement>("#switchTrack")!;
const clipSecondsInput = document.querySelector<HTMLInputElement>("#clipSeconds")!;
const aacFallbackInput = document.querySelector<HTMLInputElement>("#aacFallback")!;
const player = document.querySelector<HTMLVideoElement>("#player")!;
const progressBar = document.querySelector<HTMLProgressElement>("#progress")!;
const logOut = document.querySelector<HTMLPreElement>("#logOut")!;

const ffmpeg = new FFmpeg();
let ffmpegLoaded = false;
let currentBlobUrl: string | null = null;
let audioTracks: AudioTrack[] = [];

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

async function analyzeTracks(file: File): Promise<AudioTrack[]> {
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

  return audios;
}

function renderTracks(tracks: AudioTrack[]): void {
  if (!tracks.length) {
    trackOut.textContent = "未找到音轨";
    trackSelect.innerHTML = "";
    return;
  }

  trackOut.textContent = tracks
    .map((a) =>
      JSON.stringify({
        audioStreamIndex: a.audioStreamIndex,
        codec: a.codec,
        lang: a.language,
        title: a.title,
        channels: a.channels,
        default: a.isDefault,
      })
    )
    .join("\n");

  trackSelect.innerHTML = tracks
    .map((a) => {
      const defaultTag = a.isDefault ? " [default]" : "";
      const title = a.title ? ` / ${a.title}` : "";
      return `<option value="${a.audioStreamIndex}">a:${a.audioStreamIndex} | ${a.codec} | ${a.language}${title}${defaultTag}</option>`;
    })
    .join("");

  const defaultTrack = tracks.find((x) => x.isDefault) ?? tracks[0];
  trackSelect.value = String(defaultTrack.audioStreamIndex);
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

function setBusy(busy: boolean): void {
  analyzeBtn.disabled = busy;
  remuxPlayBtn.disabled = busy;
  switchTrackBtn.disabled = busy;
  loadFfmpegBtn.disabled = busy;
}

async function handleAnalyze(): Promise<void> {
  setBusy(true);
  try {
    const file = getSelectedFile();
    audioTracks = await analyzeTracks(file);
    renderTracks(audioTracks);
    appendLog(`Found ${audioTracks.length} audio track(s)`);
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

fileInput.addEventListener("change", () => {
  trackOut.textContent = "文件已选择，可点击“Demo 1: 读取音轨”";
  audioTracks = [];
  trackSelect.innerHTML = "";
  progressBar.value = 0;
});
