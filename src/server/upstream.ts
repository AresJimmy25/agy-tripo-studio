import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type {
  AccountBalance,
  CloudAssetItem,
  GenMode,
  JobStatus,
  ResolvedAccountRuntime,
  UpstreamHealth,
} from './types.js';
import { DEFAULT_ACCOUNT_ID, DEFAULT_API_ENDPOINT, DEFAULT_OAUTH_ENDPOINT } from './store.js';

interface DiscoveredMcpTool {
  name: string;
  description?: string;
  properties: Set<string>;
}

export interface SubmitGenerationInput {
  mode: GenMode;
  prompt?: string;
  negativePrompt?: string;
  /** Single image (for mode='image') */
  image?: {
    filename?: string;
    localPath?: string;
    base64Data?: string;
    url?: string;
  };
  /** Ordered multiview images [front, left, back, right] (for mode='multiview') */
  views?: Array<{
    slot: 'front' | 'left' | 'back' | 'right';
    filename?: string;
    localPath?: string;
    base64Data?: string;
    url?: string;
  }>;
  modelVersion?: string;
  texture?: boolean;
  pbr?: boolean;
  faceLimit?: number;
  style?: string;
  seed?: number;
}

export interface NormalizedTaskStatus {
  taskId: string;
  status: JobStatus;
  progress: number;
  modelUrl?: string;
  previewImageUrl?: string;
  displayUrl?: string;
  error?: string;
  raw?: Record<string, unknown>;
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const TRIPO_ERROR_HINTS: Record<number, string> = {
  2: 'API Key 无效或已过期，请在右上角账号管理中检查密钥',
  1004: '参数格式校验失败，请检查模型版本、提示词或图片格式',
  2002: '任务类型不受当前接口版本支持',
  2003: '输入图片格式不支持或已损坏（支持 PNG / JPG / WEBP）',
  2008: '内容触发安全审核策略，请调整提示词或参考图',
  2010: '当前账号积分余额不足，请充值或切换到其他 Tripo 账号',
  2018: '当前并发任务数已达上限，请稍后再试',
};

function findFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 39421;
      srv.close(() => resolvePort(port));
    });
  });
}

function findCachedMcpRemoteProxy(): string | null {
  try {
    const npxDir = join(homedir(), '.npm', '_npx');
    if (!existsSync(npxDir)) return null;
    for (const hashDir of readdirSync(npxDir)) {
      const candidate = join(npxDir, hashDir, 'node_modules', 'mcp-remote', 'dist', 'proxy.js');
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export function normalizeTripoStatus(raw: unknown): JobStatus {
  if (typeof raw !== 'string' || !raw.trim()) return 'unknown';
  const s = raw.trim().toLowerCase();
  if (['success', 'succeed', 'succeeded', 'completed', 'complete', 'done', 'finished'].includes(s)) return 'completed';
  if (['failed', 'fail', 'error', 'cancelled', 'canceled', 'banned', 'expired', 'timeout'].includes(s)) return 'failed';
  if (['running', 'processing', 'in_progress', 'generating', 'working', 'rendering', 'submit'].includes(s)) return 'running';
  if (['queued', 'waiting', 'pending', 'submitted', 'created', 'init', 'accept', 'admitting'].includes(s)) return 'queued';
  return 'unknown';
}

export function extractJsonPayload(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== 'object') {
    return { raw: result };
  }
  const res = result as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };

  if (res.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent as Record<string, unknown>;
  }

  const textParts = Array.isArray(res.content)
    ? res.content
        .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
        .map((item) => item.text as string)
    : [];

  const combined = textParts.join('\n').trim();
  if (!combined) return {};

  try {
    const parsed = JSON.parse(combined);
    if (parsed && typeof parsed === 'object') {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    // Attempt extracting JSON block inside prose
    const first = combined.indexOf('{');
    const last = combined.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        const sliced = JSON.parse(combined.slice(first, last + 1));
        if (sliced && typeof sliced === 'object') {
          return sliced as Record<string, unknown>;
        }
      } catch {
        // fall through
      }
    }
    return { text: combined };
  }
}

function extractMcpErrorMessage(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const res = result as {
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
  };
  if (!res.isError) return null;
  const texts = Array.isArray(res.content)
    ? res.content.map((c) => c?.text).filter((t): t is string => Boolean(t))
    : [];
  return texts.join(' ') || 'Tripo Studio MCP 上游工具返回错误';
}

function pickString(obj: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function extractUrlFromValue(v: unknown): string | undefined {
  if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) {
    return v.trim();
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const rec = v as Record<string, unknown>;
    return pickString(rec, ['url', 'download_url', 'model_url', 'glb_url', 'href']);
  }
  return undefined;
}

function extractBestModelUrl(data: Record<string, unknown>): string | undefined {
  const output = (data.output && typeof data.output === 'object' ? data.output : undefined) as
    | Record<string, unknown>
    | undefined;
  const result = (data.result && typeof data.result === 'object' ? data.result : undefined) as
    | Record<string, unknown>
    | undefined;

  const candidates: unknown[] = [
    output?.pbr_model,
    output?.model_url,
    output?.model,
    output?.glb_url,
    output?.base_model,
    result?.pbr_model,
    result?.model,
    data.pbr_model,
    data.model_url,
    data.download_url,
    data.glb_url,
    data.model,
  ];

  for (const c of candidates) {
    const url = extractUrlFromValue(c);
    if (url) return url;
  }

  // Fallback regex scan for .glb URL in prose text
  const text = typeof data.text === 'string' ? data.text : '';
  if (text) {
    const m = text.match(/https?:\/\/[^\s"'<>]+\.glb(?:\?[^\s"'<>]*)?/i);
    if (m) return m[0];
  }
  return undefined;
}

function extractPreviewImageUrl(data: Record<string, unknown>): string | undefined {
  const output = (data.output && typeof data.output === 'object' ? data.output : undefined) as
    | Record<string, unknown>
    | undefined;
  const result = (data.result && typeof data.result === 'object' ? data.result : undefined) as
    | Record<string, unknown>
    | undefined;

  for (const c of [
    output?.rendered_image_url,
    output?.rendered_image,
    output?.thumbnail_url,
    result?.rendered_image,
    data.rendered_image_url,
    data.rendered_image,
    data.thumbnail_url,
  ]) {
    const url = extractUrlFromValue(c);
    if (url) return url;
  }
  return undefined;
}

function extractTaskId(payload: Record<string, unknown>): string | undefined {
  const data = (payload.data && typeof payload.data === 'object' ? payload.data : undefined) as
    | Record<string, unknown>
    | undefined;
  const direct =
    pickString(data, ['task_id', 'taskId', 'id', 'generation_id']) ||
    pickString(payload, ['task_id', 'taskId', 'id', 'generation_id']);
  if (direct) return direct;

  const text = typeof payload.text === 'string' ? payload.text : '';
  if (text) {
    const uuidMatch = text.match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
    if (uuidMatch) return uuidMatch[0];
    const idMatch = text.match(/task[_\s-]?id["':\s]+([A-Za-z0-9_-]{8,})/i);
    if (idMatch) return idMatch[1];
  }
  return undefined;
}

function decodeImageBuffer(spec: {
  filename?: string;
  localPath?: string;
  base64Data?: string;
}): { buffer: Buffer; filename: string; mimeType: string; ext: string } {
  let buffer: Buffer;
  let filename = spec.filename || 'reference.png';

  if (spec.localPath) {
    if (!existsSync(spec.localPath)) {
      throw new Error(`参考图不存在: ${spec.localPath}`);
    }
    buffer = readFileSync(spec.localPath);
    filename = basename(spec.localPath);
  } else if (spec.base64Data) {
    const dataUrlMatch = spec.base64Data.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
    const b64 = dataUrlMatch ? dataUrlMatch[2] : spec.base64Data;
    buffer = Buffer.from(b64, 'base64');
    if (dataUrlMatch && !extname(filename)) {
      const subtype = dataUrlMatch[1].split('/')[1]?.replace('jpeg', 'jpg') || 'png';
      filename = `${filename}.${subtype}`;
    }
  } else {
    throw new Error('请提供本地图片路径或上传图片数据');
  }

  if (buffer.length <= 0) {
    throw new Error('参考图文件为空');
  }
  if (buffer.length > 25 * 1024 * 1024) {
    throw new Error('单张参考图不能超过 25 MB');
  }

  const ext = (extname(filename).toLowerCase() || '.png') as string;
  const mimeType = MIME_BY_EXT[ext] || 'image/png';
  return { buffer, filename, mimeType, ext: ext.replace(/^\./, '') };
}

export class TripoUpstreamBridge {
  // OAuth MCP client state
  private mcpClient: Client | null = null;
  private mcpTransport: StdioClientTransport | null = null;
  private mcpConnecting: Promise<Client> | null = null;
  private discoveredTools: DiscoveredMcpTool[] = [];
  private pendingAuthUrl?: string;

  // Shared health & balance cache
  private state: UpstreamHealth['state'] = 'disconnected';
  private lastError?: string;
  private checkedAt: string = new Date().toISOString();
  private balanceCache = new Map<string, AccountBalance>();
  private cloudModelUrlCache = new Map<string, string>();

  private activeRuntime: ResolvedAccountRuntime;
  private readonly resolveActiveRuntime: () => ResolvedAccountRuntime;
  private readonly readApiKey: (accountId: string) => string | null;

  constructor(
    resolveActiveRuntime: () => ResolvedAccountRuntime,
    readApiKey: (accountId: string) => string | null
  ) {
    this.resolveActiveRuntime = resolveActiveRuntime;
    this.readApiKey = readApiKey;
    this.activeRuntime = resolveActiveRuntime();
  }

  getCachedBalance(accountId: string): AccountBalance | undefined {
    return this.balanceCache.get(accountId);
  }

  getHealth(): UpstreamHealth {
    const runtime = this.resolveActiveRuntime();
    const sameAccount = runtime.profile.id === this.activeRuntime.profile.id;
    const channel = runtime.profile.authMethod;
    const defaultEp = channel === 'apikey' ? DEFAULT_API_ENDPOINT : DEFAULT_OAUTH_ENDPOINT;
    const isConnected =
      sameAccount &&
      this.state === 'connected' &&
      (channel === 'apikey' || this.mcpClient !== null);

    return {
      connected: isConnected,
      state: sameAccount ? this.state : 'disconnected',
      channel,
      endpoint: runtime.profile.endpoint || defaultEp,
      toolCount: sameAccount ? (channel === 'oauth' ? this.discoveredTools.length : 4) : 0,
      discoveredTools:
        sameAccount && channel === 'oauth' ? this.discoveredTools.map((t) => t.name) : undefined,
      activeAccountId: runtime.profile.id || DEFAULT_ACCOUNT_ID,
      activeAccountLabel: runtime.profile.label,
      activeAuthMethod: channel,
      balance: this.balanceCache.get(runtime.profile.id),
      pendingAuthUrl: sameAccount ? this.pendingAuthUrl : undefined,
      lastError: sameAccount ? this.lastError : undefined,
      checkedAt: this.checkedAt,
    };
  }

  async disconnect(): Promise<void> {
    this.mcpConnecting = null;
    this.pendingAuthUrl = undefined;
    const prevClient = this.mcpClient;
    const prevTransport = this.mcpTransport;
    this.mcpClient = null;
    this.mcpTransport = null;
    this.discoveredTools = [];
    this.state = 'disconnected';
    this.lastError = undefined;
    this.checkedAt = new Date().toISOString();

    try {
      await prevClient?.close();
    } catch {
      // ignore
    }
    try {
      await prevTransport?.close();
    } catch {
      // ignore
    }
  }

  /**
   * Connect or validate the currently active account (both OAuth MCP and Platform API v3/v2).
   */
  async connectActiveAccount(force = false): Promise<UpstreamHealth> {
    const desired = this.resolveActiveRuntime();
    const accountChanged = desired.profile.id !== this.activeRuntime.profile.id;

    if (force || accountChanged) {
      await this.disconnect();
      this.activeRuntime = desired;
    }

    if (desired.profile.authMethod === 'apikey') {
      await this.checkApiAccountHealth(desired);
      return this.getHealth();
    }

    await this.ensureOAuthConnected(force);
    // Try zero-cost balance lookup if OAuth MCP exposes one
    await this.tryRefreshOAuthBalance().catch(() => {});
    return this.getHealth();
  }

  // --------------------------------------------------------------------------
  // Channel A: Tripo Studio Official OAuth MCP (https://msapi.tripo3d.ai/mcp)
  // --------------------------------------------------------------------------

  private async ensureOAuthConnected(force = false): Promise<Client> {
    const desired = this.resolveActiveRuntime();
    if (desired.profile.authMethod !== 'oauth') {
      throw new Error('当前账号为 Platform API Key 模式，无需 OAuth 连接');
    }
    const accountChanged = desired.profile.id !== this.activeRuntime.profile.id;

    if (force || accountChanged) {
      await this.disconnect();
      this.activeRuntime = desired;
    }
    if (this.mcpClient && this.state === 'connected') {
      return this.mcpClient;
    }
    if (this.mcpConnecting) {
      return this.mcpConnecting;
    }

    this.activeRuntime = desired;
    this.state = 'connecting';
    this.pendingAuthUrl = undefined;
    this.lastError = undefined;
    this.checkedAt = new Date().toISOString();

    this.mcpConnecting = (async () => {
      try {
        const callbackPort = await findFreePort();
        const cachedProxy = findCachedMcpRemoteProxy();
        const endpoint = desired.profile.endpoint || DEFAULT_OAUTH_ENDPOINT;
        const baseArgs = [endpoint, String(callbackPort)];

        const command = cachedProxy ? process.execPath : 'npx';
        const args = cachedProxy ? [cachedProxy, ...baseArgs] : ['-y', 'mcp-remote', ...baseArgs];

        const childEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (typeof v === 'string' && k !== 'MCP_REMOTE_CONFIG_DIR') {
            childEnv[k] = v;
          }
        }
        if (desired.mcpConfigDir) {
          childEnv.MCP_REMOTE_CONFIG_DIR = desired.mcpConfigDir;
        }
        if (desired.profile.proxyUrl) {
          childEnv.HTTPS_PROXY = desired.profile.proxyUrl;
          childEnv.HTTP_PROXY = desired.profile.proxyUrl;
        }

        const transport = new StdioClientTransport({
          command,
          args,
          env: childEnv,
          stderr: 'pipe',
        });

        let stderrTail = '';
        if (transport.stderr) {
          transport.stderr.on('data', (chunk: Buffer | string) => {
            const text = chunk.toString();
            stderrTail = (stderrTail + text).slice(-1600);
            const urlMatch = text.match(/https:\/\/[^\s"'<>]+(?:oauth|authorize|auth|login)[^\s"'<>]*/i);
            if (urlMatch) {
              this.pendingAuthUrl = urlMatch[0].replace(/[.,;)]+$/, '');
              if (this.state === 'connecting') {
                this.state = 'auth_pending';
                this.checkedAt = new Date().toISOString();
              }
            }
          });
        }

        const client = new Client(
          { name: 'tripo-studio-bridge', version: '1.1.0' },
          { capabilities: {} }
        );

        transport.onclose = () => {
          if (this.mcpClient === client) {
            this.mcpClient = null;
            this.mcpTransport = null;
            this.discoveredTools = [];
            this.state = 'disconnected';
            this.checkedAt = new Date().toISOString();
          }
        };

        transport.onerror = (err: Error) => {
          this.lastError = err.message || stderrTail || 'Tripo Studio OAuth 传输异常';
          this.state = 'error';
          this.checkedAt = new Date().toISOString();
        };

        await client.connect(transport);
        const listed = await client.listTools();
        this.discoveredTools = listed.tools.map((t) => {
          const schema = (t.inputSchema ?? {}) as { properties?: Record<string, unknown> };
          return {
            name: t.name,
            description: t.description,
            properties: new Set(Object.keys(schema.properties ?? {})),
          };
        });

        this.mcpClient = client;
        this.mcpTransport = transport;
        this.pendingAuthUrl = undefined;
        this.state = 'connected';
        this.lastError = undefined;
        this.checkedAt = new Date().toISOString();

        if (!this.balanceCache.has(desired.profile.id)) {
          this.balanceCache.set(desired.profile.id, {
            displayText: 'Studio 网页积分已联通',
            checkedAt: this.checkedAt,
          });
        }
        return client;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        this.state = 'error';
        this.checkedAt = new Date().toISOString();
        this.mcpClient = null;
        this.mcpTransport = null;
        throw err;
      } finally {
        this.mcpConnecting = null;
      }
    })();

    return this.mcpConnecting;
  }

  private findOAuthTool(
    intent:
      | 'text'
      | 'image'
      | 'multiview'
      | 'status'
      | 'progress'
      | 'list'
      | 'balance'
      | 'upload'
      | 'upload_grant'
      | 'export'
      | 'get_export'
      | 'get_asset'
  ): DiscoveredMcpTool | undefined {
    const tools = this.discoveredTools;
    const match = (predicate: (low: string, t: DiscoveredMcpTool) => boolean) =>
      tools.find((t) => predicate(t.name.toLowerCase(), t));

    if (intent === 'text') {
      return (
        match((n) => n === 'tripo_text_to_model' || n === 'text_to_model' || n === 'text_to_3d' || n === 'generate_model_from_text') ||
        match((n) => n.includes('text') && (n.includes('model') || n.includes('3d') || n.includes('gen')))
      );
    }
    if (intent === 'image') {
      return (
        match((n) => n === 'tripo_image_to_model' || n === 'image_to_model' || n === 'image_to_3d' || n === 'generate_model_from_image') ||
        match(
          (n) =>
            n.includes('image') &&
            !n.includes('multi') &&
            (n.includes('model') || n.includes('3d') || n.includes('gen'))
        )
      );
    }
    if (intent === 'multiview') {
      return (
        match((n) => n === 'tripo_multiview_to_model' || n === 'multiview_to_model' || n === 'multiview_to_3d') ||
        match((n) => (n.includes('multiview') || n.includes('multi_view')) && (n.includes('model') || n.includes('3d') || n.includes('gen')))
      );
    }
    if (intent === 'status') {
      return (
        match((n) => ['tripo_get_model_task', 'get_task_status', 'get_task', 'check_task', 'task_status', 'get_generation'].includes(n)) ||
        match((n) => (n.includes('model_task') || n.includes('task') || n.includes('job') || n.includes('status')) && !n.includes('image') && !n.includes('cancel') && (n.includes('get') || n.includes('check') || n.includes('status')))
      );
    }
    if (intent === 'progress') {
      return match((n) => n === 'tripo_get_model_task_progress');
    }
    if (intent === 'list') {
      return (
        match((n) => ['tripo_list_model_assets', 'list_assets', 'list_models', 'list_tasks', 'get_assets', 'list_generations'].includes(n)) ||
        match((n) => (n.includes('list') || n.includes('history')) && !n.includes('image') && (n.includes('asset') || n.includes('model') || n.includes('task')))
      );
    }
    if (intent === 'balance') {
      return match((n) => n.includes('balance') || n.includes('credit') || n.includes('account') || n.includes('user'));
    }
    if (intent === 'upload_grant') {
      return match((n) => n === 'tripo_create_image_upload_grant');
    }
    if (intent === 'upload') {
      return match((n) => n === 'tripo_upload_image' || n.includes('upload'));
    }
    if (intent === 'export') {
      return match((n) => n === 'tripo_export_model');
    }
    if (intent === 'get_export') {
      return match((n) => n === 'tripo_get_model_export');
    }
    if (intent === 'get_asset') {
      return match((n) => n === 'tripo_get_model_asset');
    }
    return undefined;
  }

  private async callOAuthTool(toolName: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const client = await this.ensureOAuthConnected(false);
    const result = await client.callTool({ name: toolName, arguments: args });
    const errMsg = extractMcpErrorMessage(result);
    if (errMsg) {
      throw new Error(errMsg);
    }
    return extractJsonPayload(result);
  }

  private async tryRefreshOAuthBalance(): Promise<AccountBalance | undefined> {
    const runtime = this.resolveActiveRuntime();
    if (runtime.profile.authMethod !== 'oauth' || !this.mcpClient) return undefined;
    const balanceTool = this.findOAuthTool('balance');
    if (!balanceTool) return this.balanceCache.get(runtime.profile.id);

    const payload = await this.callOAuthTool(balanceTool.name, {});
    const data = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<string, unknown>;
    const rawBal = data.balance ?? data.credits ?? data.remaining_credits ?? data.credit;
    const numBal = typeof rawBal === 'number' ? rawBal : Number(rawBal);
    const now = new Date().toISOString();
    const info: AccountBalance = Number.isFinite(numBal)
      ? {
          balance: numBal,
          displayText: `${Math.round(numBal).toLocaleString()} Studio 积分`,
          checkedAt: now,
        }
      : {
          displayText: 'Studio 网页积分已联通',
          checkedAt: now,
        };
    this.balanceCache.set(runtime.profile.id, info);
    return info;
  }

  // --------------------------------------------------------------------------
  // Channel B: Tripo Open Platform REST API (v3 default + v2 auto-compat)
  // --------------------------------------------------------------------------

  private isV2Endpoint(endpoint: string): boolean {
    return /\/v2(\/openapi)?$/i.test(endpoint.replace(/\/+$/, ''));
  }

  private getRequiredApiKey(runtime: ResolvedAccountRuntime): string {
    const key = this.readApiKey(runtime.profile.id);
    if (!key) {
      throw new Error('当前 Platform API 账号未找到本地密钥，请在右上角重新保存 API Key');
    }
    return key;
  }

  private async apiRequest(
    runtime: ResolvedAccountRuntime,
    path: string,
    init: { method?: string; body?: unknown; formData?: FormData } = {}
  ): Promise<Record<string, unknown>> {
    const apiKey = this.getRequiredApiKey(runtime);
    const base = (runtime.profile.endpoint || DEFAULT_API_ENDPOINT).replace(/\/+$/, '');
    const url = `${base}${path.startsWith('/') ? path : `/${path}`}`;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
    };
    let body: BodyInit | undefined;
    if (init.formData) {
      body = init.formData;
    } else if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.body);
    }

    const res = await fetch(url, {
      method: init.method || 'GET',
      headers,
      body,
    });

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      const json = JSON.parse(text);
      if (json && typeof json === 'object') {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      parsed = { text };
    }

    const code = typeof parsed.code === 'number' ? parsed.code : undefined;
    if (!res.ok || (code !== undefined && code !== 0)) {
      const hint = code !== undefined ? TRIPO_ERROR_HINTS[code] : undefined;
      const rawMsg =
        pickString(parsed, ['message', 'error', 'detail', 'suggestion']) ||
        `HTTP ${res.status}`;
      throw new Error(hint ? `${hint}（code=${code}: ${rawMsg}）` : `Tripo API 请求失败 (${res.status}): ${rawMsg}`);
    }

    return parsed;
  }

  private async checkApiAccountHealth(runtime: ResolvedAccountRuntime): Promise<AccountBalance> {
    this.activeRuntime = runtime;
    this.state = 'connecting';
    this.lastError = undefined;
    this.checkedAt = new Date().toISOString();

    try {
      const endpoint = runtime.profile.endpoint || DEFAULT_API_ENDPOINT;
      const balancePath = this.isV2Endpoint(endpoint) ? '/user/balance' : '/account/balance';
      const payload = await this.apiRequest(runtime, balancePath, { method: 'GET' });
      const data = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<
        string,
        unknown
      >;

      const balance = typeof data.balance === 'number' ? data.balance : Number(data.balance);
      const frozen = typeof data.frozen === 'number' ? data.frozen : Number(data.frozen || 0);
      const currency = pickString(data, ['currency']) || 'USD';
      const balanceAmount = pickString(data, ['balance_amount']);
      const frozenAmount = pickString(data, ['frozen_amount']);

      const displayText = Number.isFinite(balance)
        ? balanceAmount
          ? `${balance.toLocaleString()} 积分 ($${balanceAmount})`
          : `${balance.toLocaleString()} API 积分`
        : 'Platform API 已联通';

      const info: AccountBalance = {
        balance: Number.isFinite(balance) ? balance : undefined,
        frozen: Number.isFinite(frozen) ? frozen : undefined,
        currency,
        balanceAmount,
        frozenAmount,
        displayText,
        checkedAt: new Date().toISOString(),
      };

      this.balanceCache.set(runtime.profile.id, info);
      this.state = 'connected';
      this.lastError = undefined;
      this.checkedAt = info.checkedAt;
      return info;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state = 'error';
      this.lastError = msg;
      this.checkedAt = new Date().toISOString();
      throw err;
    }
  }

  private async uploadImageToPlatformApi(
    runtime: ResolvedAccountRuntime,
    spec: { filename?: string; localPath?: string; base64Data?: string; url?: string }
  ): Promise<{ token?: string; url?: string; ext: string }> {
    if (spec.url && /^https?:\/\//i.test(spec.url)) {
      const ext = extname(spec.url.split('?')[0]).replace(/^\./, '').toLowerCase() || 'png';
      return { url: spec.url, ext };
    }

    const decoded = decodeImageBuffer(spec);
    const formData = new FormData();
    formData.append('file', new Blob([new Uint8Array(decoded.buffer)], { type: decoded.mimeType }), decoded.filename);

    const endpoint = runtime.profile.endpoint || DEFAULT_API_ENDPOINT;
    const uploadPath = this.isV2Endpoint(endpoint) ? '/upload' : '/files';
    const payload = await this.apiRequest(runtime, uploadPath, {
      method: 'POST',
      formData,
    });
    const data = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<
      string,
      unknown
    >;
    const token = pickString(data, ['file_token', 'image_token', 'token', 'id']);
    if (!token) {
      throw new Error('Tripo 文件上传成功但未返回 file_token');
    }
    return { token, ext: decoded.ext };
  }

  // --------------------------------------------------------------------------
  // Unified Dual-Channel Operations (Generate / Status / Cloud Assets / Download)
  // --------------------------------------------------------------------------

  async submitGeneration(input: SubmitGenerationInput): Promise<{
    taskId: string;
    channel: 'oauth' | 'apikey';
    accountId: string;
    accountLabel: string;
    status: JobStatus;
    displayUrl?: string;
    modelUrl?: string;
    raw?: Record<string, unknown>;
  }> {
    const runtime = this.resolveActiveRuntime();
    if (runtime.profile.authMethod === 'apikey') {
      return this.submitViaPlatformApi(runtime, input);
    }
    return this.submitViaOAuthMcp(runtime, input);
  }

  private async submitViaPlatformApi(
    runtime: ResolvedAccountRuntime,
    input: SubmitGenerationInput
  ): Promise<{
    taskId: string;
    channel: 'apikey';
    accountId: string;
    accountLabel: string;
    status: JobStatus;
    displayUrl?: string;
    modelUrl?: string;
    raw?: Record<string, unknown>;
  }> {
    const endpoint = runtime.profile.endpoint || DEFAULT_API_ENDPOINT;
    const v2 = this.isV2Endpoint(endpoint);
    const model = input.modelVersion && input.modelVersion !== 'auto' ? input.modelVersion : 'v3.5-20261108';
    const texture = input.texture ?? true;
    const pbr = input.pbr ?? true;

    let payload: Record<string, unknown>;

    if (input.mode === 'text') {
      const prompt = (input.prompt || '').trim();
      if (!prompt) throw new Error('文生 3D 模式必须填写提示词');

      if (v2) {
        const body: Record<string, unknown> = {
          type: 'text_to_model',
          prompt,
          model_version: model,
          texture,
          pbr,
        };
        if (input.negativePrompt?.trim()) body.negative_prompt = input.negativePrompt.trim();
        if (input.faceLimit && input.faceLimit > 0) body.face_limit = input.faceLimit;
        if (input.style?.trim()) body.style = input.style.trim();
        if (typeof input.seed === 'number' && Number.isFinite(input.seed)) body.model_seed = input.seed;
        payload = await this.apiRequest(runtime, '/task', { method: 'POST', body });
      } else {
        const body: Record<string, unknown> = {
          prompt,
          model,
          texture,
          pbr,
        };
        if (input.negativePrompt?.trim()) body.negative_prompt = input.negativePrompt.trim();
        if (input.faceLimit && input.faceLimit > 0) body.face_limit = input.faceLimit;
        if (input.style?.trim()) body.style = input.style.trim();
        if (typeof input.seed === 'number' && Number.isFinite(input.seed)) body.model_seed = input.seed;
        payload = await this.apiRequest(runtime, '/generation/text-to-model', { method: 'POST', body });
      }
    } else if (input.mode === 'image') {
      if (!input.image) throw new Error('图生 3D 模式请先选择或拖拽一张参考图');
      const uploaded = await this.uploadImageToPlatformApi(runtime, input.image);

      if (v2) {
        const fileObj = uploaded.token
          ? { type: uploaded.ext, file_token: uploaded.token }
          : { type: uploaded.ext, url: uploaded.url };
        const body: Record<string, unknown> = {
          type: 'image_to_model',
          file: fileObj,
          model_version: model,
          texture,
          pbr,
        };
        if (input.faceLimit && input.faceLimit > 0) body.face_limit = input.faceLimit;
        if (input.style?.trim()) body.style = input.style.trim();
        if (typeof input.seed === 'number' && Number.isFinite(input.seed)) body.model_seed = input.seed;
        payload = await this.apiRequest(runtime, '/task', { method: 'POST', body });
      } else {
        const body: Record<string, unknown> = {
          input: uploaded.token || uploaded.url,
          model,
          texture,
          pbr,
        };
        if (input.faceLimit && input.faceLimit > 0) body.face_limit = input.faceLimit;
        if (input.style?.trim()) body.style = input.style.trim();
        if (typeof input.seed === 'number' && Number.isFinite(input.seed)) body.model_seed = input.seed;
        payload = await this.apiRequest(runtime, '/generation/image-to-model', { method: 'POST', body });
      }
    } else {
      const views = input.views ?? [];
      if (views.length < 2) {
        throw new Error('多视图 3D 模式请至少提供 2 张不同角度参考图（如前视图 + 侧/背视图）');
      }
      // Order strictly as [front, left, back, right] per Tripo spec
      const slotOrder: Array<'front' | 'left' | 'back' | 'right'> = ['front', 'left', 'back', 'right'];
      const filesArr: Array<Record<string, unknown>> = [];
      for (const slot of slotOrder) {
        const found = views.find((v) => v.slot === slot);
        if (!found) {
          filesArr.push({});
          continue;
        }
        const up = await this.uploadImageToPlatformApi(runtime, found);
        filesArr.push(up.token ? { type: up.ext, file_token: up.token } : { type: up.ext, url: up.url });
      }

      if (v2) {
        const body: Record<string, unknown> = {
          type: 'multiview_to_model',
          files: filesArr,
          model_version: model,
          texture,
          pbr,
        };
        if (input.faceLimit && input.faceLimit > 0) body.face_limit = input.faceLimit;
        if (typeof input.seed === 'number' && Number.isFinite(input.seed)) body.model_seed = input.seed;
        payload = await this.apiRequest(runtime, '/task', { method: 'POST', body });
      } else {
        const body: Record<string, unknown> = {
          files: filesArr,
          model,
          texture,
          pbr,
        };
        if (input.faceLimit && input.faceLimit > 0) body.face_limit = input.faceLimit;
        if (typeof input.seed === 'number' && Number.isFinite(input.seed)) body.model_seed = input.seed;
        payload = await this.apiRequest(runtime, '/generation/multiview-to-model', { method: 'POST', body });
      }
    }

    const taskId = extractTaskId(payload);
    if (!taskId) {
      throw new Error(`Tripo API 提交后未返回 task_id：${JSON.stringify(payload).slice(0, 220)}`);
    }

    this.state = 'connected';
    this.lastError = undefined;
    this.checkedAt = new Date().toISOString();

    return {
      taskId,
      channel: 'apikey',
      accountId: runtime.profile.id,
      accountLabel: runtime.profile.label,
      status: 'queued',
      raw: payload,
    };
  }

  private async submitViaOAuthMcp(
    runtime: ResolvedAccountRuntime,
    input: SubmitGenerationInput
  ): Promise<{
    taskId: string;
    channel: 'oauth';
    accountId: string;
    accountLabel: string;
    status: JobStatus;
    displayUrl?: string;
    modelUrl?: string;
    raw?: Record<string, unknown>;
  }> {
    await this.ensureOAuthConnected(false);
    const tool = this.findOAuthTool(input.mode);
    if (!tool) {
      const available = this.discoveredTools.map((t) => t.name).join(', ') || '（无）';
      throw new Error(
        `Tripo Studio MCP 当前未发现适配 "${input.mode}" 的工具。已发现工具：${available}`
      );
    }

    const props = tool.properties;
    const args: Record<string, unknown> = {};
    const setIfSupported = (names: string[], value: unknown) => {
      if (value === undefined || value === null || value === '') return;
      for (const n of names) {
        if (props.size === 0 || props.has(n)) {
          args[n] = value;
          return;
        }
      }
    };

    if (props.has('idempotency_key')) {
      args.idempotency_key = `tripo-${randomUUID()}`;
    }

    const rawModel = input.modelVersion && input.modelVersion !== 'auto' ? input.modelVersion.trim() : '';
    const isSmartMesh = /^(nexus|p1|p2)/i.test(rawModel);
    if (props.has('family')) {
      args.family = isSmartMesh ? 'smart_mesh' : 'hd';
    }
    if (props.has('model_version')) {
      if (rawModel) {
        args.model_version = rawModel;
      } else {
        args.model_version = isSmartMesh ? 'Nexus-v2.0-20260801' : 'v3.5-20261108';
      }
    }

    if (input.mode === 'text') {
      const prompt = (input.prompt || '').trim();
      if (!prompt) throw new Error('文生 3D 模式必须填写提示词');
      setIfSupported(['prompt_text', 'prompt', 'text', 'description'], prompt);
      if (input.negativePrompt?.trim() && !isSmartMesh) {
        setIfSupported(['negative_prompt', 'negativePrompt'], input.negativePrompt.trim());
      }
    } else if (input.mode === 'image') {
      if (!input.image) throw new Error('图生 3D 模式请先选择参考图');
      const imgVal = await this.resolveOAuthImageInput(input.image);
      setIfSupported(['image_key', 'image', 'image_url', 'image_path', 'input', 'file', 'file_path', 'url'], imgVal);
      if (input.prompt?.trim()) {
        setIfSupported(['prompt_text', 'prompt', 'text'], input.prompt.trim());
      }
    } else {
      const views = input.views ?? [];
      if (views.length < 2) throw new Error('多视图 3D 至少需要 2 张不同角度参考图');
      const resolvedMap: Record<string, string> = {};
      const resolvedList: string[] = [];
      for (const v of views) {
        const val = await this.resolveOAuthImageInput(v);
        resolvedMap[v.slot] = val;
        resolvedList.push(val);
      }
      if (props.has('front') || props.has('front_image')) {
        setIfSupported(['front', 'front_image', 'front_url'], resolvedMap.front);
        setIfSupported(['left', 'left_image', 'left_url'], resolvedMap.left);
        setIfSupported(['back', 'back_image', 'back_url'], resolvedMap.back);
        setIfSupported(['right', 'right_image', 'right_url'], resolvedMap.right);
      } else {
        setIfSupported(['images', 'files', 'image_urls', 'image_paths', 'inputs'], resolvedList);
      }
    }

    if (input.modelVersion && input.modelVersion !== 'auto' && !args.model_version) {
      setIfSupported(['model', 'model_version', 'version'], input.modelVersion);
    }
    const textureEnabled = input.texture ?? true;
    setIfSupported(['texture', 'with_texture'], textureEnabled);
    if (textureEnabled) {
      if (input.pbr !== undefined) setIfSupported(['pbr', 'enable_pbr'], input.pbr);
      if (props.has('delight')) args.delight = true;
    }
    if (input.faceLimit && input.faceLimit > 0) setIfSupported(['face_limit', 'faceLimit', 'polycount'], input.faceLimit);
    if (input.style?.trim()) setIfSupported(['style'], input.style.trim());
    if (typeof input.seed === 'number' && Number.isFinite(input.seed)) {
      setIfSupported(['model_seed', 'seed'], input.seed);
    }

    const payload = await this.callOAuthTool(tool.name, args);
    const data = (
      (payload.task && typeof payload.task === 'object' ? payload.task : undefined) ||
      (payload.data && typeof payload.data === 'object' ? payload.data : undefined) ||
      payload
    ) as Record<string, unknown>;
    const taskId = extractTaskId(data) || extractTaskId(payload) || `tripo_${Date.now()}`;
    const status = normalizeTripoStatus(data.status ?? payload.status) || 'queued';
    const modelUrl = extractBestModelUrl(data) || extractBestModelUrl(payload);
    const displayUrl = pickString(data, ['display_url', 'studio_url', 'share_url']) || 'https://studio.tripo3d.ai';

    return {
      taskId,
      channel: 'oauth',
      accountId: runtime.profile.id,
      accountLabel: runtime.profile.label,
      status: status === 'unknown' ? (modelUrl ? 'completed' : 'queued') : status,
      displayUrl,
      modelUrl,
      raw: payload,
    };
  }

  private async resolveOAuthImageInput(spec: {
    filename?: string;
    localPath?: string;
    base64Data?: string;
    url?: string;
  }): Promise<string> {
    if (spec.url && /^https?:\/\//i.test(spec.url)) return spec.url;

    // Channel A (Studio OAuth MCP): prefer tripo_create_image_upload_grant + direct HTTPS PUT
    const grantTool = this.findOAuthTool('upload_grant');
    if (grantTool && (spec.localPath || spec.base64Data)) {
      let buf: Buffer;
      let mime = 'image/png';
      if (spec.localPath) {
        buf = readFileSync(spec.localPath);
        const ext = extname(spec.localPath).toLowerCase();
        mime = MIME_BY_EXT[ext] || 'image/png';
      } else {
        const raw = spec.base64Data || '';
        const m = raw.match(/^data:(image\/[a-z+]+);base64,(.+)$/i);
        if (m) {
          mime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
          buf = Buffer.from(m[2], 'base64');
        } else {
          const ext = extname(spec.filename || 'ref.png').toLowerCase();
          mime = MIME_BY_EXT[ext] || 'image/png';
          buf = Buffer.from(raw, 'base64');
        }
      }
      const grantRes = await this.callOAuthTool(grantTool.name, {
        content_type: mime,
        size_bytes: buf.byteLength,
      });
      const g = (
        (grantRes.upload_grant && typeof grantRes.upload_grant === 'object' ? grantRes.upload_grant : undefined) ||
        (grantRes.data && typeof grantRes.data === 'object' ? grantRes.data : undefined) ||
        grantRes
      ) as Record<string, unknown>;
      const uploadUrl = pickString(g, ['upload_url', 'url']);
      const objectKey = pickString(g, ['object_key', 'resource_key', 'file_token', 'key']);
      if (uploadUrl && objectKey) {
        const reqHeaders: Record<string, string> = { 'Content-Type': mime };
        if (g.required_headers && typeof g.required_headers === 'object') {
          for (const [hk, hv] of Object.entries(g.required_headers as Record<string, unknown>)) {
            if (typeof hv === 'string') reqHeaders[hk] = hv;
          }
        }
        const putRes = await fetch(uploadUrl, {
          method: 'PUT',
          headers: reqHeaders,
          body: new Uint8Array(buf),
        });
        if (!putRes.ok) {
          throw new Error(`Tripo Studio 图片上传失败（HTTP ${putRes.status}）`);
        }
        return objectKey;
      }
    }

    // Legacy fallback: direct upload tool accepting local path
    const uploadTool = this.findOAuthTool('upload');
    if (uploadTool && (spec.localPath || spec.base64Data)) {
      try {
        const upArgs: Record<string, unknown> = {};
        if (spec.localPath && (uploadTool.properties.has('file_path') || uploadTool.properties.has('path'))) {
          upArgs[uploadTool.properties.has('file_path') ? 'file_path' : 'path'] = spec.localPath;
          const upRes = await this.callOAuthTool(uploadTool.name, upArgs);
          const tok = pickString(upRes, ['file_token', 'image_token', 'object_key', 'url', 'id']);
          if (tok) return tok;
        }
      } catch {
        // fallback to path / data URI
      }
    }

    if (spec.localPath) return spec.localPath;
    if (spec.base64Data) {
      if (spec.base64Data.startsWith('data:image/')) return spec.base64Data;
      const ext = extname(spec.filename || 'ref.png').toLowerCase();
      const mime = MIME_BY_EXT[ext] || 'image/png';
      return `data:${mime};base64,${spec.base64Data}`;
    }
    throw new Error('缺少有效的参考图输入');
  }

  private async exportOAuthModelToUrl(modelId: string): Promise<string | undefined> {
    await this.ensureOAuthConnected(false);
    const exportTool = this.findOAuthTool('export');
    const getExportTool = this.findOAuthTool('get_export');
    const statusTool = this.findOAuthTool('status');
    if (!modelId || !exportTool || !getExportTool || !statusTool) {
      return undefined;
    }

    const key = statusTool.properties.has('task_id')
      ? 'task_id'
      : statusTool.properties.has('taskId')
        ? 'taskId'
        : statusTool.properties.has('generation_id')
          ? 'generation_id'
          : 'id';

    const expRes = await this.callOAuthTool(exportTool.name, {
      idempotency_key: `export-glb-${modelId}`,
      source_model_id: modelId,
      format: 'glb',
    });
    const expTask = (
      (expRes.task && typeof expRes.task === 'object' ? expRes.task : undefined) ||
      expRes
    ) as Record<string, unknown>;
    const directUrl = extractBestModelUrl(expTask) || extractBestModelUrl(expRes);
    if (directUrl) return directUrl;

    const expTaskId = extractTaskId(expTask) || extractTaskId(expRes);
    if (!expTaskId) return undefined;

    for (let poll = 0; poll < 40; poll++) {
      const expStateRes = await this.callOAuthTool(statusTool.name, { [key]: expTaskId });
      const expState = (
        (expStateRes.task && typeof expStateRes.task === 'object' ? expStateRes.task : undefined) ||
        expStateRes
      ) as Record<string, unknown>;
      const expStatus = normalizeTripoStatus(expState.status);
      const exportId = pickString(expState, ['export_id']);
      if (expStatus === 'completed' && exportId) {
        const expObjRes = await this.callOAuthTool(getExportTool.name, { export_id: exportId });
        const expObj = (
          (expObjRes.export && typeof expObjRes.export === 'object' ? expObjRes.export : undefined) ||
          (expObjRes.model_export && typeof expObjRes.model_export === 'object' ? expObjRes.model_export : undefined) ||
          (expObjRes.data && typeof expObjRes.data === 'object' ? expObjRes.data : undefined) ||
          expObjRes
        ) as Record<string, unknown>;
        return (
          extractBestModelUrl(expObj) ||
          extractBestModelUrl(expObjRes) ||
          pickString(expObj, ['download_url', 'file_url', 'url'])
        );
      }
      if (expStatus === 'failed') break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    return undefined;
  }

  async getTaskStatus(taskId: string): Promise<NormalizedTaskStatus> {
    const runtime = this.resolveActiveRuntime();

    if (runtime.profile.authMethod === 'apikey') {
      const endpoint = runtime.profile.endpoint || DEFAULT_API_ENDPOINT;
      const path = this.isV2Endpoint(endpoint)
        ? `/task/${encodeURIComponent(taskId)}`
        : `/tasks/${encodeURIComponent(taskId)}`;
      const payload = await this.apiRequest(runtime, path, { method: 'GET' });
      const data = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<
        string,
        unknown
      >;
      const status = normalizeTripoStatus(data.status);
      const progress =
        typeof data.progress === 'number'
          ? Math.max(0, Math.min(100, Math.round(data.progress)))
          : status === 'completed'
            ? 100
            : status === 'running'
              ? 45
              : 0;

      return {
        taskId,
        status,
        progress,
        modelUrl: extractBestModelUrl(data),
        previewImageUrl: extractPreviewImageUrl(data),
        displayUrl: pickString(data, ['display_url', 'studio_url']) || undefined,
        error: status === 'failed' ? pickString(data, ['error', 'message', 'reason']) || '任务执行失败' : undefined,
        raw: data,
      };
    }

    // OAuth MCP channel
    await this.ensureOAuthConnected(false);
    const statusTool = this.findOAuthTool('status');
    if (!statusTool) {
      throw new Error('Tripo Studio MCP 未提供任务状态查询工具');
    }
    const key = statusTool.properties.has('task_id')
      ? 'task_id'
      : statusTool.properties.has('taskId')
        ? 'taskId'
        : statusTool.properties.has('generation_id')
          ? 'generation_id'
          : 'id';

    const payload = await this.callOAuthTool(statusTool.name, { [key]: taskId });
    const data = (
      (payload.task && typeof payload.task === 'object' ? payload.task : undefined) ||
      (payload.data && typeof payload.data === 'object' ? payload.data : undefined) ||
      payload
    ) as Record<string, unknown>;
    const status = normalizeTripoStatus(data.status ?? payload.status);
    let progress =
      typeof data.progress === 'number'
        ? Math.max(0, Math.min(100, Math.round(data.progress)))
        : typeof data.percentage === 'number'
          ? Math.max(0, Math.min(100, Math.round(data.percentage)))
          : status === 'completed'
            ? 100
            : status === 'running'
              ? 50
              : 0;

    let modelUrl = extractBestModelUrl(data) || extractBestModelUrl(payload);
    let previewImageUrl = extractPreviewImageUrl(data) || extractPreviewImageUrl(payload);

    // Tripo Studio OAuth MCP returns model_ids[] on succeeded generation tasks; trigger/fetch GLB export
    if (status === 'completed' && !modelUrl) {
      const modelIds = Array.isArray(data.model_ids)
        ? data.model_ids.filter((x): x is string => typeof x === 'string' && x.length > 0)
        : [];
      const modelId = modelIds[0];
      const exportTool = this.findOAuthTool('export');
      const getExportTool = this.findOAuthTool('get_export');
      const getAssetTool = this.findOAuthTool('get_asset');
      if (modelId && getAssetTool && !previewImageUrl) {
        try {
          const assetPayload = await this.callOAuthTool(getAssetTool.name, { model_id: modelId });
          const assetObj = (
            (assetPayload.model && typeof assetPayload.model === 'object' ? assetPayload.model : undefined) ||
            (assetPayload.asset && typeof assetPayload.asset === 'object' ? assetPayload.asset : undefined) ||
            assetPayload
          ) as Record<string, unknown>;
          previewImageUrl = extractPreviewImageUrl(assetObj) || extractPreviewImageUrl(assetPayload) || previewImageUrl;
        } catch {
          // ignore preview fetch failures
        }
      }
      if (modelId) {
        try {
          modelUrl = await this.exportOAuthModelToUrl(modelId);
        } catch {
          // keep completed status even if auto-export is still settling
        }
      }
    }

    return {
      taskId,
      status,
      progress,
      modelUrl,
      previewImageUrl,
      displayUrl: pickString(data, ['display_url', 'studio_url']) || 'https://studio.tripo3d.ai',
      error: status === 'failed' ? pickString(data, ['error', 'message', 'failure_reason']) || '任务执行失败' : undefined,
      raw: data,
    };
  }

  async listCloudAssets(page = 1, pageSize = 24): Promise<{ items: CloudAssetItem[]; supported: boolean; note?: string }> {
    const runtime = this.resolveActiveRuntime();
    if (runtime.profile.authMethod === 'apikey') {
      return {
        items: [],
        supported: false,
        note: 'Platform API Key 通道不提供云端历史资产列表接口，已完成任务将自动保存在本地「任务」与「本地」归档中；切换到 Tripo Studio OAuth 账号可拉取网页端云库。',
      };
    }

    await this.ensureOAuthConnected(false);
    const listTool = this.findOAuthTool('list');
    if (!listTool) {
      return {
        items: [],
        supported: false,
        note: '当前 Tripo Studio MCP 工具集中未发现云库列表接口，所有由工作台与对话生成的资产均已保存在本地归档中。',
      };
    }

    const args: Record<string, unknown> = {};
    if (listTool.properties.has('page')) args.page = page;
    if (listTool.properties.has('page_size')) args.page_size = pageSize;
    if (listTool.properties.has('limit')) args.limit = pageSize;

    const payload = await this.callOAuthTool(listTool.name, args);
    const rawList = (
      Array.isArray(payload.assets)
        ? payload.assets
        : Array.isArray(payload.items)
          ? payload.items
          : Array.isArray(payload.tasks)
            ? payload.tasks
            : Array.isArray(payload.models)
              ? payload.models
              : Array.isArray(payload.data)
                ? payload.data
                : []
    ) as Array<Record<string, unknown>>;

    const items: CloudAssetItem[] = rawList
      .map((item, idx) => {
        const taskId = pickString(item, ['task_id', 'source_task_id', 'generation_task_id']);
        const modelId = pickString(item, ['model_id', 'asset_id']);
        const id = taskId || modelId || pickString(item, ['id']) || `cloud_${idx}`;
        const title = pickString(item, ['name', 'title', 'prompt']) || `云端模型 ${id.slice(0, 8)}`;
        const remoteUrl = extractBestModelUrl(item);
        if (remoteUrl) {
          this.cloudModelUrlCache.set(id, remoteUrl);
          if (modelId) this.cloudModelUrlCache.set(modelId, remoteUrl);
        }
        return {
          id,
          taskId,
          modelId,
          title: title.slice(0, 80),
          mode: pickString(item, ['type', 'mode']),
          status: pickString(item, ['status']),
          createdAt: pickString(item, ['created_at', 'createdAt', 'updated_at']),
          thumbnailUrl: extractPreviewImageUrl(item),
          displayUrl: pickString(item, ['display_url', 'studio_url']) || 'https://studio.tripo3d.ai',
        };
      })
      .filter((x) => Boolean(x.id));

    return { items, supported: true };
  }

  async downloadTaskModel(opts: {
    taskId: string;
    modelId?: string;
    targetDir: string;
    knownModelUrl?: string;
    preferredTitle?: string;
  }): Promise<{
    localPath: string;
    filename: string;
    format: string;
    sizeBytes: number;
    displayUrl?: string;
    modelUrl: string;
  }> {
    let modelUrl =
      opts.knownModelUrl ||
      this.cloudModelUrlCache.get(opts.taskId) ||
      (opts.modelId ? this.cloudModelUrlCache.get(opts.modelId) : undefined);
    let displayUrl: string | undefined;
    const runtime = this.resolveActiveRuntime();

    if (!modelUrl) {
      if (opts.modelId && runtime.profile.authMethod === 'oauth') {
        try {
          modelUrl = await this.exportOAuthModelToUrl(opts.modelId);
          displayUrl = 'https://studio.tripo3d.ai';
        } catch {
          // fall through to task status lookup
        }
      }

      if (!modelUrl) {
        let taskErr: unknown;
        try {
          const status = await this.getTaskStatus(opts.taskId);
          if (status.status !== 'completed' && !status.modelUrl) {
            taskErr = new Error(`任务尚未完成（当前状态：${status.status}，进度 ${status.progress}%）`);
          } else {
            modelUrl = status.modelUrl;
            displayUrl = status.displayUrl;
          }
        } catch (err) {
          taskErr = err;
        }

        // Cloud list items on OAuth channel may pass a model_id as taskId
        if (!modelUrl && runtime.profile.authMethod === 'oauth') {
          const candidateModelId = opts.modelId || opts.taskId;
          try {
            modelUrl = await this.exportOAuthModelToUrl(candidateModelId);
            displayUrl = displayUrl || 'https://studio.tripo3d.ai';
          } catch {
            if (taskErr) throw taskErr;
          }
        } else if (!modelUrl && taskErr) {
          throw taskErr;
        }
      }
    }

    if (!modelUrl) {
      throw new Error('该任务结果中未包含可下载的 3D 模型地址');
    }

    const res = await fetch(modelUrl);
    if (!res.ok) {
      // Retry once by refreshing status / export in case presigned CDN link expired
      if (opts.knownModelUrl || this.cloudModelUrlCache.has(opts.taskId)) {
        this.cloudModelUrlCache.delete(opts.taskId);
        if (opts.modelId) this.cloudModelUrlCache.delete(opts.modelId);
        return this.downloadTaskModel({
          ...opts,
          knownModelUrl: undefined,
        });
      }
      throw new Error(`下载 Tripo 3D 模型失败 (HTTP ${res.status})`);
    }

    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (buf.length <= 0) {
      throw new Error('下载到的 3D 模型文件为空');
    }

    const urlPath = modelUrl.split('?')[0];
    const urlExt = extname(urlPath).toLowerCase().replace('.', '');
    const format = ['glb', 'gltf', 'obj', 'stl', 'fbx'].includes(urlExt) ? urlExt : 'glb';
    const stem =
      (opts.preferredTitle || '')
        .trim()
        .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 48) || `tripo_${opts.taskId.slice(0, 10)}`;
    const filename = `${stem}_pbr.${format}`;
    const localPath = join(opts.targetDir, filename);

    writeFileSync(localPath, buf);

    return {
      localPath,
      filename,
      format,
      sizeBytes: buf.length,
      displayUrl,
      modelUrl,
    };
  }
}
