# Tripo Studio 路由、默认 3D 反馈与对话同步规则

## 1. 默认首选 3D 引擎与交互式视口反馈（禁止新建临时 3D 预览网页）
- **默认首选地位**：当用户在对话中要求生成 3D 模型、图生/多视图转 3D 或预览本地 3D 模型，且**未明确指定 Hyper3D / Rodin** 时，默认优先使用 **Tripo Studio**（`tripo-studio_studio`）。仅当用户明确要求使用 Hyper3D / Rodin 时，才路由至 `hyper3d` + `hyper3d-studio`。
- **禁止临时预览网页**：严禁为了展示或预览任何 3D 模型而新建临时 HTML / Three.js 预览网页、启动本地 HTTP 预览服务或打开浏览器预览页（仅当用户明确要求开发独立 WebGL 网站/落地页时例外）。
- **统一视口反馈**：使用 `open_tripo_studio`（传入 `taskId` 或 `modelPath`，`focusViewport: true`）直接在 Tripo Studio 3D 视口中向用户呈现高清 PBR 成品。

## 2. 对话 3D 制作需求直出与实时同步闭环（必做）
- **对话发起 Tripo 生成**：调用 `tripo-studio_studio` 的 `tripo_generate`（支持文生 `text` / 单图 `image` / 多视图 `multiview`），它会自动使用用户在 Tripo Studio 右上角当前激活的账号（Studio OAuth 网页积分 或 Platform API v3），并即时同步任务进度到左侧栏看板、自动下载归档 PBR GLB。
- **完成后自动视口展示**：`tripo_generate` 完成后，立即调用 `open_tripo_studio`（传入 `taskId` 与 `focusViewport: true`）向用户呈现交互式 3D 舞台，同时如用户需要后续精修可提示在侧边栏一键「发回对话」交接 Blender / UE5。
- **本地/外部 3D 资产同步**：凡在对话中保存、下载或由 Blender / 脚本导出新的通用 `.glb` / `.gltf` / `.obj` / `.stl` / `.fbx` 成品（非明确 Hyper3D/Rodin 资产），调用 `register_tripo_asset` 登记 `localPath`，再调用 `open_tripo_studio(modelPath, focusViewport: true)` 展示。

## 3. 常规入口与安全边界
- 当用户要求打开 Tripo 3D 工作台、查看 Tripo 任务进度、切换 Tripo 登录账号或查看当前账号积分余额时，调用 `open_tripo_studio` 或 `tripo_get_active_account`。
- 严禁读取、打印或泄露 `${PLUGIN_DATA}/secrets/` 下的明文 API Key 或 `${PLUGIN_DATA}/auth-profiles/` 下的 OAuth 令牌；亦不得向对话暴露临时的签名 CDN 下载 URL。
