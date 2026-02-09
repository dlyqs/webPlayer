# Local Helper (No Cloud Backend)

本地 helper 使用系统 `ffprobe`/`ffmpeg`，提供本地 HTTP API 给网页播放器调用。

## 能力

- `GET /api/probe?path=...` 读取轨道信息
- `POST /api/session/start` 启动一个 HLS session（fMP4）
- `GET /api/session/status?sessionId=...` 查询 session 进度与当前覆盖时间范围
- `POST /api/session/stop` 停止 session 并清理临时目录
- `GET /hls/<sessionId>/index.m3u8` 以及分片
- `GET /api/fs/list?dir=...` 浏览目录（helper 自带文件浏览页面）
- `POST /api/fs/pick` 打开系统文件选择器并返回绝对路径（macOS）

## 启动

先确认系统有命令：

```bash
ffmpeg -version
ffprobe -version
```

macOS（Homebrew）可直接安装：

```bash
brew install ffmpeg
```

启动 helper：

```bash
cd helper
npm start
```

默认监听：`http://127.0.0.1:8848`

## 环境变量

- `HELPER_HOST` 默认 `127.0.0.1`
- `HELPER_PORT` 默认 `8848`
- `HELPER_CORS_ORIGIN` 默认 `*`
- `SESSION_TTL_MS` 默认 `1800000`（30 分钟）
- `HELPER_FFMPEG_BIN` 默认 `ffmpeg`
- `HELPER_FFPROBE_BIN` 默认 `ffprobe`

如果 `ffmpeg` 已安装但不在 PATH，可指定绝对路径：

```bash
HELPER_FFMPEG_BIN=/opt/homebrew/bin/ffmpeg \
HELPER_FFPROBE_BIN=/opt/homebrew/bin/ffprobe \
npm start
```

## 说明

- 不会把原视频整文件读进内存，ffmpeg 直接读本地路径。
- 音轨为 `EAC3/AC3/DTS/TrueHD/FLAC/PCM` 等时会自动转为 AAC；视频保持 copy。
- 每个 session 输出目录在 `helper/tmp/<sessionId>/`。
- 当前模式为严格 VOD：`start` 会等待完整 `ENDLIST`，播放时是非直播、可 seek、连续播放。
