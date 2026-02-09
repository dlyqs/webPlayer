import Hls from "hls.js";

type AudioTrack = {
  index: number;
  codec: string;
  lang: string;
  title: string;
  channels: number;
  dispositionDefault: number;
};

type SubtitleTrack = {
  index: number;
  codec: string;
  lang: string;
  title: string;
  dispositionDefault: number;
  supported?: boolean;
  url?: string;
};

type ProbeResult = {
  video: Array<{ index: number; codec: string } & Record<string, unknown>>;
  audio: AudioTrack[];
  subtitle: SubtitleTrack[];
};

type StartResult = {
  sessionId: string;
  hlsUrl: string;
  selectedAudio: AudioTrack;
  subtitles: SubtitleTrack[];
  selectedSubtitle: SubtitleTrack | null;
  transcodeAudio: boolean;
  durationSec: number;
  totalSegments: number;
};

type WorkerInfo = {
  id: string;
  startIdx: number;
  currentIdx: number;
  active: boolean;
};

type SessionStatus = {
  sessionId: string;
  ready: boolean;
  durationSec: number;
  totalSegments: number;
  processedSec: number;
  progress: number;
  workers: WorkerInfo[];
};

const helperBaseInput = document.querySelector<HTMLInputElement>("#helperBase")!;
const filePathInput = document.querySelector<HTMLInputElement>("#filePath")!;
const healthBtn = document.querySelector<HTMLButtonElement>("#health")!;
const openHelperBtn = document.querySelector<HTMLButtonElement>("#openHelper")!;
const pickFileBtn = document.querySelector<HTMLButtonElement>("#pickFile")!;
const probeBtn = document.querySelector<HTMLButtonElement>("#probe")!;
const startPlayBtn = document.querySelector<HTMLButtonElement>("#startPlay")!;
const switchTrackBtn = document.querySelector<HTMLButtonElement>("#switchTrack")!;
const switchSubtitleBtn = document.querySelector<HTMLButtonElement>("#switchSubtitle")!;
const disableSubtitleBtn = document.querySelector<HTMLButtonElement>("#disableSubtitle")!;
const stopSessionBtn = document.querySelector<HTMLButtonElement>("#stopSession")!;
const trackOut = document.querySelector<HTMLPreElement>("#trackOut")!;
const trackSelect = document.querySelector<HTMLSelectElement>("#trackSelect")!;
const subtitleSelect = document.querySelector<HTMLSelectElement>("#subtitleSelect")!;
const player = document.querySelector<HTMLVideoElement>("#player")!;
const logOut = document.querySelector<HTMLPreElement>("#logOut")!;

const transcodeStatusEl = document.querySelector<HTMLDivElement>("#transcodeStatus")!;
const progressFillEl = document.querySelector<HTMLDivElement>("#progressFill")!;
const progressTextEl = document.querySelector<HTMLSpanElement>("#progressText")!;
player.crossOrigin = "anonymous";

let audioTracks: AudioTrack[] = [];
let subtitleTracks: SubtitleTrack[] = [];
let currentSessionId: string | null = null;
let hls: Hls | null = null;
let transcodeMonitorTimer: ReturnType<typeof setInterval> | null = null;
let activeSubtitleTrackEl: HTMLTrackElement | null = null;
let selectedSubtitleIndex: number | null = null;

function helperBase(): string {
  return helperBaseInput.value.trim().replace(/\/$/, "");
}

function appendLog(line: string): void {
  const prev = logOut.textContent ?? "";
  const lines = `${prev}\n${line}`.trim().split("\n");
  logOut.textContent = lines.slice(-120).join("\n");
  logOut.scrollTop = logOut.scrollHeight;
}

function showTranscodeProgress(show: boolean): void {
  transcodeStatusEl.style.display = show ? "flex" : "none";
}

function updateTranscodeUI(s: SessionStatus): void {
  const pct = Math.floor(s.progress * 100);
  progressFillEl.style.width = `${pct}%`;
  const done = Math.floor(s.processedSec);
  const total = Math.floor(s.durationSec);
  if (s.ready) {
    progressTextEl.textContent = `转码完成 — 可自由拖拽`;
    progressFillEl.style.width = "100%";
  } else {
    progressTextEl.textContent = `转码中 ${pct}% (${done}s / ${total}s)`;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error((json as { error?: string }).error || `HTTP ${res.status}`);
  return json;
}

function ensurePath(): string {
  const p = filePathInput.value.trim();
  if (!p) throw new Error("请先填媒体绝对路径");
  return p;
}

function destroyHls(): void {
  if (hls) {
    hls.destroy();
    hls = null;
  }
}

function clearActiveSubtitleTrack(): void {
  for (let i = 0; i < player.textTracks.length; i++) {
    player.textTracks[i].mode = "disabled";
  }
  if (activeSubtitleTrackEl) {
    activeSubtitleTrackEl.remove();
    activeSubtitleTrackEl = null;
  }
}

function applySubtitleList(tracks: SubtitleTrack[]): void {
  subtitleTracks = tracks;
  const options: string[] = ['<option value="">无字幕</option>'];
  for (const s of tracks) {
    const title = s.title ? ` / ${s.title}` : "";
    const defaultTag = s.dispositionDefault ? " [default]" : "";
    const supported = s.supported !== false;
    const disabled = supported ? "" : " disabled";
    const note = supported ? "" : " (暂不支持)";
    options.push(
      `<option value="${s.index}"${disabled}>${s.index} | ${s.codec} | ${s.lang}${title}${defaultTag}${note}</option>`
    );
  }
  subtitleSelect.innerHTML = options.join("");
  if (selectedSubtitleIndex !== null && tracks.some((s) => s.index === selectedSubtitleIndex && s.supported !== false)) {
    subtitleSelect.value = String(selectedSubtitleIndex);
    return;
  }
  const def = tracks.find((s) => s.dispositionDefault && s.supported !== false) || tracks.find((s) => s.supported !== false);
  if (def) {
    selectedSubtitleIndex = def.index;
    subtitleSelect.value = String(def.index);
  } else {
    selectedSubtitleIndex = null;
    subtitleSelect.value = "";
  }
}

function findSubtitleByIndex(index: number): SubtitleTrack | undefined {
  return subtitleTracks.find((s) => s.index === index);
}

function setSubtitleMode(index: number | null): void {
  if (index === null) {
    selectedSubtitleIndex = null;
    subtitleSelect.value = "";
    clearActiveSubtitleTrack();
    appendLog("subtitle off");
    return;
  }
  const track = findSubtitleByIndex(index);
  if (!track) {
    appendLog(`subtitle not found: ${index}`);
    return;
  }
  if (track.supported === false || !track.url) {
    if (!track.url) {
      appendLog("请先启动播放会话后再切换字幕");
      return;
    }
    appendLog(`subtitle not supported: s:${index} codec=${track.codec}`);
    return;
  }
  selectedSubtitleIndex = index;
  subtitleSelect.value = String(index);
  clearActiveSubtitleTrack();
  const subtitleUrl = track.url;

  const el = document.createElement("track");
  el.kind = "subtitles";
  el.label = `${track.lang}${track.title ? ` / ${track.title}` : ""}`;
  el.srclang = track.lang || "und";
  el.src = subtitleUrl;
  el.default = false;
  el.addEventListener("load", () => {
    el.track.mode = "showing";
    appendLog(`subtitle cues loaded: ${el.track.cues?.length ?? 0}`);
  });
  el.addEventListener("error", () => {
    appendLog(`subtitle load failed: ${subtitleUrl}`);
    void fetch(subtitleUrl, { cache: "no-store" })
      .then(async (r) => {
        const body = await r.text();
        appendLog(`subtitle error detail: HTTP ${r.status} ${body.slice(0, 180)}`);
      })
      .catch((e) => {
        appendLog(`subtitle error detail fetch failed: ${String(e)}`);
      });
  });
  player.appendChild(el);
  activeSubtitleTrackEl = el;
  el.track.mode = "showing";
  appendLog(`subtitle on: s:${track.index} ${track.codec}/${track.lang}`);
}

function playHls(url: string): void {
  destroyHls();

  if (player.canPlayType("application/vnd.apple.mpegurl")) {
    player.src = url;
    return;
  }

  const inst = new Hls({
    enableWorker: true,
    lowLatencyMode: false,
    startPosition: 0,
    // Long timeouts — server may block while transcoding a segment on-demand
    fragLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 60_000,
        maxLoadTimeMs: 120_000,
        timeoutRetry: { maxNumRetry: 6, retryDelayMs: 2000, maxRetryDelayMs: 16_000 },
        errorRetry: { maxNumRetry: 6, retryDelayMs: 2000, maxRetryDelayMs: 16_000 },
      },
    },
    manifestLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 30_000,
        maxLoadTimeMs: 60_000,
        timeoutRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
        errorRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
      },
    },
  });

  inst.on(Hls.Events.MEDIA_ATTACHED, () => appendLog("hls: media attached"));
  inst.on(Hls.Events.MANIFEST_LOADING, () => appendLog("hls: manifest loading"));
  inst.on(Hls.Events.MANIFEST_PARSED, () => appendLog("hls: manifest parsed — VOD ready"));
  inst.loadSource(url);
  inst.attachMedia(player);

  inst.on(Hls.Events.ERROR, (_event, data) => {
    appendLog(`hls error: ${data.type}/${data.details}`);
    if (data.fatal) {
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        appendLog("hls: fatal network error, retrying…");
        inst.startLoad();
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        appendLog("hls: fatal media error, recovering…");
        inst.recoverMediaError();
      } else {
        appendLog("hls: fatal unrecoverable error");
      }
    }
  });

  hls = inst;
}

async function stopSession(): Promise<void> {
  if (transcodeMonitorTimer) {
    clearInterval(transcodeMonitorTimer);
    transcodeMonitorTimer = null;
  }
  showTranscodeProgress(false);
  clearActiveSubtitleTrack();

  if (!currentSessionId) return;
  const id = currentSessionId;
  currentSessionId = null;
  try {
    await requestJson(`${helperBase()}/api/session/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: id }),
    });
    appendLog(`session stopped: ${id}`);
  } catch (err) {
    appendLog(`stop session error: ${String(err)}`);
  }
}

async function probe(): Promise<void> {
  const p = ensurePath();
  const url = `${helperBase()}/api/probe?path=${encodeURIComponent(p)}`;
  const data = await requestJson<ProbeResult>(url);
  audioTracks = data.audio || [];
  subtitleTracks = data.subtitle || [];

  trackOut.textContent = JSON.stringify(data, null, 2);
  trackSelect.innerHTML = audioTracks
    .map((a) => {
      const defaultTag = a.dispositionDefault ? " [default]" : "";
      const title = a.title ? ` / ${a.title}` : "";
      return `<option value="${a.index}">${a.index} | ${a.codec} | ${a.lang}${title}${defaultTag}</option>`;
    })
    .join("");

  const defaultAudio = audioTracks.find((x) => x.dispositionDefault) || audioTracks[0];
  if (defaultAudio) trackSelect.value = String(defaultAudio.index);
  applySubtitleList(subtitleTracks);

  appendLog(`probe ok: audio=${audioTracks.length}, subtitle=${subtitleTracks.length}`);
  const vCodec = String(data.video?.[0]?.codec || "").toLowerCase();
  if (vCodec === "hevc" || vCodec === "h265") {
    appendLog("warning: video codec HEVC may fail on hls.js/MSE in Chrome/Edge");
  }
}

// ── core playback flow ────────────────────────────────────

async function startAndPlay(keepTime: boolean): Promise<void> {
  const p = ensurePath();
  const oldTime = keepTime ? player.currentTime : 0;
  const selected = Number(trackSelect.value || "0");
  const subtitleIndex = selectedSubtitleIndex;

  await stopSession();
  appendLog("正在启动转码...");

  const result = await requestJson<StartResult>(`${helperBase()}/api/session/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: p, audioIndex: selected, subtitleIndex }),
  });

  currentSessionId = result.sessionId;
  applySubtitleList(result.subtitles || []);
  appendLog(
    `session: ${result.sessionId} | audio=${result.selectedAudio.index} ` +
    `| transcode=${result.transcodeAudio} | ${Math.floor(result.durationSec)}s ` +
    `| ${result.totalSegments} segs`
  );

  // Show progress bar
  showTranscodeProgress(true);

  // Start playback immediately — the server-generated VOD m3u8 contains all
  // segments from the start.  hls.js will show the full duration/seek bar.
  // When it requests a segment that isn't ready yet, the server blocks the
  // HTTP response until the segment is transcoded (or spawns an on-demand worker).
  appendLog("加载 VOD 播放列表...");
  playHls(result.hlsUrl);

  try {
    await player.play();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog(`play rejected: ${msg}`);
  }

  // Seek to saved position if switching tracks
  if (keepTime && Number.isFinite(oldTime) && oldTime > 0) {
    const seek = () => {
      player.currentTime = oldTime;
      void player.play().catch(() => undefined);
      player.removeEventListener("loadedmetadata", seek);
    };
    player.addEventListener("loadedmetadata", seek);
  }

  if (result.selectedSubtitle?.index !== undefined && result.selectedSubtitle.index !== null) {
    setSubtitleMode(result.selectedSubtitle.index);
  } else if (selectedSubtitleIndex !== null) {
    setSubtitleMode(selectedSubtitleIndex);
  } else {
    clearActiveSubtitleTrack();
  }

  // Background: monitor transcode progress until fully done
  startTranscodeMonitor(result.sessionId);
}

function startTranscodeMonitor(sessionId: string): void {
  if (transcodeMonitorTimer) clearInterval(transcodeMonitorTimer);

  transcodeMonitorTimer = setInterval(async () => {
    if (currentSessionId !== sessionId) {
      clearInterval(transcodeMonitorTimer!);
      transcodeMonitorTimer = null;
      return;
    }
    try {
      const s = await requestJson<SessionStatus>(
        `${helperBase()}/api/session/status?sessionId=${encodeURIComponent(sessionId)}`
      );
      updateTranscodeUI(s);
      if (s.ready) {
        appendLog("转码完成，可自由拖拽整个时间轴");
        clearInterval(transcodeMonitorTimer!);
        transcodeMonitorTimer = null;
      }
    } catch {
      clearInterval(transcodeMonitorTimer!);
      transcodeMonitorTimer = null;
    }
  }, 3000);
}

// ── event wiring ──────────────────────────────────────────

healthBtn.addEventListener("click", () => {
  void requestJson(`${helperBase()}/api/health`)
    .then(() => appendLog("helper health ok"))
    .catch((err) => appendLog(`health error: ${String(err)}`));
});

openHelperBtn.addEventListener("click", () => {
  window.open(`${helperBase()}/`, "_blank", "noopener,noreferrer");
});

pickFileBtn.addEventListener("click", () => {
  void requestJson<{ path: string }>(`${helperBase()}/api/fs/pick`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
    .then((r) => {
      filePathInput.value = r.path;
      appendLog(`picked: ${r.path}`);
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      appendLog(`pick file error: ${msg}`);
      alert(msg);
    });
});

probeBtn.addEventListener("click", () => {
  void probe().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog(`probe error: ${msg}`);
    alert(msg);
  });
});

startPlayBtn.addEventListener("click", () => {
  void startAndPlay(false).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog(`start/play error: ${msg}`);
    alert(msg);
  });
});

switchTrackBtn.addEventListener("click", () => {
  void startAndPlay(true).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog(`switch track error: ${msg}`);
    alert(msg);
  });
});

subtitleSelect.addEventListener("change", () => {
  const raw = subtitleSelect.value;
  selectedSubtitleIndex = raw ? Number(raw) : null;
});

switchSubtitleBtn.addEventListener("click", () => {
  if (!currentSessionId) {
    appendLog("请先启动播放会话");
    return;
  }
  setSubtitleMode(selectedSubtitleIndex);
});

disableSubtitleBtn.addEventListener("click", () => {
  setSubtitleMode(null);
});

stopSessionBtn.addEventListener("click", () => {
  void stopSession();
});

window.addEventListener("beforeunload", () => {
  void stopSession();
  destroyHls();
});

player.addEventListener("error", () => {
  appendLog(`video error: code=${player.error?.code ?? "unknown"}`);
});
player.addEventListener("playing", () => appendLog("video: playing"));
player.addEventListener("waiting", () => appendLog("video: waiting (buffering/on-demand transcode)"));
player.addEventListener("stalled", () => appendLog("video: stalled"));
