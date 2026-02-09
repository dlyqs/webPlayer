# MKV Multi Audio Demo

这个仓库现在包含两套 demo：

1. **浏览器纯前端版（原有）**：`index.html`
2. **本地 helper + HLS 版（新增）**：`helper-demo.html`

## A. 纯前端版（原有）

```bash
npm install
npm run dev
```

访问 `http://localhost:5173/`。

说明：适合验证链路，不适合大文件全片处理。

## B. 本地 helper + HLS 版（新增，推荐）

### 1) 启动 helper

先确认系统安装了 `ffmpeg` 和 `ffprobe`：

```bash
ffmpeg -version
ffprobe -version
```

启动 helper：

```bash
npm run helper:start
```

默认地址：`http://127.0.0.1:8848`

### 2) 启动网页

```bash
npm run dev
```

访问：`http://localhost:5173/helper-demo.html`

### 3) 使用流程

1. `Helper 地址` 保持 `http://127.0.0.1:8848`
2. 点击 `打开 Helper 页面`，在 helper 页面浏览目录并复制媒体绝对路径
3. 回到 `helper-demo.html` 粘贴路径并点击 `读取轨道`
4. 选择音轨后点击 `启动并播放`
5. 切轨点击 `切轨（保留时间）`

## 新增文件

- `helper/server.mjs`: 本地 HTTP helper（probe/session/hls）
- `helper/README.md`: helper 使用说明
- `helper-demo.html`: 新 demo 页面入口
- `src/helper-demo.ts`: HLS 播放与切轨逻辑

## API（helper）

- `GET /api/probe?path=/abs/path/video.mkv`
- `POST /api/session/start` body: `{ "path": "...", "audioIndex": 1 }`
- `GET /api/session/status?sessionId=...`（含 `progress/durationSec/processedSec`）
- `POST /api/session/stop` body: `{ "sessionId": "..." }`
- `GET /hls/<sessionId>/index.m3u8`
