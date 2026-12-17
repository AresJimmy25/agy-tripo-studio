import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { AntigravityChatSync, type ChatScanResult } from './chatSync.js';
import { StudioStore } from './store.js';
import type { GlbUnpackMode } from './glbUnpack.js';
import { TripoUpstreamBridge, type SubmitGenerationInput } from './upstream.js';
import type {
  AccountPublicInfo,
  AuthMethod,
  ChatSyncSummary,
  GenMode,
  JobStatus,
  StudioBootstrapPayload,
  StudioJob,
  StudioPreferences,
} from './types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const PLUGIN_VERSION = '1.1.0';
const APP_URI = 'ui://tripo-studio/app.html';

function parseDataDir(): string {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length);
    }
    if (arg.startsWith('--data_dir=')) {
      return arg.slice('--data_dir='.length);
    }
  }
  return process.env.TRIPO_STUDIO_DATA_DIR || join(PLUGIN_ROOT, '.data');
}

function resolveAppHtmlPath(): string {
  if (process.env.TRIPO_STUDIO_HTML && existsSync(process.env.TRIPO_STUDIO_HTML)) {
    return process.env.TRIPO_STUDIO_HTML;
  }
  return join(PLUGIN_ROOT, 'dist', 'app.html');
}

const store = new StudioStore(parseDataDir());
const upstream = new TripoUpstreamBridge(
  () => store.getActiveAccountRuntime(),
  (accountId) => store.readAccountApiKey(accountId)
);
const chatSync = new AntigravityChatSync();

let htmlCache: { path: string; stamp: string; content: string } | null = null;
let lastScanResult: ChatScanResult = { tasks: [], localFiles: [], workspaces: [], conversationsScanned: 0 };
let lastSyncSummary: ChatSyncSummary | undefined;
const autoDownloadAttempted = new Set<string>();

function readAppHtml(): string {
  const htmlPath = resolveAppHtmlPath();
  if (!existsSync(htmlPath)) {
    throw new Error(`未找到 Tripo Studio 界面构建文件 ${htmlPath}，请先运行 npm run build。`);
  }
  const st = statSync(htmlPath);
  const stamp = `${st.mtimeMs}:${st.size}`;
  if (!htmlCache || htmlCache.path !== htmlPath || htmlCache.stamp !== stamp) {
    htmlCache = {
      path: htmlPath,
      stamp,
      content: readFileSync(htmlPath, 'utf8'),
    };
  }
  return htmlCache.content;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function enrichPublicAccounts(): AccountPublicInfo[] {
  return store.listPublicAccounts().map((a) => ({
    ...a,
    balance: upstream.getCachedBalance(a.id),
  }));
}

function sanitizeJobForPayload(job: StudioJob): StudioJob {
  const { remoteModelUrl: _omit, ...rest } = job;
  if (rest.localPreviewPath && !existsSync(rest.localPreviewPath)) {
    const recovered = store.findArchivedModelForJob(rest.taskId);
    rest.localPreviewPath = recovered;
  } else if (!rest.localPreviewPath && rest.status === 'completed') {
    const recovered = store.findArchivedModelForJob(rest.taskId);
    if (recovered) rest.localPreviewPath = recovered;
  }
  return rest;
}

function makeSuccess(text: string, structuredContent?: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(structuredContent ? { structuredContent } : {}),
  };
}

function makeError(message: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

const STUDIO_TOOLS = [
  {
    name: 'open_tripo_studio',
    title: 'Tripo Studio',
    description:
      '打开 Tripo Studio 可视化 3D 雕塑画廊工作台，作为默认首选 3D 模型交互式反馈与预览页面（替代任何临时 HTML 预览页）。支持传入 taskId 或 modelPath 直接在 PBR 3D 视口中全幅展示。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['text', 'image', 'multiview'],
          description: '可选：初始打开的创作模式（文生 / 图生 / 多视图）。',
        },
        modelPath: {
          type: 'string',
          description: '可选：本地 3D 模型绝对路径（.glb/.gltf/.obj/.stl/.fbx），打开后直接载入 3D 视口并同步到本地归档。',
        },
        taskId: {
          type: 'string',
          description: '可选：Tripo 任务 ID，打开后自动聚焦并预览该模型。',
        },
        focusViewport: {
          type: 'boolean',
          description: '可选：为 true 时收起左右抽屉以全幅 3D 舞台呈现模型（传入 modelPath 或 taskId 时默认 true）。',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: 'Tripo Studio' },
          { type: 'aux_pane', title: 'Tripo Studio', hideFloatingComposer: true },
        ],
      },
    },
  },
  {
    name: 'tripo_generate',
    title: 'Generate 3D Model with Tripo',
    description:
      '使用 Tripo Studio 当前激活账号（Studio OAuth 或 Platform API v3）发起文生 / 图生 / 多视图 3D 模型生成，自动同步进度到左侧 Tripo Studio 看板，默认等待完成并下载 PBR GLB 到本地归档。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['text', 'image', 'multiview'],
          description: '生成模式：text（文生 3D）、image（单图生 3D）、multiview（多视图生 3D）。省略时按入参自动推断。',
        },
        prompt: {
          type: 'string',
          description: '3D 模型描述提示词（文生必填，图生可选）。',
        },
        negativePrompt: {
          type: 'string',
          description: '可选：负向提示词。',
        },
        imagePath: {
          type: 'string',
          description: '单图生 3D 时的本地参考图绝对路径（.png/.jpg/.webp）。',
        },
        imageUrl: {
          type: 'string',
          description: '单图生 3D 时的公网图片 URL。',
        },
        views: {
          type: 'object',
          description: '多视图生 3D 时的各角度本地路径或 URL（至少 2 张，推荐 front + left + back + right）。',
          properties: {
            front: { type: 'string' },
            left: { type: 'string' },
            back: { type: 'string' },
            right: { type: 'string' },
          },
          additionalProperties: false,
        },
        title: {
          type: 'string',
          description: '可选：在 Tripo Studio 看板中展示的中文/英文资产标题。',
        },
        modelVersion: {
          type: 'string',
          description: '可选：Tripo 模型版本（如 auto、v3.5-20261108、v3.1-20260211、P2-20260801 等）。',
        },
        texture: {
          type: 'boolean',
          description: '是否生成贴图（默认 true）。',
        },
        pbr: {
          type: 'boolean',
          description: '是否生成 PBR 物理材质贴图（默认 true）。',
        },
        faceLimit: {
          type: 'integer',
          minimum: 500,
          maximum: 2000000,
          description: '可选：目标面数上限。',
        },
        style: {
          type: 'string',
          description: '可选：艺术风格标识。',
        },
        seed: {
          type: 'integer',
          description: '可选：随机种子。',
        },
        waitForCompletion: {
          type: 'boolean',
          description: '是否轮询等待生成完成（默认 true；设为 false 可立即返回 taskId 供异步查看）。',
        },
        maxWaitSeconds: {
          type: 'integer',
          minimum: 15,
          maximum: 600,
          description: '等待超时秒数（默认 210 秒）。',
        },
        autoDownload: {
          type: 'boolean',
          description: '完成后是否自动下载 PBR GLB 到插件本地归档（默认 true）。',
        },
        exportDir: {
          type: 'string',
          description: '可选：完成后额外防覆盖导出副本到指定工作区目录。',
        },
        conversationId: {
          type: 'string',
          description: '可选：来源对话 ID。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tripo_get_status',
    title: 'Check Tripo Task Status',
    description: '查询 Tripo 3D 任务当前进度并同步更新 Tripo Studio 看板，可选在完成时自动下载归档。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Tripo 任务 ID。' },
        autoDownload: { type: 'boolean', description: '若已完成是否自动下载 GLB（默认 true）。' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'tripo_download_result',
    title: 'Download Tripo 3D Result',
    description: '下载已完成 Tripo 任务的 PBR GLB 模型到插件归档目录，并可选防覆盖导出到指定工作区目录。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Tripo 任务 ID。' },
        exportDir: { type: 'string', description: '可选：防覆盖导出副本的目标目录。' },
        preferredName: { type: 'string', description: '可选：导出文件名（不含或含扩展名）。' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'tripo_list_cloud_assets',
    title: 'List Tripo Cloud & Synced Assets',
    description: '查看当前 Tripo 账号的云端资产（Studio OAuth 通道）与本地已同步任务列表（不消耗积分）。',
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tripo_get_active_account',
    title: 'Get Active Tripo Account',
    description: '查看 Tripo Studio 当前激活账号名称、通道类型（Studio OAuth / Platform API）、连接状态与余额信息（不含任何密钥）。',
    inputSchema: {
      type: 'object',
      properties: {
        refreshHealth: { type: 'boolean', description: '是否刷新余额/连通性（API Key 通道零积分）。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'register_tripo_asset',
    title: 'Sync 3D Asset to Tripo Studio',
    description:
      '将本地保存或导出（如 Blender/脚本/下载）的 3D 模型路径或 Tripo taskId 实时登记到 Tripo Studio 归档库，便于随后调用 open_tripo_studio 展示。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '可选：Tripo 任务 ID。' },
        mode: { type: 'string', enum: ['text', 'image', 'multiview'] },
        title: { type: 'string', description: '模型展示名称。' },
        prompt: { type: 'string', description: '提示词或创作说明。' },
        status: { type: 'string', enum: ['queued', 'running', 'completed', 'failed', 'unknown'] },
        displayUrl: { type: 'string', description: '可选：Tripo Studio 展示页链接。' },
        localPath: { type: 'string', description: '本地 3D 模型绝对路径（.glb/.gltf/.obj/.stl/.fbx）。' },
        conversationId: { type: 'string' },
        autoDownload: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },

  // --------------------------------------------------------------------------
  // App-only Tools (UI <-> Server, hidden from LLM)
  // --------------------------------------------------------------------------
  {
    name: 'app_get_state',
    title: 'Get Studio State',
    description: 'App-only: 拉取最新状态、账号列表、任务队列、本地模型与健康信息。',
    inputSchema: {
      type: 'object',
      properties: {
        scanDir: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_sync_chat_models',
    title: 'Sync Chat Tasks & Local Models',
    description: 'App-only: 扫描反重力对话记录、轮询进行中的 Tripo 任务并自动归档已完成模型。',
    inputSchema: {
      type: 'object',
      properties: {
        pollActive: { type: 'boolean' },
        downloadCompleted: { type: 'boolean' },
        forceRetry: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_connect_account',
    title: 'Connect / Verify Active Account',
    description: 'App-only: 连接当前激活账号（发起 Studio OAuth 浏览器授权，或验证 Platform API Key 余额）。',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_list_accounts',
    title: 'List Tripo Accounts',
    description: 'App-only: 列出所有已配置 Tripo 账号（脱敏）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_add_account',
    title: 'Add Tripo Account',
    description: 'App-only: 新增 Tripo Studio OAuth 或 Platform API Key 账号并切换激活。',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string' },
        authMethod: { type: 'string', enum: ['oauth', 'apikey'] },
        endpoint: { type: 'string' },
        apiKey: { type: 'string' },
        proxyUrl: { type: 'string' },
        connectNow: { type: 'boolean' },
      },
      required: ['label', 'authMethod'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_update_account',
    title: 'Update Account Profile',
    description: 'App-only: 更新账号名称、端点、代理或 API Key。',
    inputSchema: {
      type: 'object',
      properties: {
        accountId: { type: 'string' },
        label: { type: 'string' },
        endpoint: { type: 'string' },
        apiKey: { type: 'string' },
        proxyUrl: { type: 'string' },
        connectNow: { type: 'boolean' },
      },
      required: ['accountId'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_switch_account',
    title: 'Switch Active Account',
    description: 'App-only: 秒切当前 Tripo 账号并重置会话连接。',
    inputSchema: {
      type: 'object',
      properties: {
        accountId: { type: 'string' },
        connectNow: { type: 'boolean' },
      },
      required: ['accountId'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_reauth_account',
    title: 'Re-authenticate Account',
    description: 'App-only: 清除独立 OAuth 令牌缓存并重新发起浏览器登录，或更新 API Key。',
    inputSchema: {
      type: 'object',
      properties: {
        accountId: { type: 'string' },
        apiKey: { type: 'string' },
      },
      required: ['accountId'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_delete_account',
    title: 'Delete Account',
    description: 'App-only: 删除非默认账号及其独立本地凭据。',
    inputSchema: {
      type: 'object',
      properties: {
        accountId: { type: 'string' },
      },
      required: ['accountId'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_submit_job',
    title: 'Submit Tripo Generation Job',
    description: 'App-only: 从工作台面板提交文生 / 图生 / 多视图 3D 生成任务。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['text', 'image', 'multiview'] },
        title: { type: 'string' },
        prompt: { type: 'string' },
        negativePrompt: { type: 'string' },
        image: {
          type: 'object',
          properties: {
            filename: { type: 'string' },
            localPath: { type: 'string' },
            base64Data: { type: 'string' },
            url: { type: 'string' },
          },
        },
        views: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              slot: { type: 'string', enum: ['front', 'left', 'back', 'right'] },
              filename: { type: 'string' },
              localPath: { type: 'string' },
              base64Data: { type: 'string' },
              url: { type: 'string' },
            },
            required: ['slot'],
          },
        },
        modelVersion: { type: 'string' },
        texture: { type: 'boolean' },
        pbr: { type: 'boolean' },
        faceLimit: { type: 'integer' },
        style: { type: 'string' },
        seed: { type: 'integer' },
      },
      required: ['mode'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_poll_job',
    title: 'Poll Task Status',
    description: 'App-only: 刷新单个 Tripo 任务状态并可选自动下载成品。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        autoDownload: { type: 'boolean' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_download_job_asset',
    title: 'Download Task Asset',
    description: 'App-only: 下载指定 Tripo 任务或云库模型的 3D 成品到插件本地归档。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        modelId: { type: 'string' },
        knownModelUrl: { type: 'string' },
        title: { type: 'string' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_list_cloud_assets',
    title: 'List Cloud Assets',
    description: 'App-only: 获取 Studio OAuth 账号的 Tripo 云库资产列表。',
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_remove_job',
    title: 'Remove Job Card',
    description: 'App-only: 从本地历史列表中移除任务记录（不删除本地模型文件）。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_scan_local_models',
    title: 'Scan Local Models',
    description: 'App-only: 扫描归档目录、活跃工作区及自定义目录中的 3D 模型。',
    inputSchema: {
      type: 'object',
      properties: {
        scanDir: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_read_model_chunk',
    title: 'Read Model Chunk',
    description: 'App-only: 512 KB 分片流式读取本地 3D 模型（自动透传或服务端解压 Draco/Meshopt GLB）供 CSP 沙箱 Three.js 渲染。',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        previewToken: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        chunkBytes: { type: 'integer', minimum: 16384, maximum: 655360 },
        unpackMode: { type: 'string', enum: ['none', 'draco', 'all'] },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_unpack_dropped_glb',
    title: 'Unpack Dropped Compressed GLB',
    description: 'App-only: 在服务端 Node.js 解压浏览器拖拽的 Draco/Meshopt 压缩 GLB 供严格 CSP 沙箱预览。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        filename: { type: 'string' },
        chunkIndex: { type: 'integer', minimum: 0 },
        totalChunks: { type: 'integer', minimum: 1, maximum: 300 },
        chunkBase64: { type: 'string' },
      },
      required: ['sessionId', 'filename', 'chunkIndex', 'totalChunks', 'chunkBase64'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_export_model',
    title: 'Export Model Without Overwrite',
    description: 'App-only: 将模型防覆盖导出到目标工作区目录（同名自动递增后缀）。',
    inputSchema: {
      type: 'object',
      properties: {
        sourcePath: { type: 'string' },
        targetDir: { type: 'string' },
        preferredName: { type: 'string' },
      },
      required: ['sourcePath'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_save_snapshot',
    title: 'Save Viewport Snapshot',
    description: 'App-only: 保存视口高清 PNG 棚拍截图到插件快照目录。',
    inputSchema: {
      type: 'object',
      properties: {
        base64Png: { type: 'string' },
        label: { type: 'string' },
      },
      required: ['base64Png'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_update_preferences',
    title: 'Update Studio Preferences',
    description: 'App-only: 保存主题、棚拍光、背景、默认模型版本与导出目录偏好。',
    inputSchema: {
      type: 'object',
      properties: {
        themeOverride: { type: 'string', enum: ['auto', 'dark', 'light'] },
        viewportBg: { type: 'string', enum: ['obsidian', 'clay', 'alabaster', 'blueprint'] },
        lightPreset: { type: 'string', enum: ['studio', 'dramatic', 'warm', 'daylight'] },
        showGrid: { type: 'boolean' },
        autoRotate: { type: 'boolean' },
        autoSyncChatToLocal: { type: 'boolean' },
        defaultModelVersion: { type: 'string' },
        defaultExportDir: { type: 'string' },
        scanDir: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

async function downloadAndAttachJob(
  taskId: string,
  opts?: { modelId?: string; knownModelUrl?: string; preferredTitle?: string }
): Promise<{ localPath: string; filename: string; format: string; sizeBytes: number; job: StudioJob }> {
  const existing = store.getJob(taskId);
  const targetDir = store.getJobDownloadDir(taskId);
  const dl = await upstream.downloadTaskModel({
    taskId,
    modelId: opts?.modelId,
    targetDir,
    knownModelUrl: opts?.knownModelUrl || existing?.remoteModelUrl,
    preferredTitle: opts?.preferredTitle || existing?.title,
  });

  const active = store.getActiveAccountRuntime().profile;
  const updated = store.upsertJob({
    taskId,
    mode: existing?.mode || 'text',
    title: existing?.title || opts?.preferredTitle || dl.filename,
    prompt: existing?.prompt,
    negativePrompt: existing?.negativePrompt,
    modelVersion: existing?.modelVersion,
    channel: existing?.channel || active.authMethod,
    accountId: existing?.accountId || active.id,
    accountLabel: existing?.accountLabel || active.label,
    params: existing?.params || {},
    status: 'completed',
    progress: 100,
    displayUrl: dl.displayUrl || existing?.displayUrl,
    previewImageUrl: existing?.previewImageUrl,
    remoteModelUrl: dl.modelUrl,
    files: [
      {
        name: dl.filename,
        format: dl.format,
        sizeBytes: dl.sizeBytes,
        localPath: dl.localPath,
        kind: 'pbr',
      },
    ],
    localPreviewPath: dl.localPath,
    source: existing?.source || 'studio',
    conversationId: existing?.conversationId,
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  store.linkLocalModel({
    path: dl.localPath,
    title: updated.title,
    taskId,
    conversationId: updated.conversationId,
    source: updated.source,
  });

  return {
    localPath: dl.localPath,
    filename: dl.filename,
    format: dl.format,
    sizeBytes: dl.sizeBytes,
    job: updated,
  };
}

async function pollAndSyncJob(taskId: string, autoDownload = true): Promise<StudioJob> {
  const existing = store.getJob(taskId);
  const st = await upstream.getTaskStatus(taskId);
  const active = store.getActiveAccountRuntime().profile;

  let job = store.upsertJob({
    taskId,
    mode: existing?.mode || 'text',
    title: existing?.title || `Tripo 任务 ${taskId.slice(0, 8)}`,
    prompt: existing?.prompt,
    negativePrompt: existing?.negativePrompt,
    modelVersion: existing?.modelVersion,
    channel: existing?.channel || active.authMethod,
    accountId: existing?.accountId || active.id,
    accountLabel: existing?.accountLabel || active.label,
    params: existing?.params || {},
    status: st.status,
    progress: st.progress,
    displayUrl: st.displayUrl || existing?.displayUrl,
    previewImageUrl: st.previewImageUrl || existing?.previewImageUrl,
    remoteModelUrl: st.modelUrl || existing?.remoteModelUrl,
    files: existing?.files || [],
    localPreviewPath: existing?.localPreviewPath,
    error: st.error,
    source: existing?.source || 'studio',
    conversationId: existing?.conversationId,
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  if (autoDownload && job.status === 'completed' && !job.localPreviewPath && (st.modelUrl || job.remoteModelUrl)) {
    try {
      const dl = await downloadAndAttachJob(taskId, {
        knownModelUrl: st.modelUrl || job.remoteModelUrl,
        preferredTitle: job.title,
      });
      job = dl.job;
    } catch {
      // keep completed job even if download needs retry
    }
  }

  return job;
}

async function syncChatAndActiveJobs(opts: {
  pollActive?: boolean;
  downloadCompleted?: boolean;
  forceRetry?: boolean;
}): Promise<ChatSyncSummary> {
  if (opts.forceRetry) {
    autoDownloadAttempted.clear();
  }

  const scan = chatSync.scan(45);
  lastScanResult = scan;

  const active = store.getActiveAccountRuntime().profile;
  let newlySyncedJobs = 0;

  for (const t of scan.tasks) {
    const existing = store.getJob(t.taskId);
    if (!existing) newlySyncedJobs += 1;
    store.upsertJob({
      taskId: t.taskId,
      mode: existing?.mode || t.mode,
      title: existing?.title || t.title || t.prompt?.slice(0, 64) || `对话任务 ${t.taskId.slice(0, 8)}`,
      prompt: existing?.prompt || t.prompt,
      modelVersion: existing?.modelVersion,
      channel: existing?.channel || active.authMethod,
      accountId: existing?.accountId || active.id,
      accountLabel: existing?.accountLabel || active.label,
      params: existing?.params || {},
      status: existing?.status === 'completed' ? 'completed' : t.status || existing?.status || 'running',
      progress: existing?.progress ?? (t.status === 'completed' ? 100 : undefined),
      displayUrl: t.displayUrl || existing?.displayUrl,
      files: existing?.files || [],
      localPreviewPath: existing?.localPreviewPath,
      source: 'chat',
      conversationId: t.conversationId,
      createdAt: existing?.createdAt || t.createdAt,
      updatedAt: new Date().toISOString(),
    });
  }

  let autoDownloadedCount = 0;
  const activeAccountId = store.getActiveAccountId();
  const canQueryUpstream =
    upstream.getHealth().connected ||
    (active.authMethod === 'apikey' && Boolean(store.readAccountApiKey(active.id)));

  if (opts.pollActive && canQueryUpstream) {
    const running = store
      .getJobs()
      .filter((j) => (j.status === 'queued' || j.status === 'running') && j.accountId === activeAccountId)
      .slice(0, 5);
    for (const job of running) {
      try {
        const updated = await pollAndSyncJob(job.taskId, Boolean(opts.downloadCompleted));
        if (updated.localPreviewPath && !job.localPreviewPath) {
          autoDownloadedCount += 1;
        }
      } catch {
        // ignore transient poll errors in background loop
      }
    }
  }

  if (opts.downloadCompleted && store.getPreferences().autoSyncChatToLocal && canQueryUpstream) {
    const needDownload = store
      .getJobs()
      .filter(
        (j) =>
          j.status === 'completed' &&
          !j.localPreviewPath &&
          j.accountId === activeAccountId &&
          !autoDownloadAttempted.has(j.taskId)
      )
      .slice(0, 3);

    for (const job of needDownload) {
      autoDownloadAttempted.add(job.taskId);
      try {
        await downloadAndAttachJob(job.taskId);
        autoDownloadedCount += 1;
      } catch {
        // keep marked so background timer does not loop infinitely
      }
    }
  }

  const summary: ChatSyncSummary = {
    conversationsScanned: scan.conversationsScanned,
    discoveredTasks: scan.tasks.length,
    newlySyncedJobs,
    autoDownloadedCount,
    discoveredLocalFiles: scan.localFiles.length,
    syncedAt: new Date().toISOString(),
  };
  lastSyncSummary = summary;
  return summary;
}

function buildLocalModelsList(scanDir?: string) {
  return store.scanLocalModels(
    scanDir || store.getPreferences().scanDir,
    lastScanResult.workspaces,
    lastScanResult.localFiles.map((f) => ({ path: f.path, conversationId: f.conversationId }))
  );
}

function buildBootstrapPayload(opts: {
  mode?: GenMode;
  modelPath?: string;
  taskId?: string;
  focusViewport?: boolean;
}): StudioBootstrapPayload {
  let initialModelPath = opts.modelPath ? resolve(opts.modelPath) : undefined;
  if (!initialModelPath && opts.taskId) {
    const job = store.getJob(opts.taskId);
    if (job?.localPreviewPath && existsSync(job.localPreviewPath)) {
      initialModelPath = job.localPreviewPath;
    } else {
      initialModelPath = store.findArchivedModelForJob(opts.taskId);
    }
  }

  const focusViewport =
    typeof opts.focusViewport === 'boolean'
      ? opts.focusViewport
      : Boolean(initialModelPath || opts.taskId);

  return {
    initialMode: opts.mode || 'text',
    initialModelPath,
    initialTaskId: opts.taskId,
    focusViewport,
    health: upstream.getHealth(),
    accounts: enrichPublicAccounts(),
    activeAccountId: store.getActiveAccountId(),
    jobs: store.getJobs().map(sanitizeJobForPayload),
    localModels: buildLocalModelsList(),
    preferences: store.getPreferences(),
    lastSync: lastSyncSummary,
    dataDir: store.dataDir,
    pluginVersion: PLUGIN_VERSION,
  };
}

// ============================================================================
// MCP Server Wiring
// ============================================================================

const server = new Server(
  { name: 'tripo-studio', version: PLUGIN_VERSION },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Tripo Studio 3D App',
      description: 'Tripo Studio 雕塑画廊可视化 3D 工作台（单文件 CSP 穿透 Three.js PBR 视口）',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== APP_URI) {
    throw new Error(`未知资源 URI: ${req.params.uri}`);
  }
  const html = readAppHtml();
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: STUDIO_TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;

  try {
    switch (name) {
      // ----------------------------------------------------------------------
      // Model-facing Tools
      // ----------------------------------------------------------------------
      case 'open_tripo_studio': {
        const mode = (args.mode as GenMode | undefined) || 'text';
        const modelPath = typeof args.modelPath === 'string' && args.modelPath.trim() ? args.modelPath.trim() : undefined;
        const taskId = typeof args.taskId === 'string' && args.taskId.trim() ? args.taskId.trim() : undefined;
        const focusViewport = typeof args.focusViewport === 'boolean' ? args.focusViewport : undefined;

        if (modelPath && existsSync(resolve(modelPath))) {
          store.linkLocalModel({
            path: resolve(modelPath),
            title: basename(modelPath),
            taskId,
            source: 'chat',
          });
        }

        // Fast non-blocking transcript scan only (never stall open on network/OAuth)
        await syncChatAndActiveJobs({ pollActive: false, downloadCompleted: false }).catch(() => {});

        const payload = buildBootstrapPayload({ mode, modelPath, taskId, focusViewport });
        const summary = payload.initialModelPath
          ? `已在 Tripo Studio 3D 视口中打开模型：${basename(payload.initialModelPath)}（当前账号：${payload.health.activeAccountLabel}）`
          : payload.initialTaskId
            ? `已在 Tripo Studio 中聚焦任务 ${payload.initialTaskId}（当前账号：${payload.health.activeAccountLabel}）`
            : `已打开 Tripo Studio 3D 工作台（当前账号：${payload.health.activeAccountLabel}，已同步 ${payload.jobs.length} 个任务，${payload.localModels.length} 个本地模型）。`;

        return makeSuccess(summary, payload as unknown as Record<string, unknown>);
      }

      case 'tripo_generate': {
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : undefined;
        const negativePrompt = typeof args.negativePrompt === 'string' ? args.negativePrompt.trim() : undefined;
        const imagePath = typeof args.imagePath === 'string' ? args.imagePath.trim() : undefined;
        const imageUrl = typeof args.imageUrl === 'string' ? args.imageUrl.trim() : undefined;
        const rawViews = (args.views && typeof args.views === 'object' ? args.views : undefined) as
          | Partial<Record<'front' | 'left' | 'back' | 'right', string>>
          | undefined;

        const viewsList: SubmitGenerationInput['views'] = [];
        if (rawViews) {
          for (const slot of ['front', 'left', 'back', 'right'] as const) {
            const val = rawViews[slot]?.trim();
            if (!val) continue;
            if (/^https?:\/\//i.test(val)) {
              viewsList.push({ slot, url: val });
            } else {
              viewsList.push({ slot, localPath: resolve(val), filename: basename(val) });
            }
          }
        }

        const inferredMode: GenMode =
          (args.mode as GenMode | undefined) ||
          (viewsList.length >= 2 ? 'multiview' : imagePath || imageUrl ? 'image' : 'text');

        const modelVersion =
          typeof args.modelVersion === 'string' && args.modelVersion.trim()
            ? args.modelVersion.trim()
            : store.getPreferences().defaultModelVersion || 'auto';

        const submitInput: SubmitGenerationInput = {
          mode: inferredMode,
          prompt,
          negativePrompt,
          image:
            imagePath || imageUrl
              ? {
                  localPath: imagePath ? resolve(imagePath) : undefined,
                  filename: imagePath ? basename(imagePath) : undefined,
                  url: imageUrl,
                }
              : undefined,
          views: viewsList.length > 0 ? viewsList : undefined,
          modelVersion,
          texture: typeof args.texture === 'boolean' ? args.texture : true,
          pbr: typeof args.pbr === 'boolean' ? args.pbr : true,
          faceLimit: typeof args.faceLimit === 'number' ? args.faceLimit : undefined,
          style: typeof args.style === 'string' ? args.style : undefined,
          seed: typeof args.seed === 'number' ? args.seed : undefined,
        };

        const submitted = await upstream.submitGeneration(submitInput);
        const now = new Date().toISOString();
        const title =
          (typeof args.title === 'string' && args.title.trim()) ||
          (prompt ? prompt.slice(0, 64) : imagePath ? basename(imagePath) : `Tripo ${inferredMode} 生成`);

        let job = store.upsertJob({
          taskId: submitted.taskId,
          mode: inferredMode,
          title,
          prompt,
          negativePrompt,
          modelVersion,
          channel: submitted.channel,
          accountId: submitted.accountId,
          accountLabel: submitted.accountLabel,
          params: {
            texture: submitInput.texture,
            pbr: submitInput.pbr,
            faceLimit: submitInput.faceLimit,
            style: submitInput.style,
            seed: submitInput.seed,
          },
          status: submitted.status,
          progress: submitted.status === 'completed' ? 100 : 5,
          displayUrl: submitted.displayUrl,
          remoteModelUrl: submitted.modelUrl,
          files: [],
          source: 'chat',
          conversationId: typeof args.conversationId === 'string' ? args.conversationId : undefined,
          createdAt: now,
          updatedAt: now,
        });

        const waitForCompletion = args.waitForCompletion !== false;
        const autoDownload = args.autoDownload !== false;
        const maxWaitSec = Math.max(15, Math.min(600, Number(args.maxWaitSeconds || 210)));

        if (waitForCompletion && job.status !== 'completed' && job.status !== 'failed') {
          const deadline = Date.now() + maxWaitSec * 1000;
          while (Date.now() < deadline) {
            await sleep(3000);
            job = await pollAndSyncJob(job.taskId, autoDownload);
            if (job.status === 'completed' || job.status === 'failed') {
              break;
            }
          }
        } else if (job.status === 'completed' && autoDownload && !job.localPreviewPath) {
          const dl = await downloadAndAttachJob(job.taskId, {
            knownModelUrl: submitted.modelUrl,
            preferredTitle: title,
          });
          job = dl.job;
        }

        let exportedPath: string | undefined;
        const exportDir = typeof args.exportDir === 'string' && args.exportDir.trim() ? args.exportDir.trim() : undefined;
        if (exportDir && job.localPreviewPath && existsSync(job.localPreviewPath)) {
          const exp = store.exportModelToDir(job.localPreviewPath, exportDir, title);
          exportedPath = exp.exportedPath;
        }

        const safeResult = {
          taskId: job.taskId,
          status: job.status,
          progress: job.progress ?? 0,
          mode: job.mode,
          title: job.title,
          channel: job.channel,
          accountLabel: job.accountLabel,
          localPath: job.localPreviewPath,
          exportedPath,
          displayUrl: job.displayUrl,
          error: job.error,
        };

        if (job.status === 'failed') {
          return makeError(`Tripo 生成失败 (${job.taskId})：${job.error || '未知错误'}`);
        }

        const textSummary =
          job.status === 'completed'
            ? `Tripo 3D 生成已完成并同步至 Tripo Studio！\n- 任务 ID: ${job.taskId}\n- 账号: ${job.accountLabel} (${job.channel})\n- 本地归档: ${job.localPreviewPath || '待下载'}${exportedPath ? `\n- 工作区导出: ${exportedPath}` : ''}\n请调用 open_tripo_studio(taskId: "${job.taskId}") 在 3D 视口中向用户展示成品。`
            : `Tripo 3D 任务已提交并同步至 Tripo Studio 实时看板（当前状态: ${job.status}，进度 ${job.progress ?? 0}%）。taskId: ${job.taskId}`;

        return makeSuccess(textSummary, safeResult);
      }

      case 'tripo_get_status': {
        const taskId = String(args.taskId || '').trim();
        if (!taskId) return makeError('必须提供 taskId');
        const autoDownload = args.autoDownload !== false;
        const job = await pollAndSyncJob(taskId, autoDownload);
        return makeSuccess(
          `任务 ${taskId} 状态：${job.status}（${job.progress ?? 0}%）${job.localPreviewPath ? `，已归档至 ${job.localPreviewPath}` : ''}`,
          { job: sanitizeJobForPayload(job) }
        );
      }

      case 'tripo_download_result': {
        const taskId = String(args.taskId || '').trim();
        if (!taskId) return makeError('必须提供 taskId');
        const dl = await downloadAndAttachJob(taskId);
        let exportedPath: string | undefined;
        if (typeof args.exportDir === 'string' && args.exportDir.trim()) {
          const exp = store.exportModelToDir(
            dl.localPath,
            args.exportDir.trim(),
            typeof args.preferredName === 'string' ? args.preferredName : dl.job.title
          );
          exportedPath = exp.exportedPath;
        }
        return makeSuccess(
          `已下载模型至 ${dl.localPath}${exportedPath ? `，并导出副本至 ${exportedPath}` : ''}`,
          {
            taskId,
            localPath: dl.localPath,
            exportedPath,
            sizeBytes: dl.sizeBytes,
            format: dl.format,
          }
        );
      }

      case 'tripo_list_cloud_assets': {
        const page = Number(args.page || 1);
        const cloud = await upstream.listCloudAssets(page).catch((err) => ({
          items: [],
          supported: false,
          note: err instanceof Error ? err.message : String(err),
        }));
        const jobs = store.getJobs().slice(0, 30).map(sanitizeJobForPayload);
        return makeSuccess(
          `当前已同步 ${jobs.length} 条任务记录，云端列表返回 ${cloud.items.length} 项${cloud.note ? `（${cloud.note}）` : ''}。`,
          { cloud, jobs }
        );
      }

      case 'tripo_get_active_account': {
        if (args.refreshHealth) {
          await upstream.connectActiveAccount(false).catch(() => {});
        }
        const health = upstream.getHealth();
        const accounts = enrichPublicAccounts();
        return makeSuccess(
          `当前激活 Tripo 账号：${health.activeAccountLabel}（通道：${health.channel === 'oauth' ? 'Studio OAuth' : 'Platform API v3'}，状态：${health.state}${health.balance?.displayText ? `，积分：${health.balance.displayText}` : ''}）`,
          { health, accounts }
        );
      }

      case 'register_tripo_asset': {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        const localPath = typeof args.localPath === 'string' ? args.localPath.trim() : '';
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : undefined;
        const mode = (args.mode as GenMode | undefined) || 'text';
        const status = (args.status as JobStatus | undefined) || (localPath ? 'completed' : 'unknown');
        const displayUrl = typeof args.displayUrl === 'string' ? args.displayUrl.trim() : undefined;
        const conversationId = typeof args.conversationId === 'string' ? args.conversationId.trim() : undefined;

        if (!taskId && !localPath) {
          return makeError('请至少提供 taskId 或 localPath 之一');
        }

        let linkedPath: string | undefined;
        if (localPath) {
          const linked = store.linkLocalModel({
            path: localPath,
            title: title || basename(localPath),
            taskId: taskId || undefined,
            conversationId,
            source: 'chat',
          });
          if (!linked) {
            return makeError(`未找到受支持的本地 3D 文件：${localPath}`);
          }
          linkedPath = linked.path;
        }

        let job: StudioJob | undefined;
        if (taskId) {
          const active = store.getActiveAccountRuntime().profile;
          const existing = store.getJob(taskId);
          job = store.upsertJob({
            taskId,
            mode: existing?.mode || mode,
            title: title || existing?.title || prompt?.slice(0, 64) || `对话 3D 资产 ${taskId.slice(0, 8)}`,
            prompt: prompt || existing?.prompt,
            channel: existing?.channel || active.authMethod,
            accountId: existing?.accountId || active.id,
            accountLabel: existing?.accountLabel || active.label,
            params: existing?.params || {},
            status,
            progress: status === 'completed' ? 100 : existing?.progress,
            displayUrl: displayUrl || existing?.displayUrl,
            files: existing?.files || [],
            localPreviewPath: linkedPath || existing?.localPreviewPath,
            source: 'chat',
            conversationId: conversationId || existing?.conversationId,
            createdAt: existing?.createdAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });

          if (args.autoDownload !== false && status === 'completed' && !job.localPreviewPath) {
            try {
              const dl = await downloadAndAttachJob(taskId);
              job = dl.job;
              linkedPath = dl.localPath;
            } catch {
              // ignore if remote download unavailable
            }
          }
        }

        return makeSuccess(
          `已同步登记到 Tripo Studio${linkedPath ? `（本地：${basename(linkedPath)}）` : ''}${taskId ? `（任务：${taskId}）` : ''}。`,
          {
            synced: true,
            taskId: taskId || undefined,
            localPath: linkedPath,
            job: job ? sanitizeJobForPayload(job) : undefined,
          }
        );
      }

      // ----------------------------------------------------------------------
      // App-only Tools
      // ----------------------------------------------------------------------
      case 'app_get_state': {
        const scanDir = typeof args.scanDir === 'string' ? args.scanDir : undefined;
        return makeSuccess('OK', {
          health: upstream.getHealth(),
          accounts: enrichPublicAccounts(),
          activeAccountId: store.getActiveAccountId(),
          jobs: store.getJobs().map(sanitizeJobForPayload),
          localModels: buildLocalModelsList(scanDir),
          preferences: store.getPreferences(),
          lastSync: lastSyncSummary,
          dataDir: store.dataDir,
        });
      }

      case 'app_sync_chat_models': {
        const summary = await syncChatAndActiveJobs({
          pollActive: args.pollActive !== false,
          downloadCompleted: args.downloadCompleted !== false,
          forceRetry: Boolean(args.forceRetry),
        });
        return makeSuccess('Synced', {
          summary,
          jobs: store.getJobs().map(sanitizeJobForPayload),
          localModels: buildLocalModelsList(),
          health: upstream.getHealth(),
          accounts: enrichPublicAccounts(),
        });
      }

      case 'app_connect_account': {
        const health = await upstream.connectActiveAccount(Boolean(args.force));
        return makeSuccess('Connected', {
          health,
          accounts: enrichPublicAccounts(),
        });
      }

      case 'app_list_accounts': {
        return makeSuccess('OK', {
          accounts: enrichPublicAccounts(),
          activeAccountId: store.getActiveAccountId(),
          health: upstream.getHealth(),
        });
      }

      case 'app_add_account': {
        const account = store.addAccount({
          label: String(args.label || ''),
          authMethod: args.authMethod as AuthMethod,
          endpoint: typeof args.endpoint === 'string' ? args.endpoint : undefined,
          apiKey: typeof args.apiKey === 'string' ? args.apiKey : undefined,
          proxyUrl: typeof args.proxyUrl === 'string' ? args.proxyUrl : undefined,
        });

        await upstream.disconnect();
        let connectError: string | undefined;
        if (args.connectNow) {
          try {
            await upstream.connectActiveAccount(true);
          } catch (err) {
            connectError = err instanceof Error ? err.message : String(err);
          }
        }

        return makeSuccess('Account added', {
          account,
          accounts: enrichPublicAccounts(),
          activeAccountId: store.getActiveAccountId(),
          health: upstream.getHealth(),
          connectError,
        });
      }

      case 'app_update_account': {
        const accountId = String(args.accountId || '');
        const account = store.updateAccount(accountId, {
          label: typeof args.label === 'string' ? args.label : undefined,
          endpoint: typeof args.endpoint === 'string' ? args.endpoint : undefined,
          apiKey: typeof args.apiKey === 'string' ? args.apiKey : undefined,
          proxyUrl: typeof args.proxyUrl === 'string' ? args.proxyUrl : undefined,
        });
        let connectError: string | undefined;
        if (args.connectNow && accountId === store.getActiveAccountId()) {
          try {
            await upstream.connectActiveAccount(true);
          } catch (err) {
            connectError = err instanceof Error ? err.message : String(err);
          }
        }
        return makeSuccess('Account updated', {
          account,
          accounts: enrichPublicAccounts(),
          health: upstream.getHealth(),
          connectError,
        });
      }

      case 'app_switch_account': {
        const accountId = String(args.accountId || '');
        const acc = store.switchAccount(accountId);
        await upstream.disconnect();

        let connectError: string | undefined;
        if (args.connectNow) {
          try {
            await upstream.connectActiveAccount(true);
          } catch (err) {
            connectError = err instanceof Error ? err.message : String(err);
          }
        }

        return makeSuccess(`Switched to ${acc.label}`, {
          accounts: enrichPublicAccounts(),
          activeAccountId: store.getActiveAccountId(),
          health: upstream.getHealth(),
          connectError,
        });
      }

      case 'app_reauth_account': {
        const accountId = String(args.accountId || '');
        const target = store.getAccountById(accountId);
        if (!target) return makeError(`账号不存在: ${accountId}`);

        if (target.authMethod === 'apikey') {
          if (typeof args.apiKey !== 'string' || !args.apiKey.trim()) {
            return makeError('请提供新的 API Key');
          }
          store.updateAccount(accountId, { apiKey: args.apiKey });
          store.switchAccount(accountId);
          await upstream.disconnect();
          let connectError: string | undefined;
          try {
            await upstream.connectActiveAccount(true);
          } catch (err) {
            connectError = err instanceof Error ? err.message : String(err);
          }
          return makeSuccess('Updated API key', {
            note: '已更新 API Key 并重新校验余额',
            accounts: enrichPublicAccounts(),
            health: upstream.getHealth(),
            connectError,
          });
        }

        store.switchAccount(accountId);
        await upstream.disconnect();
        const cleared = store.clearAccountOAuthCache(accountId);
        let connectError: string | undefined;
        try {
          await upstream.connectActiveAccount(true);
        } catch (err) {
          connectError = err instanceof Error ? err.message : String(err);
        }
        return makeSuccess('Reauth completed', {
          note: cleared.note,
          accounts: enrichPublicAccounts(),
          health: upstream.getHealth(),
          connectError,
        });
      }

      case 'app_delete_account': {
        const accountId = String(args.accountId || '');
        const wasActive = accountId === store.getActiveAccountId();
        const deleted = store.deleteAccount(accountId);
        if (wasActive) {
          await upstream.disconnect();
        }
        return makeSuccess('Deleted', {
          deleted,
          accounts: enrichPublicAccounts(),
          activeAccountId: store.getActiveAccountId(),
          health: upstream.getHealth(),
        });
      }

      case 'app_submit_job': {
        const mode = (args.mode as GenMode) || 'text';
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : undefined;
        const negativePrompt = typeof args.negativePrompt === 'string' ? args.negativePrompt.trim() : undefined;
        const modelVersion =
          typeof args.modelVersion === 'string' && args.modelVersion.trim()
            ? args.modelVersion.trim()
            : store.getPreferences().defaultModelVersion || 'auto';

        const submitInput: SubmitGenerationInput = {
          mode,
          prompt,
          negativePrompt,
          image: args.image as SubmitGenerationInput['image'],
          views: args.views as SubmitGenerationInput['views'],
          modelVersion,
          texture: typeof args.texture === 'boolean' ? args.texture : true,
          pbr: typeof args.pbr === 'boolean' ? args.pbr : true,
          faceLimit: typeof args.faceLimit === 'number' ? args.faceLimit : undefined,
          style: typeof args.style === 'string' ? args.style : undefined,
          seed: typeof args.seed === 'number' ? args.seed : undefined,
        };

        const submitted = await upstream.submitGeneration(submitInput);
        const now = new Date().toISOString();
        const title =
          (typeof args.title === 'string' && args.title.trim()) ||
          (prompt ? prompt.slice(0, 64) : mode === 'image' ? '单图生成 3D' : '多视图生成 3D');

        let job = store.upsertJob({
          taskId: submitted.taskId,
          mode,
          title,
          prompt,
          negativePrompt,
          modelVersion,
          channel: submitted.channel,
          accountId: submitted.accountId,
          accountLabel: submitted.accountLabel,
          params: {
            texture: submitInput.texture,
            pbr: submitInput.pbr,
            faceLimit: submitInput.faceLimit,
            style: submitInput.style,
            seed: submitInput.seed,
          },
          status: submitted.status,
          progress: submitted.status === 'completed' ? 100 : 5,
          displayUrl: submitted.displayUrl,
          remoteModelUrl: submitted.modelUrl,
          files: [],
          source: 'studio',
          createdAt: now,
          updatedAt: now,
        });

        if (job.status === 'completed' && submitted.modelUrl) {
          try {
            const dl = await downloadAndAttachJob(job.taskId, {
              knownModelUrl: submitted.modelUrl,
              preferredTitle: title,
            });
            job = dl.job;
          } catch {
            // allow manual download retry
          }
        }

        return makeSuccess('Submitted', {
          job: sanitizeJobForPayload(job),
          health: upstream.getHealth(),
          accounts: enrichPublicAccounts(),
        });
      }

      case 'app_poll_job': {
        const taskId = String(args.taskId || '').trim();
        if (!taskId) return makeError('缺少 taskId');
        const job = await pollAndSyncJob(taskId, args.autoDownload !== false);
        return makeSuccess('Polled', {
          job: sanitizeJobForPayload(job),
          localModels: buildLocalModelsList(),
          health: upstream.getHealth(),
        });
      }

      case 'app_download_job_asset': {
        const taskId = String(args.taskId || '').trim();
        if (!taskId) return makeError('缺少 taskId');
        const dl = await downloadAndAttachJob(taskId, {
          modelId: typeof args.modelId === 'string' && args.modelId.trim() ? args.modelId.trim() : undefined,
          knownModelUrl: typeof args.knownModelUrl === 'string' ? args.knownModelUrl : undefined,
          preferredTitle: typeof args.title === 'string' ? args.title : undefined,
        });
        return makeSuccess('Downloaded', {
          localPath: dl.localPath,
          filename: dl.filename,
          format: dl.format,
          sizeBytes: dl.sizeBytes,
          job: sanitizeJobForPayload(dl.job),
          localModels: buildLocalModelsList(),
        });
      }

      case 'app_list_cloud_assets': {
        const page = Number(args.page || 1);
        const cloud = await upstream.listCloudAssets(page);
        return makeSuccess('OK', { cloud, health: upstream.getHealth() });
      }

      case 'app_remove_job': {
        const removed = store.removeJob(String(args.taskId || ''));
        return makeSuccess('Removed', { removed, jobs: store.getJobs().map(sanitizeJobForPayload) });
      }

      case 'app_scan_local_models': {
        const scanDir = typeof args.scanDir === 'string' ? args.scanDir : undefined;
        return makeSuccess('OK', { localModels: buildLocalModelsList(scanDir) });
      }

      case 'app_read_model_chunk': {
        const chunk = await store.readModelChunkForPreview({
          filePath: typeof args.filePath === 'string' ? args.filePath : undefined,
          previewToken: typeof args.previewToken === 'string' ? args.previewToken : undefined,
          offset: typeof args.offset === 'number' ? args.offset : 0,
          chunkBytes: typeof args.chunkBytes === 'number' ? args.chunkBytes : 512 * 1024,
          unpackMode: (args.unpackMode as GlbUnpackMode | undefined) ?? 'draco',
        });
        return makeSuccess('OK', chunk as unknown as Record<string, unknown>);
      }

      case 'app_unpack_dropped_glb': {
        const res = await store.receiveDroppedGlbChunk({
          sessionId: String(args.sessionId || ''),
          filename: String(args.filename || 'dropped.glb'),
          chunkIndex: Number(args.chunkIndex ?? 0),
          totalChunks: Number(args.totalChunks ?? 1),
          chunkBase64: String(args.chunkBase64 || ''),
        });
        return makeSuccess('OK', res as unknown as Record<string, unknown>);
      }

      case 'app_export_model': {
        const sourcePath = String(args.sourcePath || '').trim();
        if (!sourcePath) return makeError('缺少源模型路径');
        const targetDir =
          (typeof args.targetDir === 'string' && args.targetDir.trim()) ||
          lastScanResult.workspaces[0] ||
          store.getPreferences().defaultExportDir;
        const preferredName = typeof args.preferredName === 'string' ? args.preferredName : undefined;
        const exported = store.exportModelToDir(sourcePath, targetDir, preferredName);
        return makeSuccess('Exported', {
          ...exported,
          localModels: buildLocalModelsList(),
        });
      }

      case 'app_save_snapshot': {
        const saved = store.saveSnapshotPng(
          String(args.base64Png || ''),
          typeof args.label === 'string' ? args.label : undefined
        );
        return makeSuccess('Saved snapshot', saved as unknown as Record<string, unknown>);
      }

      case 'app_update_preferences': {
        const patch: Partial<StudioPreferences> = {};
        if (args.themeOverride) patch.themeOverride = args.themeOverride as StudioPreferences['themeOverride'];
        if (args.viewportBg) patch.viewportBg = args.viewportBg as StudioPreferences['viewportBg'];
        if (args.lightPreset) patch.lightPreset = args.lightPreset as StudioPreferences['lightPreset'];
        if (typeof args.showGrid === 'boolean') patch.showGrid = args.showGrid;
        if (typeof args.autoRotate === 'boolean') patch.autoRotate = args.autoRotate;
        if (typeof args.autoSyncChatToLocal === 'boolean') patch.autoSyncChatToLocal = args.autoSyncChatToLocal;
        if (typeof args.defaultModelVersion === 'string') patch.defaultModelVersion = args.defaultModelVersion;
        if (typeof args.defaultExportDir === 'string') patch.defaultExportDir = args.defaultExportDir;
        if (typeof args.scanDir === 'string') patch.scanDir = args.scanDir;

        const preferences = store.updatePreferences(patch);
        return makeSuccess('Updated preferences', { preferences });
      }

      default:
        return makeError(`未知工具: ${name}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeError(msg);
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
