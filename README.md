<div align="center">
  <img src="assets/logo.svg" alt="Tripo Studio Logo" width="88" height="88" />
  <h1>Tripo Studio for Antigravity</h1>
  <p><strong>基于 Google Antigravity（反重力）的 Tripo 3D 原生可视化雕塑画廊插件</strong></p>
  <p>
    <img alt="Platform" src="https://img.shields.io/badge/Platform-Google%20Antigravity%20MCP%20App-c8ff2e?style=flat-square&labelColor=14171d" />
    <img alt="Engine" src="https://img.shields.io/badge/3D%20Engine-Tripo%203D%20(OAuth%20%2B%20API%20v3)-38bdf8?style=flat-square" />
    <img alt="Viewport" src="https://img.shields.io/badge/Viewport-Three.js%20PBR%20(CSP--Safe)-10b981?style=flat-square" />
    <img alt="Version" src="https://img.shields.io/badge/Version-1.1.0-64748b?style=flat-square" />
    <img alt="License" src="https://img.shields.io/badge/License-MIT-94a3b8?style=flat-square" />
  </p>
</div>

---

**Tripo Studio** 是一款严格遵循 **Google Antigravity（反重力）官方插件与 MCP App（SEP-1865 / `com.google.antigravity/ui`）规范** 开发的全局 **Tripo 3D** 创作插件。它以 **「曜黑雕塑画廊 · Sculptural Atelier」** 为设计语言，将 **Tripo Studio 官方 OAuth 通道 + Open Platform REST API v3 双通道多账号秒切**、**反重力对话 3D 制作需求全自动直出与实时看板同步**，以及 **CSP 穿透 Three.js 实时 PBR 棚拍视口** 原生嵌入 Antigravity 左侧插件列表与对话侧边栏。

---

## 核心功能亮点

### 1. 反重力双入口原生挂载 &「曜黑雕塑画廊」极简高质感界面
- **左侧全局列表 + 对话侧边栏双挂载**：同时注册 `global`（Antigravity **左侧插件列表全屏工作台**）与 `aux_pane`（对话右侧 **`+` 侧边栏**，配置 `hideFloatingComposer: true` 避免遮挡底坞，支持一键 **「发回对话 ↗」** 将模型交接给 Blender / UE5 后处理）。
- **视口为主角的悬浮玻璃架构**：全出血 3D 棚拍舞台占满整屏；顶部悬浮磨砂玻璃岛（几何品牌标 + 实时等宽拓扑遥测 + 多账号切号岛 + 主题切换）；底部极简悬浮视口控制坞；左右抽屉平滑收折（从对话触发预览时自动全幅聚焦 3D 雕塑舞台）。
- **鲜明视觉识别与明暗三档主题**：哑光曜黑基底配合 Tripo 标志性 **电光青柠（`#c8ff2e`）** 微光点缀，一眼区别于其他 3D 插件；支持 **曜黑深色 / 画廊白盒浅色 / 跟随宿主** 三档外观。

![Tripo Studio 主工作台全景（曜黑雕塑画廊 · 深色模式）](docs/screenshots/01-sculptural-atelier-dark.png)

---

### 2. 双通道多账号隔离与右上角随时一键切号
全面打通 Tripo 两大积分池，右上角账号胶囊实时展示当前激活账号、通道标识、连通状态与积分余额，并支持随时无缝切换——**对话 Agent 的 3D 生成请求也会实时跟随你当前激活的账号**：

| 接入通道 | 服务端点 | 积分与云库归属 | 多账号隔离与安全机制 |
| :--- | :--- | :--- | :--- |
| **Tripo Studio 官方 OAuth（默认）** | `https://msapi.tripo3d.ai/mcp` | 100% 共享 `studio.tripo3d.ai` 网页端订阅 / 每日积分与历史云库 | 每个 OAuth 账号独立分配 `${PLUGIN_DATA}/auth-profiles/<id>/`（`MCP_REMOTE_CONFIG_DIR`）与动态回调端口，互不覆盖、不干扰 Hyper3D 等其他插件；授权等待时顶部自动弹出 **「复制授权链接（无痕切号）」** 辅助条，方便在无痕窗口绑定多个网页号 |
| **Tripo Open Platform API（v3 / 兼容 v2）** | `https://openapi.tripo3d.ai/v3` | 消耗 `platform.tripo3d.ai` 开发者余额，支持实时查询余额与冻结积分 | API Key（`tsk_...`）以 `0600` 权限独立存于 `${PLUGIN_DATA}/secrets/key-<id>.txt`，不写状态 JSON、不入日志、不回显给模型，界面仅展示末 4 位脱敏提示；支持自定义 Endpoint 与 HTTP 代理 |

![右上角双通道多账号切号浮层与电光青柠技术线框模式](docs/screenshots/02-dual-account-switcher.png)

---

### 3. 轻量聚焦创作面板（文生 / 单图 / 多视图）与清晰后处理边界
界面坚持克制与设计感，**只保留最核心的 3D 生成输入**（重拓扑/绑骨/拆件等复杂后处理交由对话或 Blender / UE5 完成）：
- **文生 3D**：大呼吸感中英提示词区 + 4 组精选工业/潮玩/雕塑中文快捷示例芯片；
- **单图 3D**：磁吸拖拽上传或直接粘贴本地图片路径，附实时预览缩略图；
- **多视图 3D**：2×2 建筑正交四宫格（`前视图 Front` / `左视图 Left` / `背视图 Back` / `右视图 Right`），按 Tripo 规范自动对齐多角度槽位；
- **核心引擎与材质控制**：一键切换 `自动推荐` / `H3.5 旗舰` / `H3.1 精密` / `P2 拓扑`、`PBR 物理材质` 与 `表面贴图` 开关，以及折叠式高级参数（负向词、面数上限、艺术风格、随机种子），支持 `⌘ / Ctrl + Enter` 快捷提交。

![多视图四向正交创作模式（前/左/背/右视图）与戏剧轮廓光包围盒检视](docs/screenshots/03-multiview-creation.png)

---

### 4. 对话全自动直出 + 左侧实时同步看板 + 告别临时预览网页
- **内置对话 MCP 工具闭环**：插件原生暴露 `tripo_generate`、`tripo_get_status`、`tripo_download_result`、`tripo_list_cloud_assets`、`tripo_get_active_account`、`register_tripo_asset`、`open_tripo_studio`：
  - 在任意反重力对话中直接提出 3D 制作需求时，Agent 自动调用当前激活的 Tripo 账号发起生成、轮询进度、下载 PBR GLB 并自动归档；
  - 插件左侧栏内置 **4 秒活跃任务轮询 + 对话日志增量扫描**，对话刚下单的任务会立刻带上 `对话同步` 徽标与实时进度条出现在右侧同步抽屉中；
- **默认首选 3D 视口反馈（禁止临时 HTML 预览页）**：通过全局常驻规则 [rules/AGENTS.md](rules/AGENTS.md) 约束——对话生成或导出 3D 模型后不再编写临时 HTML / Three.js 预览网页，一律直接通过 `open_tripo_studio(focusViewport: true)` 全幅呈现交互式 3D 舞台，并与已有 Hyper3D Studio 清晰分工（明确要求 Hyper3D / Rodin 时走 Hyper3D Studio，互不冲突）。

---

### 5. CSP 穿透 Three.js 实时 PBR 视口与防覆盖本地归档
- **零外部 CDN、100% 贴图与压缩网格保真**：Antigravity MCP App 采用严格 `default-src 'none'` 沙箱策略（禁用外链、WASM 与 Blob Worker）。本插件内置纯内存 `createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })` 贴图解码器、**纯 JS 无 WASM `EXT_meshopt_compression` 解码器**（原生秒开 Tripo v3.5+ `gltfpack` 模型）以及 **Node.js 服务端官方 Meshopt / Draco（`KHR_draco_mesh_compression`）自动解包兜底**，零网络放行即可完整还原压缩网格与反照率/法线/ORM 贴图。
- **专业检视控制坞**：
  - 4 种着色：`PBR`（`RoomEnvironment` IBL + ACES Filmic）、`泥塑`、`线框`（电光青柠拓扑叠层）、`法线`；
  - 4 套棚拍光：`棚拍` / `戏剧` / `暖阳` / `日光`；4 套背景：`曜黑` / `石膏灰` / `画廊白` / `工程蓝`；
  - 机位预设（`轴测 / 前 / 侧 / 顶`）、地面网格、转盘自动旋转、包围盒、骨骼动画时间轴播放条、高清 PNG 棚拍截图；
  - **4 路并发 512 KB 分片流式加载**：支持 150 MiB 以内的 `.glb / .gltf / .obj / .stl / .fbx`（含 Meshopt、Draco、WebP 贴图压缩资产），亦可直接将本地 3D 文件拖入舞台即刻检视，并在切换模型时自动释放旧 GPU 显存。
- **隔离归档 & 防覆盖导出**：成品默认归档于 `${PLUGIN_DATA}/downloads/`（不污染项目仓库），点击「导出」可将副本复制到目标工作区目录，遇到同名文件自动递增 `-2`、`-3` 后缀，绝不误覆盖已有资产。

![画廊白盒浅色主题、泥塑视口与本地归档面板](docs/screenshots/04-light-gallery-local-archive.png)

---

## 架构概览

```mermaid
flowchart LR
  subgraph AGY["Google Antigravity（反重力宿主）"]
    Sidebar["左侧列表 (global) / 对话侧边栏 (aux_pane)"]
    Chat["对话 Agent (受 rules/AGENTS.md 约束)"]
  end

  subgraph Plugin["tripo-studio 全局插件"]
    UI["单文件 MCP App UI (dist/app.html)\n曜黑雕塑画廊 · Three.js CSP 穿透 PBR 视口"]
    Server["MCP Server (dist/server.mjs)\ntripo_generate · open_tripo_studio · 20+ app_* 工具"]
    Sync["StudioStore + ChatSync\n0600 密钥隔离 · 独立 OAuth 目录 · 512KB 分片 · 防覆盖导出"]
  end

  subgraph Channels["Tripo 3D 双通道上游"]
    OAuth["Tripo Studio 官方 MCP (OAuth 2.1)\nhttps://msapi.tripo3d.ai/mcp\n(共享网页端积分与云库)"]
    API["Tripo Open Platform REST v3 / v2\nhttps://openapi.tripo3d.ai/v3\n(tsk_... 开发者密钥 + 实时余额)"]
  end

  Sidebar <-->|postMessage / ext-apps SDK| UI
  UI <-->|app.callServerTool| Server
  Chat -->|tripo_generate / register / open| Server
  Server <--> Sync
  Server <--> OAuth
  Server <--> API
```

---

## 快速安装

### 环境要求
- **Google Antigravity**（支持 MCP Apps）
- **Node.js >= 22.0.0**
- 拥有 Tripo 账号（`studio.tripo3d.ai` 网页 OAuth 登录 或 `platform.tripo3d.ai` 开发者 API Key）

### 一键安装到 Antigravity
```bash
git clone https://github.com/AresJimmy25/agy-tripo-studio.git tripo-studio
cd tripo-studio
npm install
npm run install:local
```

`npm run install:local` 会自动完成：
1. 编译服务端（`dist/server.mjs`）与零外链单文件前端（`dist/app.html`，内置 Three.js）；
2. 将仓库软链接到 `~/.gemini/config/plugins/tripo-studio`（Antigravity 自动发现，无需手动修改配置）。

安装完成后，直接在 Antigravity 左侧插件列表点击 **Tripo Studio** 即可使用。

---

## 开发与自检

```bash
# TypeScript 严格类型检查
npm run typecheck

# 打包服务端与单文件 MCP App UI
npm run build

# 运行端到端 MCP App 协议、双通道多账号密钥隔离、Mock v3 API 与对话同步测试
npm test
```

---

## 更新日志

### v1.1.0
- **修复 Tripo v3.5+（`gltfpack` / `EXT_meshopt_compression`）模型在严格 CSP 沙箱下无法预览的问题**：新增纯 JS 无 WASM Meshopt 解码器（支持 `ATTRIBUTES` / `TRIANGLES` / `INDICES` 与 `EXPONENTIAL` / `OCTAHEDRAL` / `QUATERNION` 滤镜），绕过 `default-src 'none'` 对 `WebAssembly.instantiate()` 的拦截。
- **新增服务端 Node.js 官方 Meshopt / Draco（`KHR_draco_mesh_compression`）无损解包缓存与拖拽解包通道**：本地工作区 Blender 导出的 Draco + WebP GLB（含点击加载与直接拖拽）均可无报错直出 PBR 预览；客户端解码异常时自动回退服务端官方 WASM 解包。
- **Tripo Studio OAuth MCP v3.5 协议适配**：完整适配 `tripo_text_to_model` / `tripo_image_to_model` / `tripo_multiview_to_model` / `tripo_create_image_upload_grant` / `tripo_export_model` / `tripo_get_model_export` / `tripo_list_model_assets` 工具集、幂等键与自动 GLB 导出轮询。
- **加载速度与稳定性优化**：模型读取升级为 4 路并发分片并加入加载代次防竞态；切换模型自动释放旧几何体/材质/贴图 GPU 显存；修复 OAuth 云库仅返回 `model_id` 时无法导出下载预览以及本地归档路径缺失自愈问题。

---

## 安全与隐私说明
- 所有运行时状态、本地下载归档与独立账号凭据均存于 Antigravity 分配的隔离目录（`${PLUGIN_DATA}`），绝不污染工作区或 Git 仓库。
- Platform API Key 以 `0600` 权限单独存放于 `${PLUGIN_DATA}/secrets/`，不写入 `studio-state.json`、不落日志、不暴露给模型工具结果，前端仅展示末 4 位脱敏标识。
- OAuth 多账号采用独立的 `MCP_REMOTE_CONFIG_DIR`（`${PLUGIN_DATA}/auth-profiles/<id>/`），互不串号且完全不干扰本机 `~/.mcp-auth` 中的其他 MCP 插件。

## License
[MIT](LICENSE)
