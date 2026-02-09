import http from "node:http";
import { spawn } from "node:child_process";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.HELPER_PORT || 8848);
const HOST = process.env.HELPER_HOST || "127.0.0.1";
const CORS_ORIGIN = process.env.HELPER_CORS_ORIGIN || "*";
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS || 30 * 60 * 1000);
const TMP_ROOT = path.join(__dirname, "tmp");
const FFMPEG_BIN = process.env.HELPER_FFMPEG_BIN || "ffmpeg";
const FFPROBE_BIN = process.env.HELPER_FFPROBE_BIN || "ffprobe";

// ── tunables ──────────────────────────────────────────────
const SEG_DURATION = 2; // target HLS segment length (seconds)
const MAX_WORKERS = 4; // max concurrent FFmpeg workers per session
const SEGMENT_WAIT_MS = 30_000; // max wait for a single segment (ms)
// Strict sync mode: when seeking into unbuffered range, wait for the primary
// linear worker instead of serving on-demand worker segments from another timeline.
const STRICT_SYNC_SEEK = process.env.STRICT_SYNC_SEEK !== "0";
// If requested segment is far away from current worker progress, reprioritize
// by restarting the active linear worker from the requested segment.
const SEEK_REPRIORITIZE_GAP = Math.max(
  1,
  Number.parseInt(process.env.SEEK_REPRIORITIZE_GAP || "12", 10) || 12
);
const SEEK_REPRIORITIZE_COOLDOWN_MS = Math.max(
  0,
  Number.parseInt(process.env.SEEK_REPRIORITIZE_COOLDOWN_MS || "800", 10) || 800
);

const sessions = new Map();

const UNSAFE_AUDIO_CODECS = new Set([
  "eac3", "ac3", "dts", "truehd", "flac",
  "pcm_s16le", "pcm_s24le", "pcm_s32le",
]);

// ── low-level helpers ─────────────────────────────────────

function sendJson(res, code, payload) {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": CORS_ORIGIN,
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  });
  res.end(JSON.stringify(payload));
}

function sendText(res, code, text, contentType = "text/plain; charset=utf-8") {
  res.writeHead(code, {
    "Content-Type": contentType,
    "Access-Control-Allow-Origin": CORS_ORIGIN,
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// ── ffprobe / mapping ─────────────────────────────────────

function runProbe(filePath) {
  return new Promise((resolve, reject) => {
    const args = ["-v", "error", "-show_streams", "-show_format", "-print_format", "json", filePath];
    const p = spawn(FFPROBE_BIN, args);
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d.toString()));
    p.stderr.on("data", (d) => (err += d.toString()));
    p.on("close", (code) => {
      if (code !== 0) return reject(new Error(err || `ffprobe exit ${code}`));
      try { resolve(JSON.parse(out)); }
      catch (e) { reject(new Error(`invalid ffprobe json: ${e}`)); }
    });
    p.on("error", (e) => reject(new Error(`ffprobe spawn error: ${e.message}`)));
  });
}

function mapProbeResult(json) {
  const streams = Array.isArray(json.streams) ? json.streams : [];
  const video = [];
  const audio = [];
  const subtitle = [];
  for (const s of streams) {
    const item = {
      index: s.index,
      codec: s.codec_name || "unknown",
      lang: s.tags?.language || "und",
      title: s.tags?.title || "",
      channels: s.channels || 0,
      dispositionDefault: s.disposition?.default || 0,
    };
    if (s.codec_type === "video") video.push(item);
    if (s.codec_type === "audio") audio.push(item);
    if (s.codec_type === "subtitle") subtitle.push(item);
  }
  return { video, audio, subtitle };
}

function toSecFromFfmpegTime(v) {
  if (!v || typeof v !== "string") return 0;
  const m = v.trim().match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function pickAudioStream(audioTracks, requested) {
  if (Number.isInteger(requested)) {
    const hit = audioTracks.find((t) => t.index === requested);
    if (hit) return hit;
  }
  return audioTracks.find((t) => t.dispositionDefault === 1) || audioTracks[0] || null;
}

function subtitleFileName(index) {
  return `sub_${index}.vtt`;
}

function subtitleFilePath(outDir, index) {
  return path.join(outDir, subtitleFileName(index));
}

function subtitleCodecSupported(codec) {
  const c = String(codec || "").toLowerCase();
  if (!c) return true;
  // Image-based subtitles are not exported in this demo route.
  if (/pgs|hdmv|dvd_subtitle|xsub|dvb_subtitle|vobsub/.test(c)) return false;
  // For everything else, try export first; ffmpeg failure will be returned to client.
  return true;
}

function pickSubtitleStream(subtitleTracks, requested) {
  if (!Array.isArray(subtitleTracks) || !subtitleTracks.length) return null;
  if (requested === null) return null;
  if (Number.isInteger(requested)) {
    const hit = subtitleTracks.find((t) => t.index === requested);
    if (hit) return hit;
  }
  return subtitleTracks.find((t) => t.dispositionDefault === 1) || subtitleTracks[0] || null;
}

function runFfmpeg(args, label) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG_BIN, args);
    let err = "";
    p.stderr.on("data", (d) => {
      err += d.toString();
      if (err.length > 8000) err = err.slice(-8000);
    });
    p.on("error", (e) => reject(new Error(`${label} spawn error: ${e.message}`)));
    p.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(err.trim() || `${label} exit ${code}`));
        return;
      }
      resolve();
    });
  });
}

function srtToVtt(srtText) {
  const body = srtText
    .replace(/\r+/g, "")
    .replace(/^\s+|\s+$/g, "")
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  return `WEBVTT\n\n${body}\n`;
}

async function transcodeSubtitleToVtt(inputPath, outPath, subtitleIndex) {
  const directArgs = [
    "-hide_banner", "-loglevel", "warning", "-y",
    "-i", inputPath,
    "-map", `0:${subtitleIndex}`,
    "-c:s", "webvtt",
    "-f", "webvtt",
    outPath,
  ];
  try {
    await runFfmpeg(directArgs, "subtitle ffmpeg");
    return;
  } catch {
    const srtPath = `${outPath}.tmp.srt`;
    const fallbackArgs = [
      "-hide_banner", "-loglevel", "warning", "-y",
      "-i", inputPath,
      "-map", `0:${subtitleIndex}`,
      "-c:s", "copy",
      "-f", "srt",
      srtPath,
    ];
    try {
      await runFfmpeg(fallbackArgs, "subtitle fallback ffmpeg");
      const srt = await readFile(srtPath, "utf8");
      await writeFile(outPath, srtToVtt(srt), "utf8");
    } finally {
      await rm(srtPath, { force: true }).catch(() => {});
    }
  }
}

async function ensureSubtitle(session, subtitleIndex) {
  const track = session.subtitleByIndex.get(subtitleIndex);
  if (!track) return { ok: false, error: "subtitle stream not found in this session" };
  if (!subtitleCodecSupported(track.codec)) {
    return { ok: false, error: `subtitle codec not supported: ${track.codec}` };
  }

  const outPath = subtitleFilePath(session.outDir, subtitleIndex);
  if (existsSync(outPath)) return { ok: true, path: outPath };

  const running = session.subtitleTasks.get(subtitleIndex);
  if (running) return running;

  const task = transcodeSubtitleToVtt(session.inputPath, outPath, subtitleIndex)
    .then(() => ({ ok: true, path: outPath }))
    .catch((e) => {
      rm(outPath, { force: true }).catch(() => {});
      return { ok: false, error: String(e.message || e) };
    })
    .finally(() => {
      session.subtitleTasks.delete(subtitleIndex);
    });
  session.subtitleTasks.set(subtitleIndex, task);
  return task;
}

async function prewarmSubtitles(session) {
  const supported = session.subtitles.filter((s) => subtitleCodecSupported(s.codec));
  if (!supported.length) return;
  const selectedIdx = session.selectedSubtitleIndex;
  supported.sort((a, b) => {
    if (a.index === selectedIdx) return -1;
    if (b.index === selectedIdx) return 1;
    return a.index - b.index;
  });
  for (const sub of supported) {
    if (!sessions.has(session.id)) break;
    const out = await ensureSubtitle(session, sub.index);
    if (!out.ok) {
      console.warn(
        `subtitle prewarm failed session=${session.id} s:${sub.index} ${out.error || "unknown"}`
      );
    }
  }
}

// ── segment helpers ───────────────────────────────────────

function segFile(idx) {
  return `seg${String(idx).padStart(5, "0")}.m4s`;
}

function segFilePath(outDir, idx) {
  return path.join(outDir, segFile(idx));
}

/** Parse an FFmpeg-generated worker m3u8 → [{idx, dur}] */
function parseWorkerM3u8(content) {
  const entries = [];
  const lines = content.split("\n");
  let dur = SEG_DURATION;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("#EXTINF:")) {
      dur = parseFloat(line.slice(8)) || SEG_DURATION;
    } else if (line.endsWith(".m4s") && !line.startsWith("#")) {
      const m = line.match(/seg(\d+)\.m4s/);
      if (m) entries.push({ idx: parseInt(m[1], 10), dur });
      dur = SEG_DURATION;
    }
  }
  return entries;
}

/**
 * Build a complete VOD m3u8 with known total duration.
 * – Uses actual durations from worker m3u8 files where available.
 * – Estimates remaining segment durations so total ≈ durationSec.
 */
function generateVodPlaylist(session) {
  // Collect actual durations from all worker playlists
  const actualDurs = new Map();
  for (const w of session.workers) {
    if (!existsSync(w.m3u8Path)) continue;
    try {
      for (const e of parseWorkerM3u8(readFileSync(w.m3u8Path, "utf8"))) {
        if (!actualDurs.has(e.idx)) actualDurs.set(e.idx, e.dur);
      }
    } catch {}
  }

  let actualSum = 0;
  let estCount = 0;
  const durs = new Array(session.totalSegments);
  for (let i = 0; i < session.totalSegments; i++) {
    if (actualDurs.has(i)) {
      durs[i] = actualDurs.get(i);
      actualSum += durs[i];
    } else {
      durs[i] = null;
      estCount++;
    }
  }

  // Distribute remaining duration evenly across unresolved segments
  const remaining = Math.max(0, session.durationSec - actualSum);
  const estPer = estCount > 0 ? remaining / estCount : SEG_DURATION;
  for (let i = 0; i < durs.length; i++) {
    if (durs[i] === null) durs[i] = Math.max(0.1, estPer);
  }

  const maxDur = Math.ceil(Math.max(...durs, SEG_DURATION));
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-TARGETDURATION:${maxDur}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    `#EXT-X-MAP:URI="init.mp4"`,
  ];
  for (let i = 0; i < session.totalSegments; i++) {
    lines.push(`#EXTINF:${durs[i].toFixed(6)},`);
    lines.push(segFile(i));
  }
  lines.push("#EXT-X-ENDLIST");
  return lines.join("\n") + "\n";
}

// ── worker (FFmpeg process) management ────────────────────

function startWorker(session, startIdx, label, endIdxExclusive = session.totalSegments) {
  const wid = label || `w${startIdx}`;
  const seekSec = startIdx * SEG_DURATION;
  const m3u8Path = path.join(session.outDir, `worker_${wid}.m3u8`);
  const initFile = "init.mp4";

  const args = [
    "-hide_banner", "-loglevel", "warning",
    "-progress", "pipe:2", "-nostats",
  ];
  args.push(
    "-fflags", "+genpts",
    "-i", session.inputPath,
  );
  // Accurate seek for better A/V alignment. This is slower than input-seek,
  // but avoids timeline drift at segment boundaries after large seeks.
  if (startIdx > 0) {
    args.push("-ss", String(seekSec));
  }
  if (Number.isFinite(endIdxExclusive) && endIdxExclusive > startIdx) {
    const dur = (endIdxExclusive - startIdx) * SEG_DURATION;
    args.push("-t", String(dur));
  }
  args.push(
    "-map", "0:v:0",
    "-map", `0:${session.audioIndex}`,
    "-c:v", "copy",
    ...(session.transcodeAudio
      ? ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]
      : ["-c:a", "copy"]),
    "-avoid_negative_ts", "make_zero",
    "-f", "hls",
    "-hls_time", String(SEG_DURATION),
    "-hls_list_size", "0",
    "-hls_segment_type", "fmp4",
    "-hls_fmp4_init_filename", initFile,
    "-hls_flags", "independent_segments+temp_file",
    "-start_number", String(startIdx),
    "-hls_segment_filename", path.join(session.outDir, "seg%05d.m4s"),
    m3u8Path,
  );

  const proc = spawn(FFMPEG_BIN, args, { stdio: ["ignore", "ignore", "pipe"] });

  const w = {
    id: wid,
    proc,
    startIdx,
    endIdxExclusive,
    currentIdx: Math.max(0, startIdx - 1),
    m3u8Path,
    exitCode: null,
    stderr: "",
  };

  let buf = "";
  proc.stderr.on("data", (d) => {
    const chunk = d.toString();
    w.stderr += chunk;
    if (w.stderr.length > 8000) w.stderr = w.stderr.slice(-8000);
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      let sec = 0;
      if (line.startsWith("out_time=")) {
        sec = toSecFromFfmpegTime(line.slice(9));
      } else if (line.startsWith("out_time_ms=")) {
        const ms = Number(line.slice(12)) || 0;
        if (ms > 0) sec = ms / 1_000_000;
      }
      if (sec > 0) {
        // out_time is relative to this worker's seek start.
        const estIdx = Math.floor((sec + seekSec) / SEG_DURATION);
        const bounded = Math.min(estIdx, endIdxExclusive - 1);
        if (bounded > w.currentIdx) w.currentIdx = bounded;
      }
    }
  });

  proc.on("exit", (code) => {
    w.exitCode = code;
    if (session.activeWorkerId === w.id) {
      session.activeWorkerId = null;
    }
    maybeStartBackfillWorker(session);
  });

  session.workers.push(w);
  return w;
}

function killWorker(w) {
  if (w.proc && !w.proc.killed) {
    try { w.proc.kill("SIGTERM"); } catch {}
  }
  w.exitCode = w.exitCode ?? -1;
}

/** Kill on-demand workers whose range is now fully covered by existing segments. */
function pruneWorkers(session) {
  // No-op in single-active-worker scheduling mode.
  return session;
}

/** Find a running worker that will produce segIdx soon. */
function findWorkerFor(session, segIdx) {
  const w = primaryWorker(session);
  if (!w) return null;
  if (segIdx < w.startIdx || segIdx >= w.endIdxExclusive) return null;
  return w;
}

/** Wait for a file to appear on disk. */
async function waitForFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return existsSync(filePath);
}

function primaryWorker(session) {
  const id = session.activeWorkerId;
  if (id) {
    const current = session.workers.find((w) => w.id === id && w.exitCode === null);
    if (current) return current;
  }
  const fallback = session.workers.find((w) => w.id === "primary" && w.exitCode === null);
  return fallback || null;
}

function replaceActiveWorker(session, startIdx, endIdxExclusive) {
  const current = primaryWorker(session);
  if (
    current &&
    current.startIdx === startIdx &&
    current.endIdxExclusive === endIdxExclusive &&
    current.exitCode === null
  ) {
    return current;
  }

  if (current && current.exitCode === null) killWorker(current);
  const wid = `active_${Date.now()}_${startIdx}`;
  const next = startWorker(session, startIdx, wid, endIdxExclusive);
  session.activeWorkerId = next.id;
  session.lastReprioritizeAt = Date.now();
  session.ready = false;
  return next;
}

function canReprioritizeNow(session) {
  return Date.now() - (session.lastReprioritizeAt || 0) >= SEEK_REPRIORITIZE_COOLDOWN_MS;
}

function segmentExists(session, idx) {
  return existsSync(segFilePath(session.outDir, idx));
}

function findFirstMissingIdx(session, from = 0, to = session.totalSegments) {
  for (let i = Math.max(0, from); i < Math.min(to, session.totalSegments); i++) {
    if (!segmentExists(session, i)) return i;
  }
  return -1;
}

function findNextExistingIdx(session, from = 0) {
  for (let i = Math.max(0, from); i < session.totalSegments; i++) {
    if (segmentExists(session, i)) return i;
  }
  return -1;
}

function pickRangeForStart(session, startIdx) {
  const nextExisting = findNextExistingIdx(session, startIdx + 1);
  const endIdxExclusive = nextExisting === -1 ? session.totalSegments : nextExisting;
  return {
    startIdx,
    endIdxExclusive: Math.max(startIdx + 1, endIdxExclusive),
  };
}

function maybeStartBackfillWorker(session) {
  if (primaryWorker(session)) return null;
  const miss = findFirstMissingIdx(session, 0, session.totalSegments);
  if (miss < 0) {
    session.ready = true;
    session.progress = 1;
    return null;
  }
  const r = pickRangeForStart(session, miss);
  return replaceActiveWorker(session, r.startIdx, r.endIdxExclusive);
}

function computeStrictWaitMs(session, segIdx) {
  const p = primaryWorker(session);
  if (!p) return SEGMENT_WAIT_MS;
  // Rough ETA based on segment distance and configured segment duration.
  const aheadSegs = Math.max(0, segIdx - p.currentIdx);
  const etaMs = aheadSegs * SEG_DURATION * 1000;
  return Math.max(SEGMENT_WAIT_MS, etaMs + 8_000);
}

/**
 * Ensure segIdx is available. Returns true if the segment file is ready.
 * May block while waiting for a worker to produce it, or may spawn
 * a new on-demand worker if no existing worker covers the range.
 */
async function ensureSegment(session, segIdx) {
  const sp = segFilePath(session.outDir, segIdx);
  if (existsSync(sp)) return true;

  let p = primaryWorker(session);
  if (!p || p.exitCode !== null) {
    const r = pickRangeForStart(session, segIdx);
    p = replaceActiveWorker(session, r.startIdx, r.endIdxExclusive);
  }

  // Adaptive reprioritization: keep linear behavior for near-future requests,
  // jump worker start for far seeks.
  const inCurrentRange = segIdx >= p.startIdx && segIdx < p.endIdxExclusive;
  const farAhead =
    segIdx > p.currentIdx + SEEK_REPRIORITIZE_GAP &&
    segIdx > p.startIdx + SEEK_REPRIORITIZE_GAP * 2;
  if (!inCurrentRange || (farAhead && canReprioritizeNow(session))) {
    const r = pickRangeForStart(session, segIdx);
    p = replaceActiveWorker(session, r.startIdx, r.endIdxExclusive);
  }

  if (STRICT_SYNC_SEEK) {
    const ok = await waitForFile(sp, computeStrictWaitMs(session, segIdx));
    if (ok) {
      const miss = findFirstMissingIdx(session);
      if (miss < 0) {
        session.ready = true;
        session.progress = 1;
      }
    }
    return ok;
  }

  // Is any active worker going to produce this soon?
  let w = findWorkerFor(session, segIdx);

  if (!w) {
    // Need an on-demand worker for this range
    const active = session.workers.filter((x) => {
      if (x.exitCode !== null) return false;
      if (session.activeWorkerId) return x.id !== session.activeWorkerId;
      return x.id !== "primary";
    });
    if (active.length >= MAX_WORKERS - 1) {
      // Evict the farthest on-demand worker
      active.sort(
        (a, b) => Math.abs(a.currentIdx - segIdx) - Math.abs(b.currentIdx - segIdx)
      );
      killWorker(active[active.length - 1]);
    }
    w = startWorker(session, segIdx, `od${segIdx}`);
  }

  return await waitForFile(sp, SEGMENT_WAIT_MS);
}

// ── session lifecycle ─────────────────────────────────────

function stopSession(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return;
  for (const w of s.workers) killWorker(w);
  sessions.delete(sessionId);
  rm(s.outDir, { recursive: true, force: true }).catch(() => {});
}

async function startSession(inputPath, audioIndex, subtitleIndex) {
  const probeRaw = await runProbe(inputPath);
  const probe = mapProbeResult(probeRaw);
  const durationSec = Number(probeRaw?.format?.duration || 0) || 0;

  if (!probe.video.length) throw new Error("no video stream found");
  if (!probe.audio.length) throw new Error("no audio stream found");

  const audio = pickAudioStream(probe.audio, audioIndex);
  if (!audio) throw new Error("audio track not found");
  const selectedSubtitle = pickSubtitleStream(probe.subtitle, subtitleIndex);

  const transcodeAudio = UNSAFE_AUDIO_CODECS.has((audio.codec || "").toLowerCase());
  const sessionId = crypto.randomUUID();
  const outDir = path.join(TMP_ROOT, sessionId);
  await mkdir(outDir, { recursive: true });

  const totalSegments = Math.max(1, Math.ceil(durationSec / SEG_DURATION));

  const session = {
    id: sessionId,
    inputPath,
    outDir,
    createdAt: Date.now(),
    lastAccessAt: Date.now(),
    audioIndex: audio.index,
    audioCodec: audio.codec,
    subtitles: probe.subtitle,
    subtitleByIndex: new Map(probe.subtitle.map((s) => [s.index, s])),
    subtitleTasks: new Map(),
    selectedSubtitleIndex: selectedSubtitle?.index ?? null,
    transcodeAudio,
    durationSec,
    totalSegments,
    workers: [],
    activeWorkerId: null,
    lastReprioritizeAt: 0,
    ready: false,
    progress: 0,
  };

  sessions.set(sessionId, session);

  // Primary worker — transcodes linearly from the beginning
  const w = startWorker(session, 0, "primary");
  session.activeWorkerId = w.id;
  void prewarmSubtitles(session).catch(() => {});

  const subtitles = probe.subtitle.map((s) => ({
    ...s,
    supported: subtitleCodecSupported(s.codec),
    url: `http://${HOST}:${PORT}/hls/${sessionId}/${subtitleFileName(s.index)}`,
  }));

  return {
    sessionId,
    hlsUrl: `http://${HOST}:${PORT}/hls/${sessionId}/index.m3u8`,
    selectedAudio: audio,
    subtitles,
    selectedSubtitle: selectedSubtitle
      ? subtitles.find((s) => s.index === selectedSubtitle.index) ?? null
      : null,
    transcodeAudio,
    durationSec,
    totalSegments,
  };
}

/** Compute progress snapshot for status API. */
function sessionProgress(s) {
  let readyCount = 0;
  for (let i = 0; i < s.totalSegments; i++) {
    if (segmentExists(s, i)) readyCount++;
  }
  if (readyCount >= s.totalSegments) {
    s.ready = true;
    s.progress = 1;
  }
  const coveredSec = Math.min(readyCount * SEG_DURATION, s.durationSec);
  const progress = s.ready ? 1 : s.totalSegments > 0 ? Math.min(0.999, readyCount / s.totalSegments) : 0;
  const processedSec = coveredSec;
  return { processedSec, progress };
}

// ── file browser ──────────────────────────────────────────

async function listDir(dir) {
  const abs = path.resolve(dir);
  const st = await stat(abs);
  if (!st.isDirectory()) throw new Error("not a directory");
  const names = await readdir(abs);
  const rows = [];
  for (const name of names) {
    const full = path.join(abs, name);
    try {
      const s = await stat(full);
      rows.push({ name, path: full, isDir: s.isDirectory() });
    } catch {}
  }
  rows.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  return rows;
}

function getMimeByPath(p) {
  if (p.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (p.endsWith(".m4s")) return "video/iso.segment";
  if (p.endsWith(".mp4")) return "video/mp4";
  return "application/octet-stream";
}

function pickFileViaDialog() {
  return new Promise((resolve, reject) => {
    if (process.platform !== "darwin") {
      reject(new Error("file picker currently implemented for macOS only"));
      return;
    }
    const script = 'set p to POSIX path of (choose file with prompt "Select media file")\nreturn p';
    const p = spawn("osascript", ["-e", script]);
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d.toString()));
    p.stderr.on("data", (d) => (err += d.toString()));
    p.on("error", (e) => reject(new Error(`osascript error: ${e.message}`)));
    p.on("close", (code) => {
      if (code !== 0) { reject(new Error(err.trim() || "file picker cancelled")); return; }
      const filePath = out.trim();
      if (!filePath) { reject(new Error("no file selected")); return; }
      resolve(filePath);
    });
  });
}

function helperPageHtml() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Local Helper</title>
<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:24px auto;padding:0 12px}input,button{font:inherit}pre{background:#111;color:#dfe;padding:10px;border-radius:8px;max-height:260px;overflow:auto}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}table{width:100%;border-collapse:collapse}td,th{padding:6px;border-bottom:1px solid #ddd}</style></head>
<body>
<h1>Local MKV Helper</h1>
<p>浏览目录并复制绝对路径到网页播放器使用。</p>
<div class="row"><input id="dir" style="width:520px" value="${os.homedir()}"/><button id="list">列目录</button></div>
<table><thead><tr><th>类型</th><th>名称</th><th>操作</th></tr></thead><tbody id="rows"></tbody></table>
<h3>日志</h3><pre id="log">ready</pre>
<script>
const dir=document.getElementById('dir');const rows=document.getElementById('rows');const log=document.getElementById('log');
const mediaExt=/\\.(mkv|mp4|webm|m4v|mov)$/i;
function line(t){log.textContent+='\\n'+t;log.scrollTop=log.scrollHeight}
async function refresh(){const u='/api/fs/list?dir='+encodeURIComponent(dir.value);const r=await fetch(u);const j=await r.json();if(!r.ok){line('error: '+JSON.stringify(j));return}rows.innerHTML='';for(const it of j.items){const tr=document.createElement('tr');tr.innerHTML='<td>'+(it.isDir?'DIR':'FILE')+'</td><td>'+it.name+'</td><td></td>';const td=tr.children[2];if(it.isDir){const b=document.createElement('button');b.textContent='进入';b.onclick=()=>{dir.value=it.path;refresh()};td.appendChild(b)}else if(mediaExt.test(it.name)){const b=document.createElement('button');b.textContent='复制路径';b.onclick=async()=>{await navigator.clipboard.writeText(it.path);line('copied: '+it.path)};td.appendChild(b)}rows.appendChild(tr)}}
list.onclick=refresh;refresh();
</script></body></html>`;
}

// ── request handler ───────────────────────────────────────

async function handleApi(req, res, url) {
  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": CORS_ORIGIN,
      "Access-Control-Allow-Headers": "content-type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    });
    res.end();
    return;
  }

  // Helper landing page
  if (req.method === "GET" && url.pathname === "/") {
    sendText(res, 200, helperPageHtml(), "text/html; charset=utf-8");
    return;
  }

  // Health check
  if (req.method === "GET" && url.pathname === "/api/health") {
    sendJson(res, 200, { ok: true, host: HOST, port: PORT, sessions: sessions.size });
    return;
  }

  // File browser
  if (req.method === "GET" && url.pathname === "/api/fs/list") {
    try {
      const dir = url.searchParams.get("dir") || os.homedir();
      const items = await listDir(dir);
      sendJson(res, 200, { dir: path.resolve(dir), items });
    } catch (e) { sendJson(res, 400, { error: String(e.message || e) }); }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/fs/pick") {
    try {
      const filePath = await pickFileViaDialog();
      sendJson(res, 200, { path: filePath });
    } catch (e) { sendJson(res, 500, { error: String(e.message || e) }); }
    return;
  }

  // Probe
  if (req.method === "GET" && url.pathname === "/api/probe") {
    try {
      const p = url.searchParams.get("path") || "";
      if (!p) return sendJson(res, 400, { error: "path is required" });
      if (!existsSync(p)) return sendJson(res, 404, { error: "file not found" });
      const probe = mapProbeResult(await runProbe(p));
      sendJson(res, 200, probe);
    } catch (e) { sendJson(res, 500, { error: String(e.message || e) }); }
    return;
  }

  // ── session APIs ────────────────────────────────────────

  if (req.method === "GET" && url.pathname === "/api/session/list") {
    const list = [...sessions.values()].map((s) => {
      const { processedSec, progress } = sessionProgress(s);
      return {
        sessionId: s.id, inputPath: s.inputPath,
        createdAt: s.createdAt, lastAccessAt: s.lastAccessAt,
        audioIndex: s.audioIndex, audioCodec: s.audioCodec,
        transcodeAudio: s.transcodeAudio,
        ready: s.ready, durationSec: s.durationSec,
        totalSegments: s.totalSegments,
        processedSec, progress,
      };
    });
    sendJson(res, 200, { items: list });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/session/status") {
    const id = String(url.searchParams.get("sessionId") || "").trim();
    if (!id) return sendJson(res, 400, { error: "sessionId is required" });
    const s = sessions.get(id);
    if (!s) return sendJson(res, 404, { error: "session not found" });
    const { processedSec, progress } = sessionProgress(s);
    sendJson(res, 200, {
      sessionId: s.id,
      ready: s.ready,
      durationSec: s.durationSec,
      totalSegments: s.totalSegments,
      processedSec,
      progress,
      workers: s.workers.map((w) => ({
        id: w.id, startIdx: w.startIdx,
        currentIdx: w.currentIdx, active: w.exitCode === null,
      })),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/session/start") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const p = String(body.path || "").trim();
      const audioIndex = Number.isInteger(body.audioIndex) ? body.audioIndex : undefined;
      const subtitleIndexRaw = body.subtitleIndex;
      const subtitleIndex =
        subtitleIndexRaw === null
          ? null
          : Number.isInteger(subtitleIndexRaw)
            ? subtitleIndexRaw
            : undefined;
      if (!p) return sendJson(res, 400, { error: "path is required" });
      if (!existsSync(p)) return sendJson(res, 404, { error: "file not found" });
      const s = await startSession(p, audioIndex, subtitleIndex);
      sendJson(res, 200, s);
    } catch (e) { sendJson(res, 500, { error: String(e.message || e) }); }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/session/stop") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const id = String(body.sessionId || "").trim();
      if (!id) return sendJson(res, 400, { error: "sessionId is required" });
      stopSession(id);
      sendJson(res, 200, { ok: true });
    } catch (e) { sendJson(res, 500, { error: String(e.message || e) }); }
    return;
  }

  // ── HLS serving (smart on-demand) ──────────────────────

  if (req.method === "GET" && url.pathname.startsWith("/hls/")) {
    const parts = url.pathname.split("/").filter(Boolean);
    const sessionId = parts[1] || "";
    const fileName = parts.slice(2).join("/");
    const session = sessions.get(sessionId);
    if (!session) return sendJson(res, 404, { error: "session not found" });
    session.lastAccessAt = Date.now();

    // Dynamic VOD playlist
    if (fileName === "index.m3u8") {
      const playlist = generateVodPlaylist(session);
      res.writeHead(200, {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Cache-Control": "no-cache",
        "Access-Control-Allow-Origin": CORS_ORIGIN,
      });
      res.end(playlist);
      return;
    }

    // Init segment (produced by primary worker)
    if (fileName === "init.mp4") {
      const initPath = path.join(session.outDir, "init.mp4");
      const ok = await waitForFile(initPath, SEGMENT_WAIT_MS);
      if (!ok) return sendJson(res, 504, { error: "init segment timeout" });
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Cache-Control": "public, max-age=86400, immutable",
        "Access-Control-Allow-Origin": CORS_ORIGIN,
      });
      createReadStream(initPath).pipe(res);
      return;
    }

    // Media segment — smart serve (block & on-demand transcode)
    const segMatch = fileName.match(/^seg(\d+)\.m4s$/);
    if (segMatch) {
      const segIdx = parseInt(segMatch[1], 10);
      if (segIdx < 0 || segIdx >= session.totalSegments) {
        return sendJson(res, 404, { error: "segment out of range" });
      }
      const ok = await ensureSegment(session, segIdx);
      if (!ok) return sendJson(res, 504, { error: "segment transcode timeout" });
      const sp = segFilePath(session.outDir, segIdx);
      res.writeHead(200, {
        "Content-Type": "video/iso.segment",
        "Cache-Control": "public, max-age=86400, immutable",
        "Access-Control-Allow-Origin": CORS_ORIGIN,
      });
      createReadStream(sp).pipe(res);
      return;
    }

    const subMatch = fileName.match(/^sub_(\d+)\.vtt$/);
    if (subMatch) {
      const subIdx = parseInt(subMatch[1], 10);
      const out = await ensureSubtitle(session, subIdx);
      if (!out.ok || !out.path) return sendJson(res, 404, { error: out.error || "subtitle not available" });
      if (!existsSync(out.path)) return sendJson(res, 404, { error: "subtitle file not found" });
      res.writeHead(200, {
        "Content-Type": "text/vtt; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
        "Access-Control-Allow-Origin": CORS_ORIGIN,
      });
      createReadStream(out.path).pipe(res);
      return;
    }

    return sendJson(res, 404, { error: "not found" });
  }

  sendJson(res, 404, { error: "not found" });
}

// ── bootstrap ─────────────────────────────────────────────

async function ensureTools() {
  const check = (cmd, label) =>
    new Promise((resolve, reject) => {
      const p = spawn(cmd, ["-version"]);
      p.on("error", () =>
        reject(new Error(`${label} not found (cmd: ${cmd}). Install ffmpeg, or set HELPER_${label.toUpperCase()}_BIN.`))
      );
      p.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error(`${label} not available (cmd: ${cmd})`))
      );
    });
  await check(FFMPEG_BIN, "ffmpeg");
  await check(FFPROBE_BIN, "ffprobe");
}

await mkdir(TMP_ROOT, { recursive: true });
await ensureTools();

// Session TTL cleanup
setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (now - s.lastAccessAt > SESSION_TTL_MS) stopSession(s.id);
  }
}, 60_000).unref();

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || `${HOST}:${PORT}`}`);
  handleApi(req, res, url).catch((e) => {
    sendJson(res, 500, { error: String(e.message || e) });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`helper listening on http://${HOST}:${PORT}`);
  console.log(`tmp root: ${TMP_ROOT}`);
});

process.on("SIGINT", () => {
  for (const s of [...sessions.keys()]) stopSession(s);
  process.exit(0);
});
