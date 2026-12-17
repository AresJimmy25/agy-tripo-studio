import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  StudioViewport,
  inspectGlbExtensions,
  type CameraPreset,
  type MeshTelemetry,
  type ShadingMode,
} from './viewport.js';
import {
  STARTER_PROMPTS,
  formatCompactNum,
  renderAccountModalBody,
  renderAccountPopover,
  renderCreatorFooter,
  renderCreatorPanel,
  renderExportModalBody,
  renderRightRail,
  renderSettingsModalBody,
  type CreatorFormState,
  type UploadedImageDraft,
} from './panels.js';
import type {
  AccountPublicInfo,
  AuthMethod,
  CloudAssetItem,
  GenMode,
  LightPreset,
  LocalModelEntry,
  StudioBootstrapPayload,
  StudioJob,
  StudioPreferences,
  ThemeOverride,
  UpstreamHealth,
  ViewportBg,
} from '../server/types.js';

const app = new App({ name: 'Tripo Studio', version: '1.1.0' }, {});

let hostTheme: 'dark' | 'light' = 'dark';
let canMessageHost = false;
let canOpenLinks = false;
let dataDir = '';

let currentMode: GenMode = 'text';
let rightTab: 'jobs' | 'cloud' | 'local' = 'jobs';
let jobFilter: 'all' | 'chat' | 'studio' | 'active' = 'all';
let localFilter: 'all' | 'chat' | 'download' | 'workspace' = 'all';

let activeTaskId: string | undefined;
let activeLocalPath: string | undefined;
let activeModelName = '雕塑画廊展台';
let submitting = false;
let syncing = false;
let cloudLoading = false;
let activeLoadGen = 0;
let bootstrapApplied = false;

let accounts: AccountPublicInfo[] = [];
let health: UpstreamHealth = {
  connected: false,
  state: 'disconnected',
  channel: 'oauth',
  endpoint: 'https://msapi.tripo3d.ai/mcp',
  toolCount: 0,
  activeAccountId: 'default-studio',
  activeAccountLabel: 'Tripo Studio 主账号',
  activeAuthMethod: 'oauth',
  checkedAt: new Date().toISOString(),
};
let jobs: StudioJob[] = [];
let localModels: LocalModelEntry[] = [];
let cloudAssets: CloudAssetItem[] = [];
let cloudNote: string | undefined;

let preferences: StudioPreferences = {
  themeOverride: 'auto',
  viewportBg: 'obsidian',
  lightPreset: 'studio',
  showGrid: true,
  autoRotate: false,
  autoSyncChatToLocal: true,
  defaultModelVersion: 'auto',
  defaultExportDir: '',
  scanDir: '',
};

let accountPopoverOpen = false;
let addAccountMethod: AuthMethod = 'oauth';

const form: CreatorFormState = {
  prompt: '',
  negativePrompt: '',
  modelVersion: 'auto',
  texture: true,
  pbr: true,
  faceLimit: '',
  style: '',
  seed: '',
  showAdvanced: false,
  singleImage: null,
  singleImagePath: '',
  views: {},
};

// DOM references
const elStageWrap = document.getElementById('stage-wrap')!;
const elViewportHost = document.getElementById('viewport-host')!;
const elDropCurtain = document.getElementById('drop-curtain')!;
const elStageLoader = document.getElementById('stage-loader')!;
const elLoaderText = document.getElementById('loader-text')!;
const elLoaderBarFill = document.getElementById('loader-bar-fill')!;

const elDrawerLeft = document.getElementById('drawer-left')!;
const elDrawerRight = document.getElementById('drawer-right')!;
const elBtnToggleLeft = document.getElementById('btn-toggle-left')!;
const elBtnToggleRight = document.getElementById('btn-toggle-right')!;
const elLiveRunningBadge = document.getElementById('live-running-badge')!;

const elHudFormat = document.getElementById('hud-format')!;
const elHudName = document.getElementById('hud-name')!;
const elHudMetrics = document.getElementById('hud-metrics')!;

const elAccountAnchor = document.getElementById('account-anchor')!;
const elAccountBtn = document.getElementById('btn-account-menu')!;
const elHealthDot = document.getElementById('health-dot')!;
const elAccountAvatar = document.getElementById('account-avatar')!;
const elAccountPillName = document.getElementById('account-pill-name')!;
const elHealthLabel = document.getElementById('health-label')!;
const elAccountPopover = document.getElementById('account-popover')!;

const elOAuthBanner = document.getElementById('oauth-banner')!;
const elOAuthBannerText = document.getElementById('oauth-banner-text')!;
const elBtnCopyOAuth = document.getElementById('btn-copy-oauth-url')!;
const elBtnOpenOAuth = document.getElementById('btn-open-oauth-url')!;

const elCreatorPanel = document.getElementById('creator-panel')!;
const elCreatorFooter = document.getElementById('creator-footer')!;
const elRailBody = document.getElementById('rail-body')!;
const elCountJobs = document.getElementById('count-jobs')!;
const elCountCloud = document.getElementById('count-cloud')!;
const elCountLocal = document.getElementById('count-local')!;
const elBtnSyncNow = document.getElementById('btn-sync-now')!;
const elSyncIcon = document.getElementById('sync-icon')!;

const elBtnExportActive = document.getElementById('btn-export-active')!;
const elBtnSendChat = document.getElementById('btn-send-chat')!;
const elThemeIcon = document.getElementById('theme-icon')!;

const elAnimBar = document.getElementById('anim-bar')!;
const elAnimPlay = document.getElementById('btn-anim-play')!;
const elAnimSelect = document.getElementById('anim-clip-select') as HTMLSelectElement;
const elAnimScrubber = document.getElementById('anim-scrubber') as HTMLInputElement;
const elAnimTime = document.getElementById('anim-time')!;

const elAccountModal = document.getElementById('account-modal')!;
const elAccountModalTitle = document.getElementById('account-modal-title')!;
const elAccountModalBody = document.getElementById('account-modal-body')!;
const elExportModal = document.getElementById('export-modal')!;
const elExportModalBody = document.getElementById('export-modal-body')!;
const elSettingsModal = document.getElementById('settings-modal')!;
const elSettingsModalBody = document.getElementById('settings-modal-body')!;
const elToastStack = document.getElementById('toast-stack')!;

// ============================================================================
// Utilities & Server Tool Wrapper
// ============================================================================

function toast(msg: string, kind: 'info' | 'warn' | 'error' = 'info'): void {
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = msg;
  elToastStack.appendChild(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity 0.25s ease';
    setTimeout(() => node.remove(), 260);
  }, 3400);
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制到剪贴板');
    return;
  } catch {
    // Sandboxed iframe clipboard fallback
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    toast('已复制到剪贴板');
  } catch {
    toast('当前沙箱禁止剪贴板写入，请手动复制', 'warn');
  } finally {
    ta.remove();
  }
}

function setLoader(show: boolean, text = '', pct = 0): void {
  elStageLoader.classList.toggle('hidden', !show);
  if (show) {
    elLoaderText.textContent = text;
    elLoaderBarFill.style.width = `${Math.max(6, Math.min(100, pct))}%`;
  }
}

async function callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = (await app.callServerTool({ name, arguments: args })) as {
    isError?: boolean;
    structuredContent?: T;
    content?: Array<{ type?: string; text?: string }>;
  };
  if (res?.isError) {
    const errText = res.content?.map((c) => c.text).filter(Boolean).join(' ') || `调用 ${name} 失败`;
    throw new Error(errText);
  }
  return (res?.structuredContent ?? {}) as T;
}

function readImageFileAsDraft(file: File): Promise<UploadedImageDraft> {
  return new Promise((resolveFile, rejectFile) => {
    if (file.size > 25 * 1024 * 1024) {
      rejectFile(new Error('单张图片不能超过 25 MB'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const comma = dataUrl.indexOf(',');
      const base64Data = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      resolveFile({
        filename: file.name || 'reference.png',
        dataUrl,
        base64Data,
      });
    };
    reader.onerror = () => rejectFile(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

// ============================================================================
// Three.js Viewport Setup
// ============================================================================

const viewport = new StudioViewport(elViewportHost, {
  onTelemetry(t: MeshTelemetry) {
    activeModelName = t.name;
    elHudFormat.textContent = t.format;
    elHudName.textContent = t.name;
    if (t.isShowcase) {
      elHudMetrics.textContent = '拖拽本地 3D 模型或左侧一键生成';
    } else {
      elHudMetrics.textContent = `${formatCompactNum(t.vertices)} 顶点 · ${formatCompactNum(t.triangles)} 面 · ${t.parts} 部件 · ${t.size[0]}×${t.size[1]}×${t.size[2]}`;
    }
  },
  onAnimUpdate(st) {
    if (st.clips.length === 0) {
      elAnimBar.classList.add('hidden');
      return;
    }
    elAnimBar.classList.remove('hidden');
    elAnimPlay.textContent = st.playing ? '⏸' : '▶';
    if (elAnimSelect.options.length !== st.clips.length) {
      elAnimSelect.innerHTML = st.clips
        .map((c, idx) => `<option value="${idx}">${c}</option>`)
        .join('');
    }
    elAnimSelect.value = String(st.activeIndex);
    const pct = st.duration > 0 ? Math.round((st.currentTime / st.duration) * 1000) : 0;
    elAnimScrubber.value = String(pct);
    elAnimTime.textContent = `${st.currentTime.toFixed(1)}s / ${st.duration.toFixed(1)}s`;
  },
});

// ============================================================================
// Rendering & State Updates
// ============================================================================

function applyTheme(): void {
  const effective: 'dark' | 'light' =
    preferences.themeOverride === 'auto' ? hostTheme : preferences.themeOverride;
  document.documentElement.setAttribute('data-theme', effective);
  elThemeIcon.textContent =
    preferences.themeOverride === 'auto' ? '◐' : effective === 'dark' ? '☾' : '☀';
}

function setDrawers(leftOpen: boolean, rightOpen: boolean): void {
  elDrawerLeft.classList.toggle('collapsed', !leftOpen);
  elBtnToggleLeft.classList.toggle('active', leftOpen);
  elDrawerRight.classList.toggle('collapsed', !rightOpen);
  elBtnToggleRight.classList.toggle('active', rightOpen);
}

function renderAccountUI(): void {
  const label = health.activeAccountLabel || 'Tripo Studio 主账号';
  elAccountPillName.textContent = label;
  elAccountAvatar.textContent = label.trim().slice(0, 1).toUpperCase() || 'T';

  elHealthDot.className = `status-dot ${health.state}`;
  const chTag = health.channel === 'oauth' ? 'OAuth' : 'API';
  if (health.state === 'connected') {
    elHealthLabel.textContent = health.balance?.displayText || `已连接 · ${chTag}`;
  } else if (health.state === 'auth_pending') {
    elHealthLabel.textContent = '等待浏览器授权…';
  } else if (health.state === 'connecting') {
    elHealthLabel.textContent = '连接中…';
  } else if (health.state === 'error') {
    elHealthLabel.textContent = `异常 · ${chTag}`;
  } else {
    elHealthLabel.textContent = `待连接 · ${chTag}`;
  }

  // OAuth pending assist banner
  const showOAuthBanner = health.state === 'auth_pending' || Boolean(health.pendingAuthUrl);
  elOAuthBanner.classList.toggle('hidden', !showOAuthBanner);
  if (showOAuthBanner) {
    elOAuthBannerText.textContent = `正在为「${label}」等待浏览器 OAuth 授权…`;
    elBtnCopyOAuth.classList.toggle('hidden', !health.pendingAuthUrl);
    elBtnOpenOAuth.classList.toggle('hidden', !health.pendingAuthUrl || !canOpenLinks);
  }

  if (accountPopoverOpen) {
    elAccountPopover.innerHTML = renderAccountPopover(accounts, health);
  }
  elCreatorFooter.innerHTML = renderCreatorFooter(health, submitting);
}

function renderCreator(): void {
  elCreatorPanel.innerHTML = renderCreatorPanel(currentMode, form);
  elCreatorFooter.innerHTML = renderCreatorFooter(health, submitting);
  document.querySelectorAll<HTMLElement>('[data-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === currentMode);
  });
}

function renderRail(): void {
  const runningCount = jobs.filter((j) => j.status === 'queued' || j.status === 'running').length;
  elLiveRunningBadge.textContent = String(runningCount);
  elLiveRunningBadge.classList.toggle('hidden', runningCount === 0);

  elCountJobs.textContent = String(jobs.length);
  elCountCloud.textContent = String(cloudAssets.length);
  elCountLocal.textContent = String(localModels.length);

  document.querySelectorAll<HTMLElement>('[data-rail-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.railTab === rightTab);
  });

  elRailBody.innerHTML = renderRightRail({
    tab: rightTab,
    jobs,
    jobFilter,
    cloudAssets,
    cloudNote,
    cloudLoading,
    localModels,
    localFilter,
    activeTaskId,
    activeLocalPath,
    health,
  });

  elBtnExportActive.classList.toggle('hidden', !activeLocalPath);
  elBtnSendChat.classList.toggle('hidden', !canMessageHost || !activeLocalPath);
}

function syncDockButtons(): void {
  document.querySelectorAll<HTMLElement>('[data-light]').forEach((b) => {
    b.classList.toggle('active', b.dataset.light === preferences.lightPreset);
  });
  document.querySelectorAll<HTMLElement>('[data-bg]').forEach((b) => {
    b.classList.toggle('active', b.dataset.bg === preferences.viewportBg);
  });
  document.getElementById('btn-grid')?.classList.toggle('active', preferences.showGrid);
  document.getElementById('btn-rotate')?.classList.toggle('active', preferences.autoRotate);
}

function upsertLocalJob(job: StudioJob): void {
  const idx = jobs.findIndex((j) => j.taskId === job.taskId);
  if (idx >= 0) jobs[idx] = job;
  else jobs.unshift(job);
  renderRail();
}

// ============================================================================
// Chunked Local Model Loading (CSP-Safe Parallel 512 KB Streaming + Fallback)
// ============================================================================

interface ModelChunkResponse {
  filename: string;
  format: string;
  offset: number;
  bytesRead: number;
  totalBytes: number;
  done: boolean;
  chunkBase64: string;
  unpacked?: boolean;
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const sub = bytes.subarray(i, Math.min(i + step, bytes.length));
    parts.push(String.fromCharCode(...sub));
  }
  return btoa(parts.join(''));
}

async function streamModelFromServer(
  opts: { filePath?: string; previewToken?: string; unpackMode?: 'none' | 'draco' | 'all' },
  gen: number,
  progressLabelPrefix = '正在载入'
): Promise<{ buffer: ArrayBuffer; filename: string; format: string; unpacked: boolean } | null> {
  const CHUNK_SIZE = 512 * 1024;
  const first = await callTool<ModelChunkResponse>('app_read_model_chunk', {
    ...(opts.filePath ? { filePath: opts.filePath } : {}),
    ...(opts.previewToken ? { previewToken: opts.previewToken } : {}),
    ...(opts.unpackMode ? { unpackMode: opts.unpackMode } : {}),
    offset: 0,
    chunkBytes: CHUNK_SIZE,
  });
  if (gen !== activeLoadGen) return null;

  const filename = first.filename || 'model.glb';
  const format = first.format || 'glb';
  const totalBytes = first.totalBytes || first.bytesRead || 0;
  const firstBytes = first.chunkBase64 ? decodeBase64ToBytes(first.chunkBase64) : new Uint8Array(0);

  if (first.done || firstBytes.byteLength >= totalBytes) {
    setLoader(true, `${progressLabelPrefix} ${filename} (88%)…`, 88);
    return {
      buffer: firstBytes.buffer.slice(firstBytes.byteOffset, firstBytes.byteOffset + firstBytes.byteLength) as ArrayBuffer,
      filename,
      format,
      unpacked: Boolean(first.unpacked),
    };
  }

  const merged = new Uint8Array(totalBytes);
  merged.set(firstBytes, 0);
  let loadedBytes = firstBytes.byteLength;
  setLoader(
    true,
    `${progressLabelPrefix} ${filename} (${Math.round((loadedBytes / totalBytes) * 86)}%)…`,
    Math.round((loadedBytes / totalBytes) * 86)
  );

  const offsets: number[] = [];
  for (let off = firstBytes.byteLength; off < totalBytes; off += CHUNK_SIZE) {
    offsets.push(off);
  }

  // 4-way parallel chunk reads (well within Antigravity's 24-in-flight cap)
  const concurrency = Math.min(4, offsets.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < offsets.length) {
      if (gen !== activeLoadGen) return;
      const off = offsets[cursor++];
      const res = await callTool<ModelChunkResponse>('app_read_model_chunk', {
        ...(opts.filePath ? { filePath: opts.filePath } : {}),
        ...(opts.previewToken ? { previewToken: opts.previewToken } : {}),
        ...(opts.unpackMode ? { unpackMode: opts.unpackMode } : {}),
        offset: off,
        chunkBytes: CHUNK_SIZE,
      });
      if (gen !== activeLoadGen) return;
      if (res.chunkBase64) {
        const part = decodeBase64ToBytes(res.chunkBase64);
        merged.set(part, off);
        loadedBytes += part.byteLength;
        const pct = Math.min(88, Math.round((loadedBytes / totalBytes) * 86));
        setLoader(true, `${progressLabelPrefix} ${filename} (${pct}%)…`, pct);
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (gen !== activeLoadGen) return null;

  return {
    buffer: merged.buffer,
    filename,
    format,
    unpacked: Boolean(first.unpacked),
  };
}

async function unpackDroppedGlbViaServer(buf: ArrayBuffer, filename: string, gen: number): Promise<void> {
  const bytes = new Uint8Array(buf);
  const UPLOAD_CHUNK = 480 * 1024;
  const totalChunks = Math.max(1, Math.ceil(bytes.byteLength / UPLOAD_CHUNK));
  const sessionId = `drop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  let previewToken: string | undefined;
  for (let i = 0; i < totalChunks; i++) {
    if (gen !== activeLoadGen) return;
    const start = i * UPLOAD_CHUNK;
    const slice = bytes.subarray(start, Math.min(start + UPLOAD_CHUNK, bytes.byteLength));
    const pct = Math.round(((i + 1) / totalChunks) * 42);
    setLoader(true, `正在服务端解压压缩网格 ${filename} (${pct}%)…`, pct);
    const res = await callTool<{ ready?: boolean; previewToken?: string }>('app_unpack_dropped_glb', {
      sessionId,
      filename,
      chunkIndex: i,
      totalChunks,
      chunkBase64: encodeBytesToBase64(slice),
    });
    if (res.ready && res.previewToken) {
      previewToken = res.previewToken;
    }
  }

  if (gen !== activeLoadGen) return;
  if (!previewToken) {
    throw new Error('服务端未能完成压缩 GLB 解包');
  }

  const streamed = await streamModelFromServer({ previewToken }, gen, '正在回传解压网格');
  if (!streamed || gen !== activeLoadGen) return;
  setLoader(true, '正在解码 PBR 材质与网格…', 94);
  await viewport.loadArrayBuffer(streamed.buffer, streamed.filename, streamed.format);
}

async function loadLocalModelByPath(
  filePath: string,
  taskId?: string,
  opts?: { rethrowIfMissing?: boolean }
): Promise<void> {
  const gen = ++activeLoadGen;
  setLoader(true, '正在分片流式读取 3D 模型…', 8);
  try {
    let streamed = await streamModelFromServer({ filePath, unpackMode: 'draco' }, gen);
    if (!streamed || gen !== activeLoadGen) return;

    setLoader(true, '正在解码 PBR 材质与网格…', 94);
    try {
      await viewport.loadArrayBuffer(streamed.buffer, streamed.filename, streamed.format);
    } catch (decodeErr) {
      // Automatic safety net: if client-side decoding fails on a compressed GLB, unpack via Node WASM
      if (streamed.format.toLowerCase() === 'glb' && !streamed.unpacked) {
        setLoader(true, '正在使用服务端官方解码器解压模型…', 30);
        streamed = await streamModelFromServer({ filePath, unpackMode: 'all' }, gen, '正在载入解压模型');
        if (!streamed || gen !== activeLoadGen) return;
        setLoader(true, '正在装配 PBR 材质与网格…', 94);
        await viewport.loadArrayBuffer(streamed.buffer, streamed.filename, streamed.format);
      } else {
        throw decodeErr;
      }
    }

    if (gen !== activeLoadGen) return;
    activeLocalPath = filePath;
    if (taskId) activeTaskId = taskId;
    renderRail();
    setLoader(false);
    toast(`已载入 3D 模型：${streamed.filename}`);
  } catch (err) {
    if (gen !== activeLoadGen) return;
    const msg = err instanceof Error ? err.message : String(err);
    if (opts?.rethrowIfMissing && msg.includes('未找到模型文件')) {
      throw err;
    }
    setLoader(false);
    toast(`载入模型失败：${msg}`, 'error');
  }
}

async function previewJobIn3D(taskId: string): Promise<void> {
  const existing = jobs.find((j) => j.taskId === taskId);
  if (existing?.localPreviewPath) {
    try {
      await loadLocalModelByPath(existing.localPreviewPath, taskId, { rethrowIfMissing: true });
      return;
    } catch {
      // Cached path no longer exists on disk -> fall through and re-download from Tripo
    }
  }

  setLoader(true, '正在从 Tripo 下载 PBR 3D 成品…', 18);
  try {
    const res = await callTool<{ localPath: string; job?: StudioJob; localModels?: LocalModelEntry[] }>(
      'app_download_job_asset',
      { taskId }
    );
    if (res.job) upsertLocalJob(res.job);
    if (Array.isArray(res.localModels)) localModels = res.localModels;
    if (res.localPath) {
      await loadLocalModelByPath(res.localPath, taskId);
    } else {
      setLoader(false);
    }
  } catch (err) {
    setLoader(false);
    toast(`下载成品失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

// ============================================================================
// Generation, Sync, Cloud, Accounts & Export Actions
// ============================================================================

async function handleSubmitGeneration(): Promise<void> {
  if (submitting) return;
  const payload: Record<string, unknown> = {
    mode: currentMode,
    modelVersion: form.modelVersion,
    texture: form.texture,
    pbr: form.pbr,
  };

  if (currentMode === 'text') {
    const p = form.prompt.trim();
    if (!p) {
      toast('请先填写 3D 创作提示词', 'warn');
      return;
    }
    payload.prompt = p;
    payload.title = p.slice(0, 64);
  } else if (currentMode === 'image') {
    if (form.singleImage) {
      payload.image = {
        filename: form.singleImage.filename,
        base64Data: form.singleImage.base64Data,
      };
      payload.title = form.prompt.trim().slice(0, 64) || form.singleImage.filename;
    } else if (form.singleImagePath.trim()) {
      const p = form.singleImagePath.trim();
      payload.image = /^https?:\/\//i.test(p) ? { url: p } : { localPath: p };
      payload.title = form.prompt.trim().slice(0, 64) || p.split('/').pop() || '单图生成 3D';
    } else {
      toast('请先上传或填入一张参考图', 'warn');
      return;
    }
    if (form.prompt.trim()) payload.prompt = form.prompt.trim();
  } else {
    const views: Array<{ slot: string; filename: string; base64Data: string }> = [];
    for (const slot of ['front', 'left', 'back', 'right'] as const) {
      const img = form.views[slot];
      if (img) {
        views.push({ slot, filename: img.filename, base64Data: img.base64Data });
      }
    }
    if (views.length < 2) {
      toast('多视图模式请至少上传 2 个方向的参考图', 'warn');
      return;
    }
    payload.views = views;
    payload.title = `多视图 3D (${views.length}视角)`;
  }

  if (form.negativePrompt.trim()) payload.negativePrompt = form.negativePrompt.trim();
  if (form.faceLimit.trim()) {
    const n = Number(form.faceLimit);
    if (Number.isFinite(n) && n >= 500) payload.faceLimit = Math.round(n);
  }
  if (form.style.trim()) payload.style = form.style.trim();
  if (form.seed.trim()) {
    const s = Number(form.seed);
    if (Number.isFinite(s)) payload.seed = Math.round(s);
  }

  submitting = true;
  renderCreator();
  try {
    const res = await callTool<{ job?: StudioJob; health?: UpstreamHealth; accounts?: AccountPublicInfo[] }>(
      'app_submit_job',
      payload
    );
    if (res.health) health = res.health;
    if (Array.isArray(res.accounts)) accounts = res.accounts;
    renderAccountUI();

    if (res.job) {
      rightTab = 'jobs';
      upsertLocalJob(res.job);
      toast(`已提交 Tripo 生成任务：${res.job.title}`);
      if (res.job.status === 'completed' && res.job.localPreviewPath) {
        await loadLocalModelByPath(res.job.localPreviewPath, res.job.taskId);
      }
    }
  } catch (err) {
    toast(`提交失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  } finally {
    submitting = false;
    renderCreator();
  }
}

async function runSync(silent = false, forceRetry = false): Promise<void> {
  if (syncing) return;
  syncing = true;
  if (!silent) elSyncIcon.style.display = 'inline-block';
  try {
    const res = await callTool<{
      jobs?: StudioJob[];
      localModels?: LocalModelEntry[];
      health?: UpstreamHealth;
      accounts?: AccountPublicInfo[];
      summary?: { newlySyncedJobs: number; autoDownloadedCount: number };
    }>('app_sync_chat_models', {
      pollActive: true,
      downloadCompleted: true,
      forceRetry,
    });
    if (Array.isArray(res.jobs)) jobs = res.jobs;
    if (Array.isArray(res.localModels)) localModels = res.localModels;
    if (res.health) health = res.health;
    if (Array.isArray(res.accounts)) accounts = res.accounts;
    renderAccountUI();
    renderRail();
    if (!silent) {
      const added = res.summary?.newlySyncedJobs ?? 0;
      const dl = res.summary?.autoDownloadedCount ?? 0;
      toast(added > 0 || dl > 0 ? `同步完成：新增 ${added} 项对话任务，归档 ${dl} 个模型` : '已是最新同步状态');
    }
  } catch (err) {
    if (!silent) toast(`同步失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  } finally {
    syncing = false;
  }
}

async function refreshCloudAssets(): Promise<void> {
  cloudLoading = true;
  renderRail();
  try {
    const res = await callTool<{
      cloud?: { items: CloudAssetItem[]; supported: boolean; note?: string };
      health?: UpstreamHealth;
    }>('app_list_cloud_assets', { page: 1 });
    if (res.health) {
      health = res.health;
      renderAccountUI();
    }
    cloudAssets = res.cloud?.items ?? [];
    cloudNote = res.cloud?.note;
  } catch (err) {
    cloudNote = err instanceof Error ? err.message : String(err);
    toast(`拉取云库失败：${cloudNote}`, 'error');
  } finally {
    cloudLoading = false;
    renderRail();
  }
}

async function connectActiveAccount(force = false): Promise<void> {
  toast(health.channel === 'oauth' ? '正在发起 Tripo Studio OAuth 连接（请在浏览器确认）…' : '正在验证 Platform API Key 与余额…');
  try {
    const res = await callTool<{ health?: UpstreamHealth; accounts?: AccountPublicInfo[] }>('app_connect_account', {
      force,
    });
    if (res.health) health = res.health;
    if (Array.isArray(res.accounts)) accounts = res.accounts;
    renderAccountUI();
    toast(`已联通：${health.activeAccountLabel}${health.balance?.displayText ? `（${health.balance.displayText}）` : ''}`);
  } catch (err) {
    // Refresh health state in case error / auth_pending was recorded
    const st = await callTool<{ health?: UpstreamHealth; accounts?: AccountPublicInfo[] }>('app_get_state', {}).catch(
      () => ({ health: undefined, accounts: undefined })
    );
    if (st.health) health = st.health;
    if (Array.isArray(st.accounts)) accounts = st.accounts;
    renderAccountUI();
    toast(`连接未完成：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

function openExportModal(sourcePath: string, titleHint?: string): void {
  const baseName = (titleHint || sourcePath.split('/').pop() || 'tripo_model')
    .replace(/\.(glb|gltf|obj|stl|fbx)$/i, '')
    .slice(0, 48);
  elExportModalBody.innerHTML = renderExportModalBody(
    sourcePath,
    preferences.defaultExportDir || '',
    baseName
  );
  elExportModal.classList.remove('hidden');
}

function applyBootstrap(payload: StudioBootstrapPayload): void {
  if (!payload) return;
  bootstrapApplied = true;
  dataDir = payload.dataDir || dataDir;
  if (payload.initialMode) currentMode = payload.initialMode;
  if (payload.health) health = payload.health;
  if (Array.isArray(payload.accounts)) accounts = payload.accounts;
  if (Array.isArray(payload.jobs)) jobs = payload.jobs;
  if (Array.isArray(payload.localModels)) localModels = payload.localModels;
  if (payload.preferences) {
    preferences = payload.preferences;
    form.modelVersion = preferences.defaultModelVersion || 'auto';
  }

  applyTheme();
  viewport.setBackdrop(preferences.viewportBg);
  viewport.setLightPreset(preferences.lightPreset);
  viewport.setGridVisible(preferences.showGrid);
  viewport.setAutoRotate(preferences.autoRotate);
  syncDockButtons();

  if (payload.focusViewport) {
    setDrawers(false, false);
  } else {
    setDrawers(true, true);
  }

  renderAccountUI();
  renderCreator();
  renderRail();

  if (payload.initialModelPath) {
    void loadLocalModelByPath(payload.initialModelPath, payload.initialTaskId);
  } else if (payload.initialTaskId) {
    void previewJobIn3D(payload.initialTaskId);
  }
}

// ============================================================================
// Event Bindings
// ============================================================================

elBtnToggleLeft.addEventListener('click', () => {
  const open = elDrawerLeft.classList.contains('collapsed');
  elDrawerLeft.classList.toggle('collapsed', !open);
  elBtnToggleLeft.classList.toggle('active', open);
});

elBtnToggleRight.addEventListener('click', () => {
  const open = elDrawerRight.classList.contains('collapsed');
  elDrawerRight.classList.toggle('collapsed', !open);
  elBtnToggleRight.classList.toggle('active', open);
});

// Mode tabs
document.querySelectorAll<HTMLElement>('[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    currentMode = btn.dataset.mode as GenMode;
    renderCreator();
  });
});

// Right rail tabs
document.querySelectorAll<HTMLElement>('[data-rail-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    rightTab = btn.dataset.railTab as 'jobs' | 'cloud' | 'local';
    renderRail();
    if (rightTab === 'cloud' && cloudAssets.length === 0 && !cloudLoading && health.channel === 'oauth' && health.connected) {
      void refreshCloudAssets();
    }
  });
});

elBtnSyncNow.addEventListener('click', () => void runSync(false, true));

// Theme quick cycle
document.getElementById('btn-theme-cycle')!.addEventListener('click', async () => {
  const order: ThemeOverride[] = ['dark', 'light', 'auto'];
  const next = order[(order.indexOf(preferences.themeOverride) + 1) % order.length];
  preferences.themeOverride = next;
  if (next === 'light' && preferences.viewportBg === 'obsidian') {
    preferences.viewportBg = 'alabaster';
    viewport.setBackdrop('alabaster');
    syncDockButtons();
  } else if (next === 'dark' && preferences.viewportBg === 'alabaster') {
    preferences.viewportBg = 'obsidian';
    viewport.setBackdrop('obsidian');
    syncDockButtons();
  }
  applyTheme();
  await callTool('app_update_preferences', {
    themeOverride: next,
    viewportBg: preferences.viewportBg,
  }).catch(() => {});
});

// Settings modal
document.getElementById('btn-open-settings')!.addEventListener('click', () => {
  elSettingsModalBody.innerHTML = renderSettingsModalBody(preferences, dataDir);
  elSettingsModal.classList.remove('hidden');
});

// Account switcher popover
elAccountBtn.addEventListener('click', (ev) => {
  ev.stopPropagation();
  accountPopoverOpen = !accountPopoverOpen;
  elAccountPopover.classList.toggle('hidden', !accountPopoverOpen);
  if (accountPopoverOpen) {
    elAccountPopover.innerHTML = renderAccountPopover(accounts, health);
  }
});

document.addEventListener('click', (ev) => {
  if (accountPopoverOpen && !elAccountAnchor.contains(ev.target as Node)) {
    accountPopoverOpen = false;
    elAccountPopover.classList.add('hidden');
  }
});

// OAuth banner buttons
elBtnCopyOAuth.addEventListener('click', () => {
  if (health.pendingAuthUrl) void copyText(health.pendingAuthUrl);
});
elBtnOpenOAuth.addEventListener('click', () => {
  if (health.pendingAuthUrl && canOpenLinks) {
    void app.openLink({ url: health.pendingAuthUrl });
  }
});

// Account popover interactions
elAccountPopover.addEventListener('click', async (ev) => {
  const target = (ev.target as HTMLElement).closest('button') as HTMLElement | null;
  if (!target) return;

  if (target.id === 'btn-open-add-acc') {
    accountPopoverOpen = false;
    elAccountPopover.classList.add('hidden');
    addAccountMethod = 'oauth';
    elAccountModalTitle.textContent = '添加 Tripo 账号';
    elAccountModalBody.innerHTML = renderAccountModalBody(addAccountMethod, 'add');
    elAccountModal.classList.remove('hidden');
    return;
  }

  if (target.id === 'btn-refresh-active-acc' || target.dataset.connectActive) {
    accountPopoverOpen = false;
    elAccountPopover.classList.add('hidden');
    await connectActiveAccount(true);
    return;
  }

  if (target.dataset.switchAcc) {
    const accId = target.dataset.switchAcc;
    const acc = accounts.find((a) => a.id === accId);
    accountPopoverOpen = false;
    elAccountPopover.classList.add('hidden');
    try {
      const autoConnect = Boolean(acc && (acc.authMethod === 'apikey' || acc.hasLocalCredentials));
      const res = await callTool<{
        accounts?: AccountPublicInfo[];
        health?: UpstreamHealth;
        connectError?: string;
      }>('app_switch_account', { accountId: accId, connectNow: autoConnect });
      if (Array.isArray(res.accounts)) accounts = res.accounts;
      if (res.health) health = res.health;
      cloudAssets = [];
      cloudNote = undefined;
      renderAccountUI();
      renderRail();
      if (res.connectError) {
        toast(`已切换至「${health.activeAccountLabel}」，但连接失败：${res.connectError}`, 'warn');
      } else {
        toast(`已切换当前 Tripo 账号：${health.activeAccountLabel}`);
      }
    } catch (err) {
      toast(`切号失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
    return;
  }

  if (target.dataset.reauthAcc) {
    const accId = target.dataset.reauthAcc;
    const method = target.dataset.reauthMethod as AuthMethod;
    accountPopoverOpen = false;
    elAccountPopover.classList.add('hidden');
    if (method === 'apikey') {
      const acc = accounts.find((a) => a.id === accId);
      elAccountModalTitle.textContent = '更新 API Key';
      elAccountModalBody.innerHTML = renderAccountModalBody('apikey', 'updateKey', acc);
      elAccountModal.classList.remove('hidden');
      return;
    }
    toast('已清除该账号独立 OAuth 缓存，正在重新打开浏览器授权…');
    try {
      const res = await callTool<{
        accounts?: AccountPublicInfo[];
        health?: UpstreamHealth;
        connectError?: string;
      }>('app_reauth_account', { accountId: accId });
      if (Array.isArray(res.accounts)) accounts = res.accounts;
      if (res.health) health = res.health;
      renderAccountUI();
      if (res.connectError) toast(`重新授权提示：${res.connectError}`, 'warn');
      else toast('OAuth 重新授权成功！');
    } catch (err) {
      toast(`重新授权失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
    return;
  }

  if (target.dataset.deleteAcc) {
    const accId = target.dataset.deleteAcc;
    try {
      const res = await callTool<{ accounts?: AccountPublicInfo[]; health?: UpstreamHealth }>('app_delete_account', {
        accountId: accId,
      });
      if (Array.isArray(res.accounts)) accounts = res.accounts;
      if (res.health) health = res.health;
      renderAccountUI();
      toast('已删除账号及独立本地凭据');
    } catch (err) {
      toast(`删除失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }
});

// Account modal interactions
elAccountModalBody.addEventListener('click', async (ev) => {
  const target = (ev.target as HTMLElement).closest('button') as HTMLElement | null;
  if (!target) return;

  if (target.dataset.pickAuth) {
    addAccountMethod = target.dataset.pickAuth as AuthMethod;
    elAccountModalBody.innerHTML = renderAccountModalBody(addAccountMethod, 'add');
    return;
  }

  if (target.id === 'btn-submit-add-acc') {
    const label = (document.getElementById('acc-label') as HTMLInputElement)?.value?.trim() || '';
    const endpoint = (document.getElementById('acc-endpoint') as HTMLInputElement)?.value?.trim() || '';
    const apiKey = (document.getElementById('acc-apikey') as HTMLInputElement)?.value?.trim() || '';
    const proxyUrl = (document.getElementById('acc-proxy') as HTMLInputElement)?.value?.trim() || '';
    if (!label) {
      toast('请输入账号名称', 'warn');
      return;
    }
    if (addAccountMethod === 'apikey' && !apiKey) {
      toast('请填写有效的 Tripo API Key（tsk_...）', 'warn');
      return;
    }

    elAccountModal.classList.add('hidden');
    toast(addAccountMethod === 'oauth' ? '已创建独立账号，正在唤起浏览器授权…' : '已保存密钥，正在校验余额…');
    try {
      const res = await callTool<{
        accounts?: AccountPublicInfo[];
        health?: UpstreamHealth;
        connectError?: string;
      }>('app_add_account', {
        label,
        authMethod: addAccountMethod,
        endpoint: endpoint || undefined,
        apiKey: apiKey || undefined,
        proxyUrl: proxyUrl || undefined,
        connectNow: true,
      });
      if (Array.isArray(res.accounts)) accounts = res.accounts;
      if (res.health) health = res.health;
      cloudAssets = [];
      renderAccountUI();
      renderRail();
      if (res.connectError) {
        toast(`账号已保存，连接提示：${res.connectError}`, 'warn');
      } else {
        toast(`账号「${label}」已就绪并激活！`);
      }
    } catch (err) {
      toast(`添加账号失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
    return;
  }

  if (target.id === 'btn-save-updated-key') {
    const accId = target.dataset.targetId || '';
    const apiKey = (document.getElementById('acc-apikey') as HTMLInputElement)?.value?.trim() || '';
    if (!apiKey) {
      toast('请输入新的 API Key', 'warn');
      return;
    }
    elAccountModal.classList.add('hidden');
    try {
      const res = await callTool<{
        accounts?: AccountPublicInfo[];
        health?: UpstreamHealth;
        connectError?: string;
      }>('app_reauth_account', { accountId: accId, apiKey });
      if (Array.isArray(res.accounts)) accounts = res.accounts;
      if (res.health) health = res.health;
      renderAccountUI();
      if (res.connectError) toast(`密钥已保存，验证失败：${res.connectError}`, 'warn');
      else toast('API Key 已更新并验证成功！');
    } catch (err) {
      toast(`更新失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }
});

// Creator panel interactions
elCreatorPanel.addEventListener('input', (ev) => {
  const el = ev.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  if (el.id === 'input-prompt') form.prompt = el.value;
  else if (el.id === 'input-single-path') form.singleImagePath = el.value;
  else if (el.id === 'input-neg-prompt') form.negativePrompt = el.value;
  else if (el.id === 'input-face-limit') form.faceLimit = el.value;
  else if (el.id === 'input-seed') form.seed = el.value;
  else if (el.id === 'input-style') form.style = el.value;
});

elCreatorPanel.addEventListener('change', async (ev) => {
  const input = ev.target as HTMLInputElement;
  if (input.id === 'single-image-file' && input.files?.[0]) {
    try {
      form.singleImage = await readImageFileAsDraft(input.files[0]);
      renderCreator();
    } catch (err) {
      toast(err instanceof Error ? err.message : '读取图片失败', 'error');
    }
    return;
  }
  if (input.dataset.mvInput && input.files?.[0]) {
    const slot = input.dataset.mvInput as 'front' | 'left' | 'back' | 'right';
    try {
      form.views[slot] = await readImageFileAsDraft(input.files[0]);
      renderCreator();
    } catch (err) {
      toast(err instanceof Error ? err.message : '读取视图图片失败', 'error');
    }
  }
});

elCreatorPanel.addEventListener('click', (ev) => {
  const target = ev.target as HTMLElement;
  const clearSingle = target.closest<HTMLElement>('[data-clear-single]');
  if (clearSingle) {
    ev.stopPropagation();
    form.singleImage = null;
    renderCreator();
    return;
  }
  const clearMv = target.closest<HTMLElement>('[data-clear-mv]');
  if (clearMv) {
    ev.stopPropagation();
    const slot = clearMv.dataset.clearMv as 'front' | 'left' | 'back' | 'right';
    delete form.views[slot];
    renderCreator();
    return;
  }

  const dropSingle = target.closest<HTMLElement>('[data-drop-single]');
  if (dropSingle) {
    document.getElementById('single-image-file')?.click();
    return;
  }

  const mvSlot = target.closest<HTMLElement>('[data-mv-slot]');
  if (mvSlot) {
    const inp = mvSlot.querySelector<HTMLInputElement>('[data-mv-input]');
    inp?.click();
    return;
  }

  const btn = target.closest('button') as HTMLElement | null;
  if (!btn) return;

  if (btn.dataset.starterIdx !== undefined) {
    const item = STARTER_PROMPTS[Number(btn.dataset.starterIdx)];
    if (item) {
      form.prompt = item.prompt;
      renderCreator();
    }
    return;
  }
  if (btn.dataset.modelVer) {
    form.modelVersion = btn.dataset.modelVer;
    renderCreator();
    return;
  }
  if (btn.dataset.toggleField === 'pbr') {
    form.pbr = !form.pbr;
    if (form.pbr) form.texture = true;
    renderCreator();
    return;
  }
  if (btn.dataset.toggleField === 'texture') {
    form.texture = !form.texture;
    if (!form.texture) form.pbr = false;
    renderCreator();
    return;
  }
  if (btn.id === 'btn-toggle-advanced') {
    form.showAdvanced = !form.showAdvanced;
    renderCreator();
  }
});

// Drag & Drop images into single-image or multiview slots
elCreatorPanel.addEventListener('dragover', (ev) => {
  const zone = (ev.target as HTMLElement).closest<HTMLElement>('[data-drop-single], [data-mv-slot]');
  if (!zone) return;
  ev.preventDefault();
  ev.stopPropagation();
  zone.classList.add('drag-over');
});
elCreatorPanel.addEventListener('dragleave', (ev) => {
  const zone = (ev.target as HTMLElement).closest<HTMLElement>('[data-drop-single], [data-mv-slot]');
  zone?.classList.remove('drag-over');
});
elCreatorPanel.addEventListener('drop', async (ev) => {
  const zone = (ev.target as HTMLElement).closest<HTMLElement>('[data-drop-single], [data-mv-slot]');
  if (!zone) return;
  ev.preventDefault();
  ev.stopPropagation();
  zone.classList.remove('drag-over');
  const file = ev.dataTransfer?.files?.[0];
  if (!file || !file.type.startsWith('image/')) {
    toast('请拖入 PNG / JPG / WEBP 图片文件', 'warn');
    return;
  }
  try {
    const draft = await readImageFileAsDraft(file);
    if (zone.dataset.dropSingle) {
      form.singleImage = draft;
    } else if (zone.dataset.mvSlot) {
      form.views[zone.dataset.mvSlot as 'front' | 'left' | 'back' | 'right'] = draft;
    }
    renderCreator();
  } catch (err) {
    toast(err instanceof Error ? err.message : '读取拖拽图片失败', 'error');
  }
});

elCreatorFooter.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest('#btn-submit-gen');
  if (btn) void handleSubmitGeneration();
});

// Right rail interactions
elRailBody.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest('button') as HTMLElement | null;
  if (!btn) return;

  if (btn.dataset.jobFilter) {
    jobFilter = btn.dataset.jobFilter as typeof jobFilter;
    renderRail();
    return;
  }
  if (btn.dataset.localFilter) {
    localFilter = btn.dataset.localFilter as typeof localFilter;
    renderRail();
    return;
  }
  if (btn.id === 'btn-refresh-cloud') {
    await refreshCloudAssets();
    return;
  }
  if (btn.dataset.previewJob) {
    await previewJobIn3D(btn.dataset.previewJob);
    return;
  }
  if (btn.dataset.pollJob) {
    try {
      const res = await callTool<{ job?: StudioJob; localModels?: LocalModelEntry[] }>('app_poll_job', {
        taskId: btn.dataset.pollJob,
        autoDownload: true,
      });
      if (res.job) upsertLocalJob(res.job);
      if (Array.isArray(res.localModels)) localModels = res.localModels;
      renderRail();
      toast(`已刷新任务状态：${res.job?.status || 'ok'} (${res.job?.progress ?? 0}%)`);
    } catch (err) {
      toast(`刷新失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
    return;
  }
  if (btn.dataset.downloadJob) {
    await previewJobIn3D(btn.dataset.downloadJob);
    return;
  }
  if (btn.dataset.removeJob) {
    const res = await callTool<{ jobs?: StudioJob[] }>('app_remove_job', { taskId: btn.dataset.removeJob }).catch(
      () => ({ jobs: undefined })
    );
    if (Array.isArray(res.jobs)) {
      jobs = res.jobs;
      renderRail();
    }
    return;
  }
  if (btn.dataset.cloudPreview) {
    setLoader(true, '正在从云端拉取 3D 模型…', 20);
    try {
      const res = await callTool<{ localPath: string; job?: StudioJob; localModels?: LocalModelEntry[] }>(
        'app_download_job_asset',
        {
          taskId: btn.dataset.cloudPreview,
          modelId: btn.dataset.cloudModelId || undefined,
          title: btn.dataset.cloudTitle || undefined,
        }
      );
      if (res.job) upsertLocalJob(res.job);
      if (Array.isArray(res.localModels)) localModels = res.localModels;
      if (res.localPath) await loadLocalModelByPath(res.localPath, btn.dataset.cloudPreview);
      else setLoader(false);
    } catch (err) {
      setLoader(false);
      toast(`拉取云端模型失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
    return;
  }
  if (btn.dataset.previewLocal) {
    await loadLocalModelByPath(btn.dataset.previewLocal);
    return;
  }
  if (btn.dataset.exportPath) {
    openExportModal(btn.dataset.exportPath, btn.dataset.exportName);
    return;
  }
  if (btn.dataset.copyText) {
    await copyText(btn.dataset.copyText);
  }
});

// Export modal confirm
elExportModalBody.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest('#btn-confirm-export') as HTMLElement | null;
  if (!btn) return;
  const sourcePath = btn.dataset.src || '';
  const targetDir = (document.getElementById('export-target-dir') as HTMLInputElement)?.value?.trim() || '';
  const preferredName = (document.getElementById('export-pref-name') as HTMLInputElement)?.value?.trim() || '';
  elExportModal.classList.add('hidden');
  try {
    const res = await callTool<{ exportedPath: string; renamed: boolean; localModels?: LocalModelEntry[] }>(
      'app_export_model',
      { sourcePath, targetDir: targetDir || undefined, preferredName: preferredName || undefined }
    );
    if (Array.isArray(res.localModels)) {
      localModels = res.localModels;
      renderRail();
    }
    toast(`已安全导出${res.renamed ? '（自动防覆盖重命名）' : ''}：${res.exportedPath}`);
  } catch (err) {
    toast(`导出失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
});

// Settings modal save
elSettingsModalBody.addEventListener('click', async (ev) => {
  const target = (ev.target as HTMLElement).closest('button') as HTMLElement | null;
  if (!target) return;
  if (target.id === 'pref-autosync-toggle') {
    const on = target.dataset.val !== '1';
    target.dataset.val = on ? '1' : '0';
    target.classList.toggle('on', on);
    return;
  }
  if (target.id === 'btn-save-settings') {
    const themeOverride = (document.getElementById('pref-theme') as HTMLSelectElement).value as ThemeOverride;
    const defaultModelVersion = (document.getElementById('pref-model') as HTMLSelectElement).value;
    const defaultExportDir = (document.getElementById('pref-export-dir') as HTMLInputElement).value.trim();
    const scanDir = (document.getElementById('pref-scan-dir') as HTMLInputElement).value.trim();
    const autoSyncChatToLocal =
      (document.getElementById('pref-autosync-toggle') as HTMLElement)?.dataset.val === '1';

    elSettingsModal.classList.add('hidden');
    try {
      const res = await callTool<{ preferences?: StudioPreferences }>('app_update_preferences', {
        themeOverride,
        defaultModelVersion,
        defaultExportDir,
        scanDir,
        autoSyncChatToLocal,
      });
      if (res.preferences) {
        preferences = res.preferences;
        form.modelVersion = preferences.defaultModelVersion || 'auto';
        applyTheme();
        renderCreator();
      }
      toast('已保存工作台偏好');
    } catch (err) {
      toast(`保存偏好失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }
});

// Close modal buttons & backdrop click
document.addEventListener('click', (ev) => {
  const closeBtn = (ev.target as HTMLElement).closest<HTMLElement>('[data-close-modal]');
  if (closeBtn?.dataset.closeModal) {
    document.getElementById(closeBtn.dataset.closeModal)?.classList.add('hidden');
  }
});

// Bottom viewport control dock
document.querySelectorAll<HTMLElement>('[data-shading]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.shading as ShadingMode;
    viewport.setShadingMode(mode);
    document.querySelectorAll<HTMLElement>('[data-shading]').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });
});

document.querySelectorAll<HTMLElement>('[data-light]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = btn.dataset.light as LightPreset;
    preferences.lightPreset = preset;
    viewport.setLightPreset(preset);
    syncDockButtons();
    void callTool('app_update_preferences', { lightPreset: preset }).catch(() => {});
  });
});

document.querySelectorAll<HTMLElement>('[data-bg]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const bg = btn.dataset.bg as ViewportBg;
    preferences.viewportBg = bg;
    viewport.setBackdrop(bg);
    syncDockButtons();
    void callTool('app_update_preferences', { viewportBg: bg }).catch(() => {});
  });
});

document.querySelectorAll<HTMLElement>('[data-cam]').forEach((btn) => {
  btn.addEventListener('click', () => {
    viewport.setCameraPreset(btn.dataset.cam as CameraPreset);
  });
});

document.getElementById('btn-grid')!.addEventListener('click', () => {
  preferences.showGrid = !preferences.showGrid;
  viewport.setGridVisible(preferences.showGrid);
  syncDockButtons();
  void callTool('app_update_preferences', { showGrid: preferences.showGrid }).catch(() => {});
});

document.getElementById('btn-rotate')!.addEventListener('click', () => {
  preferences.autoRotate = !preferences.autoRotate;
  viewport.setAutoRotate(preferences.autoRotate);
  syncDockButtons();
  void callTool('app_update_preferences', { autoRotate: preferences.autoRotate }).catch(() => {});
});

let showBounds = false;
document.getElementById('btn-bounds')!.addEventListener('click', (ev) => {
  showBounds = !showBounds;
  viewport.setBoundsVisible(showBounds);
  (ev.currentTarget as HTMLElement).classList.toggle('active', showBounds);
});

document.getElementById('btn-snapshot')!.addEventListener('click', async () => {
  const png = viewport.captureSnapshotDataUrl();
  if (!png) {
    toast('当前无法截图', 'warn');
    return;
  }
  try {
    const saved = await callTool<{ filePath: string }>('app_save_snapshot', {
      base64Png: png,
      label: activeModelName,
    });
    toast(`已保存高清棚拍截图：${saved.filePath}`);
  } catch (err) {
    toast(`截图保存失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
});

elBtnExportActive.addEventListener('click', () => {
  if (activeLocalPath) openExportModal(activeLocalPath, activeModelName);
});

elBtnSendChat.addEventListener('click', async () => {
  if (!canMessageHost || !activeLocalPath) return;
  try {
    await app.sendMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `请在后续 3D 流程（如 Blender / UE5 后处理）中使用这个 Tripo Studio 成品模型：\n路径：${activeLocalPath}${activeTaskId ? `\nTripo Task ID：${activeTaskId}` : ''}`,
        },
      ],
    });
    toast('已发送当前 3D 模型路径到对话');
  } catch (err) {
    toast(`发送失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
});

// Animation controls
elAnimPlay.addEventListener('click', () => viewport.toggleAnimationPlay());
elAnimSelect.addEventListener('change', () => viewport.selectAnimationClip(Number(elAnimSelect.value), true));
elAnimScrubber.addEventListener('input', () => viewport.scrubAnimation(Number(elAnimScrubber.value) / 1000));

// Drag & Drop local 3D model onto stage
let dragDepth = 0;
elStageWrap.addEventListener('dragenter', (ev) => {
  if (!ev.dataTransfer?.types?.includes('Files')) return;
  dragDepth += 1;
  elDropCurtain.classList.remove('hidden');
});
elStageWrap.addEventListener('dragover', (ev) => {
  if (!ev.dataTransfer?.types?.includes('Files')) return;
  ev.preventDefault();
});
elStageWrap.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) elDropCurtain.classList.add('hidden');
});
elStageWrap.addEventListener('drop', async (ev) => {
  dragDepth = 0;
  elDropCurtain.classList.add('hidden');
  const file = ev.dataTransfer?.files?.[0];
  if (!file) return;
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  if (!['glb', 'gltf', 'obj', 'stl', 'fbx'].includes(ext)) {
    toast('请拖入 .glb / .gltf / .obj / .stl / .fbx 模型文件', 'warn');
    return;
  }
  ev.preventDefault();
  const gen = ++activeLoadGen;
  setLoader(true, `正在解码本地模型 ${file.name}…`, 50);
  try {
    const buf = await file.arrayBuffer();
    if (gen !== activeLoadGen) return;
    if (ext === 'glb') {
      const extInfo = inspectGlbExtensions(buf);
      if (extInfo.hasDraco) {
        await unpackDroppedGlbViaServer(buf, file.name, gen);
      } else {
        try {
          await viewport.loadArrayBuffer(buf, file.name, ext);
        } catch (decodeErr) {
          if (extInfo.isGlb) {
            await unpackDroppedGlbViaServer(buf, file.name, gen);
          } else {
            throw decodeErr;
          }
        }
      }
    } else {
      await viewport.loadArrayBuffer(buf, file.name, ext);
    }
    if (gen !== activeLoadGen) return;
    activeLocalPath = undefined;
    activeTaskId = undefined;
    renderRail();
    setLoader(false);
    toast(`已载入本地拖拽模型：${file.name}`);
  } catch (err) {
    if (gen !== activeLoadGen) return;
    setLoader(false);
    toast(`本地模型解析失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  }
});

// Keyboard shortcuts
document.addEventListener('keydown', (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
    if (!elDrawerLeft.classList.contains('collapsed')) {
      ev.preventDefault();
      void handleSubmitGeneration();
    }
  } else if (ev.key === 'Escape') {
    accountPopoverOpen = false;
    elAccountPopover.classList.add('hidden');
    elAccountModal.classList.add('hidden');
    elExportModal.classList.add('hidden');
    elSettingsModal.classList.add('hidden');
  }
});

// ============================================================================
// MCP App SDK Lifecycle & Live Polling Loop
// ============================================================================

app.ontoolresult = (result) => {
  const payload = result?.structuredContent as StudioBootstrapPayload | undefined;
  if (payload && typeof payload === 'object') {
    applyBootstrap(payload);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme === 'dark' || ctx.theme === 'light') {
    hostTheme = ctx.theme;
    applyDocumentTheme(ctx.theme);
    applyTheme();
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
};

async function initApp(): Promise<void> {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme === 'dark' || ctx?.theme === 'light') {
    hostTheme = ctx.theme;
    applyDocumentTheme(ctx.theme);
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  canMessageHost = Boolean(caps?.message);
  canOpenLinks = Boolean(caps?.openLinks);

  applyTheme();
  renderCreator();
  renderAccountUI();
  renderRail();

  // Fallback hydration if host restores the frame without replaying ontoolresult
  setTimeout(() => {
    if (bootstrapApplied) return;
    void callTool<StudioBootstrapPayload>('app_get_state', {})
      .then((st) => {
        if (!bootstrapApplied && st && typeof st === 'object') {
          applyBootstrap({
            ...st,
            initialMode: st.initialMode || currentMode,
            focusViewport: Boolean(st.focusViewport),
          });
        }
      })
      .catch(() => {});
  }, 700);

  // Live background sync timer: 4s when jobs are active / auth_pending, 12s when idle
  let tick = 0;
  setInterval(() => {
    tick += 1;
    const hasActive =
      health.state === 'auth_pending' ||
      jobs.some((j) => j.status === 'queued' || j.status === 'running');
    if (hasActive || tick % 3 === 0) {
      void runSync(true, false);
    }
  }, 4000);
}

void initApp();
