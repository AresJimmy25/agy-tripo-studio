import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type {
  AccountProfile,
  AccountPublicInfo,
  AuthMethod,
  LinkedLocalModel,
  LocalModelEntry,
  ResolvedAccountRuntime,
  StudioJob,
  StudioPreferences,
  StudioState,
} from './types.js';
import { GlbPreviewCache, unpackGlbBuffer, type GlbUnpackMode } from './glbUnpack.js';

export const SUPPORTED_MODEL_EXTS = new Set(['.glb', '.gltf', '.obj', '.stl', '.fbx']);
export const SUPPORTED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export const DEFAULT_OAUTH_ENDPOINT = process.env.TRIPO_MCP_URL || 'https://msapi.tripo3d.ai/mcp';
export const DEFAULT_API_ENDPOINT = process.env.TRIPO_API_URL || 'https://openapi.tripo3d.ai/v3';
export const DEFAULT_ACCOUNT_ID = 'default-studio';

function hasAnyFiles(dir: string): boolean {
  if (!existsSync(dir)) return false;
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isFile()) return true;
      if (e.isDirectory() && hasAnyFiles(full)) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function buildKeyHint(rawKey: string): string {
  const cleaned = rawKey.trim().replace(/^Bearer\s+/i, '');
  if (cleaned.length <= 6) return '••••';
  return `••••${cleaned.slice(-4)}`;
}

function sanitizeFileSegment(raw: string, fallback = 'model'): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 72);
  return cleaned || fallback;
}

export class StudioStore {
  public readonly dataDir: string;
  public readonly downloadsDir: string;
  public readonly snapshotsDir: string;
  public readonly authProfilesDir: string;
  public readonly secretsDir: string;
  private readonly statePath: string;
  private state: StudioState;
  private readonly glbCache = new GlbPreviewCache();
  private readonly dropUploads = new Map<
    string,
    { filename: string; totalChunks: number; chunks: Array<Buffer | undefined>; createdAt: number }
  >();
  private readonly previewBuffers = new Map<
    string,
    { filename: string; format: string; buffer: Buffer; createdAt: number }
  >();

  constructor(dataDir: string) {
    this.dataDir = resolve(dataDir);
    this.downloadsDir = join(this.dataDir, 'downloads');
    this.snapshotsDir = join(this.dataDir, 'snapshots');
    this.authProfilesDir = join(this.dataDir, 'auth-profiles');
    this.secretsDir = join(this.dataDir, 'secrets');
    this.statePath = join(this.dataDir, 'studio-state.json');

    mkdirSync(this.dataDir, { recursive: true });
    mkdirSync(this.downloadsDir, { recursive: true });
    mkdirSync(this.snapshotsDir, { recursive: true });
    mkdirSync(this.authProfilesDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });

    this.state = this.loadState();
  }

  private defaultAccount(): AccountProfile {
    return {
      id: DEFAULT_ACCOUNT_ID,
      label: 'Tripo Studio 主账号',
      authMethod: 'oauth',
      endpoint: DEFAULT_OAUTH_ENDPOINT,
      isDefault: true,
      createdAt: new Date().toISOString(),
    };
  }

  private defaultPreferences(): StudioPreferences {
    return {
      themeOverride: 'auto',
      viewportBg: 'obsidian',
      lightPreset: 'studio',
      showGrid: true,
      autoRotate: false,
      autoSyncChatToLocal: true,
      defaultModelVersion: 'auto',
      defaultExportDir: this.downloadsDir,
      scanDir: join(homedir(), 'Desktop'),
    };
  }

  private loadState(): StudioState {
    if (!existsSync(this.statePath)) {
      return {
        version: 1,
        activeAccountId: DEFAULT_ACCOUNT_ID,
        accounts: [this.defaultAccount()],
        jobs: [],
        linkedLocalModels: [],
        preferences: this.defaultPreferences(),
      };
    }
    try {
      const raw = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<StudioState>;
      const accounts =
        Array.isArray(raw.accounts) && raw.accounts.length > 0 ? raw.accounts : [this.defaultAccount()];
      if (!accounts.some((a) => a.id === DEFAULT_ACCOUNT_ID)) {
        accounts.unshift(this.defaultAccount());
      }
      const activeId =
        typeof raw.activeAccountId === 'string' && accounts.some((a) => a.id === raw.activeAccountId)
          ? raw.activeAccountId
          : accounts[0].id;

      return {
        version: 1,
        activeAccountId: activeId,
        accounts,
        jobs: Array.isArray(raw.jobs) ? raw.jobs : [],
        linkedLocalModels: Array.isArray(raw.linkedLocalModels) ? raw.linkedLocalModels : [],
        preferences: {
          ...this.defaultPreferences(),
          ...(raw.preferences ?? {}),
        },
      };
    } catch {
      return {
        version: 1,
        activeAccountId: DEFAULT_ACCOUNT_ID,
        accounts: [this.defaultAccount()],
        jobs: [],
        linkedLocalModels: [],
        preferences: this.defaultPreferences(),
      };
    }
  }

  private persist(): void {
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    renameSync(tmp, this.statePath);
  }

  // --------------------------------------------------------------------------
  // Multi-Account Profile & Isolated Secret Management
  // --------------------------------------------------------------------------

  private getProfileDir(profileId: string): string {
    const safe = profileId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return join(this.authProfilesDir, safe);
  }

  private getSecretKeyPath(profileId: string): string {
    const safe = profileId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return join(this.secretsDir, `key-${safe}.txt`);
  }

  private profileHasCredentials(profile: AccountProfile): boolean {
    if (profile.authMethod === 'apikey') {
      return existsSync(this.getSecretKeyPath(profile.id));
    }
    return hasAnyFiles(this.getProfileDir(profile.id));
  }

  getActiveAccountId(): string {
    return this.state.activeAccountId;
  }

  getAccountById(accountId: string): AccountProfile | undefined {
    return this.state.accounts.find((a) => a.id === accountId);
  }

  getActiveAccountRuntime(): ResolvedAccountRuntime {
    const profile =
      this.state.accounts.find((a) => a.id === this.state.activeAccountId) ?? this.state.accounts[0];
    if (profile.authMethod === 'apikey') {
      return {
        profile,
        secretKeyPath: this.getSecretKeyPath(profile.id),
      };
    }
    const profileDir = this.getProfileDir(profile.id);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    return {
      profile,
      mcpConfigDir: profileDir,
    };
  }

  readAccountApiKey(accountId: string): string | null {
    const p = this.getSecretKeyPath(accountId);
    if (!existsSync(p)) return null;
    try {
      const raw = readFileSync(p, 'utf8').trim();
      return raw.replace(/^Bearer\s+/i, '').trim() || null;
    } catch {
      return null;
    }
  }

  listPublicAccounts(): AccountPublicInfo[] {
    return this.state.accounts.map((acc) => ({
      ...acc,
      isActive: acc.id === this.state.activeAccountId,
      hasLocalCredentials: this.profileHasCredentials(acc),
    }));
  }

  addAccount(opts: {
    label: string;
    authMethod: AuthMethod;
    endpoint?: string;
    apiKey?: string;
    proxyUrl?: string;
  }): AccountPublicInfo {
    const label = opts.label.trim().slice(0, 48);
    if (!label) {
      throw new Error('请输入账号名称');
    }

    const defaultEp = opts.authMethod === 'apikey' ? DEFAULT_API_ENDPOINT : DEFAULT_OAUTH_ENDPOINT;
    const endpoint = (opts.endpoint || defaultEp).trim().replace(/\/+$/, '') || defaultEp;
    if (!endpoint.startsWith('https://') && !endpoint.startsWith('http://')) {
      throw new Error('服务端点必须以 https:// 或 http:// 开头');
    }

    const proxyUrl = opts.proxyUrl?.trim() || undefined;
    if (proxyUrl && !/^https?:\/\/|^socks5?:\/\//i.test(proxyUrl)) {
      throw new Error('代理地址格式无效，请以 http://、https:// 或 socks5:// 开头');
    }

    const id = `acc_${randomUUID().slice(0, 8)}`;
    let keyHint: string | undefined;

    if (opts.authMethod === 'apikey') {
      const rawKey = (opts.apiKey || '').trim().replace(/^Bearer\s+/i, '');
      if (!rawKey) {
        throw new Error('Platform API Key 模式必须填写有效的 API Key（tsk_...）');
      }
      const keyPath = this.getSecretKeyPath(id);
      writeFileSync(keyPath, `${rawKey}\n`, { encoding: 'utf8', mode: 0o600 });
      try {
        chmodSync(keyPath, 0o600);
      } catch {
        // ignore
      }
      keyHint = buildKeyHint(rawKey);
    } else {
      mkdirSync(this.getProfileDir(id), { recursive: true, mode: 0o700 });
    }

    const now = new Date().toISOString();
    const profile: AccountProfile = {
      id,
      label,
      authMethod: opts.authMethod,
      endpoint,
      proxyUrl,
      isDefault: false,
      keyHint,
      createdAt: now,
      lastUsedAt: now,
    };

    this.state.accounts.push(profile);
    this.state.activeAccountId = id;
    this.persist();

    return {
      ...profile,
      isActive: true,
      hasLocalCredentials: this.profileHasCredentials(profile),
    };
  }

  updateAccount(
    accountId: string,
    patch: { label?: string; endpoint?: string; apiKey?: string; proxyUrl?: string }
  ): AccountPublicInfo {
    const acc = this.state.accounts.find((a) => a.id === accountId);
    if (!acc) throw new Error('未找到指定账号');

    if (typeof patch.label === 'string' && patch.label.trim()) {
      acc.label = patch.label.trim().slice(0, 48);
    }
    if (typeof patch.endpoint === 'string' && patch.endpoint.trim()) {
      const ep = patch.endpoint.trim().replace(/\/+$/, '');
      if (!ep.startsWith('https://') && !ep.startsWith('http://')) {
        throw new Error('服务端点必须以 https:// 或 http:// 开头');
      }
      acc.endpoint = ep;
    }
    if (patch.proxyUrl !== undefined) {
      const p = patch.proxyUrl.trim();
      if (p && !/^https?:\/\/|^socks5?:\/\//i.test(p)) {
        throw new Error('代理地址格式无效');
      }
      acc.proxyUrl = p || undefined;
    }
    if (acc.authMethod === 'apikey' && typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
      const rawKey = patch.apiKey.trim().replace(/^Bearer\s+/i, '');
      const keyPath = this.getSecretKeyPath(acc.id);
      writeFileSync(keyPath, `${rawKey}\n`, { encoding: 'utf8', mode: 0o600 });
      try {
        chmodSync(keyPath, 0o600);
      } catch {
        // ignore
      }
      acc.keyHint = buildKeyHint(rawKey);
    }

    acc.lastUsedAt = new Date().toISOString();
    this.persist();

    return {
      ...acc,
      isActive: acc.id === this.state.activeAccountId,
      hasLocalCredentials: this.profileHasCredentials(acc),
    };
  }

  switchAccount(accountId: string): AccountProfile {
    const acc = this.state.accounts.find((a) => a.id === accountId);
    if (!acc) {
      throw new Error(`账号不存在: ${accountId}`);
    }
    this.state.activeAccountId = acc.id;
    acc.lastUsedAt = new Date().toISOString();
    this.persist();
    return acc;
  }

  clearAccountOAuthCache(accountId: string): { cleared: boolean; note: string } {
    const acc = this.state.accounts.find((a) => a.id === accountId);
    if (!acc) throw new Error(`账号不存在: ${accountId}`);
    if (acc.authMethod !== 'oauth') {
      return { cleared: false, note: 'Platform API 账号请直接更新 API Key' };
    }

    const dir = this.getProfileDir(acc.id);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return {
      cleared: true,
      note: '已清除该账号的独立 OAuth 令牌缓存，即将重新发起浏览器授权（不影响 Hyper3D 或其他插件）。',
    };
  }

  deleteAccount(accountId: string): boolean {
    const acc = this.state.accounts.find((a) => a.id === accountId);
    if (!acc) return false;
    if (acc.isDefault || acc.id === DEFAULT_ACCOUNT_ID) {
      throw new Error('默认 Studio 主账号不可删除（可点击「重新授权」切换其绑定的 Tripo 账号）');
    }

    const dir = this.getProfileDir(acc.id);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
    const secretFile = this.getSecretKeyPath(acc.id);
    if (existsSync(secretFile)) {
      rmSync(secretFile, { force: true });
    }

    this.state.accounts = this.state.accounts.filter((a) => a.id !== accountId);
    if (this.state.activeAccountId === accountId) {
      this.state.activeAccountId = DEFAULT_ACCOUNT_ID;
    }
    this.persist();
    return true;
  }

  // --------------------------------------------------------------------------
  // Jobs, Linked Local Models, Export & Scanner
  // --------------------------------------------------------------------------

  getJobs(): StudioJob[] {
    return this.state.jobs;
  }

  getJob(taskId: string): StudioJob | undefined {
    return this.state.jobs.find((j) => j.taskId === taskId);
  }

  upsertJob(job: StudioJob): StudioJob {
    const idx = this.state.jobs.findIndex((j) => j.taskId === job.taskId);
    if (idx >= 0) {
      const prev = this.state.jobs[idx];
      this.state.jobs[idx] = {
        ...prev,
        ...job,
        source: prev.source === 'chat' ? 'chat' : job.source ?? prev.source,
        conversationId: job.conversationId ?? prev.conversationId,
        localPreviewPath: job.localPreviewPath ?? prev.localPreviewPath,
        displayUrl: job.displayUrl ?? prev.displayUrl,
        previewImageUrl: job.previewImageUrl ?? prev.previewImageUrl,
        remoteModelUrl: job.remoteModelUrl ?? prev.remoteModelUrl,
        files: job.files && job.files.length > 0 ? job.files : prev.files,
        updatedAt: new Date().toISOString(),
      };
    } else {
      this.state.jobs.unshift(job);
      if (this.state.jobs.length > 200) {
        this.state.jobs = this.state.jobs.slice(0, 200);
      }
    }
    this.persist();
    return this.getJob(job.taskId)!;
  }

  removeJob(taskId: string): boolean {
    const before = this.state.jobs.length;
    this.state.jobs = this.state.jobs.filter((j) => j.taskId !== taskId);
    if (this.state.jobs.length !== before) {
      this.persist();
      return true;
    }
    return false;
  }

  linkLocalModel(entry: Omit<LinkedLocalModel, 'registeredAt'>): LinkedLocalModel | null {
    const resolved = resolve(entry.path);
    const ext = extname(resolved).toLowerCase();
    if (!SUPPORTED_MODEL_EXTS.has(ext) || !existsSync(resolved)) {
      return null;
    }

    const now = new Date().toISOString();
    const record: LinkedLocalModel = {
      ...entry,
      path: resolved,
      registeredAt: now,
    };

    const idx = this.state.linkedLocalModels.findIndex((m) => m.path === resolved);
    if (idx >= 0) {
      this.state.linkedLocalModels[idx] = {
        ...this.state.linkedLocalModels[idx],
        ...record,
      };
    } else {
      this.state.linkedLocalModels.unshift(record);
      if (this.state.linkedLocalModels.length > 140) {
        this.state.linkedLocalModels = this.state.linkedLocalModels.slice(0, 140);
      }
    }
    this.persist();
    return record;
  }

  getLinkedLocalModels(): LinkedLocalModel[] {
    return this.state.linkedLocalModels;
  }

  getPreferences(): StudioPreferences {
    return this.state.preferences;
  }

  updatePreferences(patch: Partial<StudioPreferences>): StudioPreferences {
    this.state.preferences = {
      ...this.state.preferences,
      ...patch,
    };
    this.persist();
    return this.state.preferences;
  }

  getJobDownloadDir(taskId: string, customDir?: string): string {
    const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const base = customDir && customDir.trim() ? resolve(customDir.trim()) : this.downloadsDir;
    const target = join(base, safeId);
    mkdirSync(target, { recursive: true });
    return target;
  }

  findArchivedModelForJob(taskId: string): string | undefined {
    const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = join(this.downloadsDir, safeId);
    if (!existsSync(dir)) return undefined;
    try {
      const entries = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && SUPPORTED_MODEL_EXTS.has(extname(e.name).toLowerCase()))
        .map((e) => {
          const full = join(dir, e.name);
          const st = statSync(full);
          return { full, mtimeMs: st.mtimeMs, size: st.size };
        })
        .filter((x) => x.size > 0)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      return entries[0]?.full;
    } catch {
      return undefined;
    }
  }

  /**
   * Non-overwriting export into a workspace/target directory.
   * Automatically appends -2, -3... if a file with the same name already exists.
   */
  exportModelToDir(
    sourcePath: string,
    targetDir: string,
    preferredName?: string
  ): { exportedPath: string; sizeBytes: number; renamed: boolean } {
    const src = resolve(sourcePath);
    if (!existsSync(src)) {
      throw new Error(`源模型文件不存在: ${src}`);
    }
    const ext = extname(src).toLowerCase();
    if (!SUPPORTED_MODEL_EXTS.has(ext)) {
      throw new Error(`不支持导出该文件格式: ${ext}`);
    }

    const destDir = resolve(targetDir.trim() || this.state.preferences.defaultExportDir || this.downloadsDir);
    mkdirSync(destDir, { recursive: true });

    const rawBase = preferredName?.trim()
      ? basename(preferredName.trim(), extname(preferredName.trim()))
      : basename(src, ext);
    const stem = sanitizeFileSegment(rawBase, 'tripo_model');

    let candidate = join(destDir, `${stem}${ext}`);
    let renamed = false;
    let counter = 2;
    while (existsSync(candidate)) {
      if (resolve(candidate) === src) {
        // Exporting onto itself: still write a sibling copy to guarantee non-overwrite
        candidate = join(destDir, `${stem}-${counter}${ext}`);
        renamed = true;
        counter += 1;
        continue;
      }
      candidate = join(destDir, `${stem}-${counter}${ext}`);
      renamed = true;
      counter += 1;
    }

    copyFileSync(src, candidate);
    const st = statSync(candidate);
    return { exportedPath: candidate, sizeBytes: st.size, renamed };
  }

  saveSnapshotPng(base64Png: string, label?: string): { filePath: string; sizeBytes: number } {
    const cleaned = base64Png.replace(/^data:image\/png;base64,/, '');
    const buf = Buffer.from(cleaned, 'base64');
    const safeLabel =
      (label || 'viewport')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'viewport';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filePath = join(this.snapshotsDir, `${stamp}-${safeLabel}.png`);
    writeFileSync(filePath, buf);
    return { filePath, sizeBytes: buf.length };
  }

  scanLocalModels(
    extraDir?: string,
    extraWorkspaces: string[] = [],
    chatDiscoveredFiles: Array<{ path: string; conversationId?: string }> = []
  ): LocalModelEntry[] {
    const results: LocalModelEntry[] = [];
    const seen = new Set<string>();

    const addFileIfValid = (
      filePath: string,
      source: LocalModelEntry['source'],
      meta?: { taskId?: string; conversationId?: string; displayName?: string }
    ) => {
      const resolved = resolve(filePath);
      if (seen.has(resolved) || !existsSync(resolved)) return;
      const ext = extname(resolved).toLowerCase();
      if (!SUPPORTED_MODEL_EXTS.has(ext)) return;
      try {
        const st = statSync(resolved);
        if (st.isFile() && st.size > 0 && st.size <= 150 * 1024 * 1024) {
          seen.add(resolved);
          results.push({
            path: resolved,
            name: meta?.displayName || basename(resolved),
            format: ext.slice(1),
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
            source,
            taskId: meta?.taskId,
            conversationId: meta?.conversationId,
          });
        }
      } catch {
        // ignore unreadable file
      }
    };

    // 1. Explicitly linked local models (registered from chat or Studio)
    for (const linked of this.state.linkedLocalModels) {
      addFileIfValid(linked.path, linked.source === 'chat' ? 'chat' : 'download', {
        taskId: linked.taskId,
        conversationId: linked.conversationId,
        displayName: linked.title ? `${linked.title} (${basename(linked.path)})` : basename(linked.path),
      });
    }

    // 2. Job local preview files
    for (const job of this.state.jobs) {
      if (job.localPreviewPath) {
        addFileIfValid(job.localPreviewPath, job.source === 'chat' ? 'chat' : 'download', {
          taskId: job.taskId,
          conversationId: job.conversationId,
          displayName: `${job.title.slice(0, 32)} · ${basename(job.localPreviewPath)}`,
        });
      }
      for (const f of job.files) {
        if (f.localPath) {
          addFileIfValid(f.localPath, job.source === 'chat' ? 'chat' : 'download', {
            taskId: job.taskId,
            conversationId: job.conversationId,
          });
        }
      }
    }

    // 3. Files directly discovered in Antigravity conversation transcripts
    for (const cf of chatDiscoveredFiles) {
      addFileIfValid(cf.path, 'chat', { conversationId: cf.conversationId });
    }

    const walk = (dir: string, source: LocalModelEntry['source'], depth: number, maxEntries: number) => {
      if (!dir || depth < 0 || results.length >= maxEntries || !existsSync(dir)) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (results.length >= maxEntries) break;
        if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === '__pycache__') {
          continue;
        }
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth > 0) walk(fullPath, source, depth - 1, maxEntries);
        } else if (entry.isFile()) {
          addFileIfValid(fullPath, source);
        }
      }
    };

    // 4. Plugin downloads dir & custom export dir
    walk(this.downloadsDir, 'download', 3, 60);
    if (this.state.preferences.defaultExportDir && this.state.preferences.defaultExportDir !== this.downloadsDir) {
      walk(this.state.preferences.defaultExportDir, 'download', 3, 75);
    }

    // 5. Active Antigravity workspace directories discovered from recent transcripts
    for (const ws of extraWorkspaces.slice(0, 4)) {
      walk(ws, 'workspace', 3, 95);
    }

    // 6. Custom scan dir
    if (extraDir && extraDir.trim()) {
      walk(resolve(extraDir.trim()), 'custom', 2, 110);
    }

    // 7. ~/Downloads shallow scan
    const userDownloads = join(homedir(), 'Downloads');
    if (existsSync(userDownloads)) {
      walk(userDownloads, 'workspace', 1, 120);
    }

    results.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return results.slice(0, 80);
  }

  readModelChunk(
    filePath: string,
    offset = 0,
    chunkBytes = 512 * 1024
  ): {
    filePath: string;
    filename: string;
    format: string;
    offset: number;
    bytesRead: number;
    totalBytes: number;
    done: boolean;
    chunkBase64: string;
  } {
    if (!filePath || filePath.includes('\0')) {
      throw new Error('无效的文件路径');
    }
    const resolved = resolve(filePath);
    if (!existsSync(resolved)) {
      throw new Error(`未找到模型文件: ${resolved}`);
    }
    const ext = extname(resolved).toLowerCase();
    if (!SUPPORTED_MODEL_EXTS.has(ext)) {
      throw new Error(`不支持的 3D 格式 "${ext}"，支持：.glb, .gltf, .obj, .stl, .fbx`);
    }
    const st = statSync(resolved);
    const totalBytes = st.size;
    if (totalBytes > 150 * 1024 * 1024) {
      throw new Error(`模型超过 150 MiB 预览上限 (${(totalBytes / 1048576).toFixed(1)} MiB)`);
    }

    const safeOffset = Math.max(0, Math.min(Math.floor(offset), totalBytes));
    const safeLen = Math.max(16 * 1024, Math.min(Math.floor(chunkBytes), 640 * 1024));
    const toRead = Math.min(safeLen, totalBytes - safeOffset);

    const buf = Buffer.alloc(toRead);
    if (toRead > 0) {
      const fd = openSync(resolved, 'r');
      try {
        readSync(fd, buf, 0, toRead, safeOffset);
      } finally {
        closeSync(fd);
      }
    }

    return {
      filePath: resolved,
      filename: basename(resolved),
      format: ext.slice(1),
      offset: safeOffset,
      bytesRead: toRead,
      totalBytes,
      done: safeOffset + toRead >= totalBytes,
      chunkBase64: buf.toString('base64'),
    };
  }

  async readModelChunkForPreview(opts: {
    filePath?: string;
    previewToken?: string;
    offset?: number;
    chunkBytes?: number;
    unpackMode?: GlbUnpackMode;
  }): Promise<{
    filePath: string;
    filename: string;
    format: string;
    offset: number;
    bytesRead: number;
    totalBytes: number;
    done: boolean;
    chunkBase64: string;
    unpacked?: boolean;
  }> {
    const offset = opts.offset ?? 0;
    const chunkBytes = opts.chunkBytes ?? 512 * 1024;
    const safeLen = Math.max(16 * 1024, Math.min(Math.floor(chunkBytes), 640 * 1024));

    if (opts.previewToken) {
      const entry = this.previewBuffers.get(opts.previewToken);
      if (!entry) {
        throw new Error('临时预览缓存已失效，请重新拖入 3D 模型');
      }
      const totalBytes = entry.buffer.length;
      const safeOffset = Math.max(0, Math.min(Math.floor(offset), totalBytes));
      const toRead = Math.min(safeLen, totalBytes - safeOffset);
      const slice = entry.buffer.subarray(safeOffset, safeOffset + toRead);
      return {
        filePath: `preview://${opts.previewToken}`,
        filename: entry.filename,
        format: entry.format,
        offset: safeOffset,
        bytesRead: toRead,
        totalBytes,
        done: safeOffset + toRead >= totalBytes,
        chunkBase64: slice.toString('base64'),
        unpacked: true,
      };
    }

    const filePath = opts.filePath || '';
    if (!filePath || filePath.includes('\0')) {
      throw new Error('无效的文件路径');
    }
    const resolved = resolve(filePath);
    if (!existsSync(resolved)) {
      throw new Error(`未找到模型文件: ${resolved}`);
    }
    const ext = extname(resolved).toLowerCase();
    if (!SUPPORTED_MODEL_EXTS.has(ext)) {
      throw new Error(`不支持的 3D 格式 "${ext}"，支持：.glb, .gltf, .obj, .stl, .fbx`);
    }
    const st = statSync(resolved);
    if (st.size > 150 * 1024 * 1024) {
      throw new Error(`模型超过 150 MiB 预览上限 (${(st.size / 1048576).toFixed(1)} MiB)`);
    }

    const unpackMode: GlbUnpackMode = opts.unpackMode ?? 'draco';
    if (ext === '.glb' && unpackMode !== 'none') {
      const unpacked = await this.glbCache.getOrUnpackFile(resolved, st.mtimeMs, st.size, unpackMode);
      if (unpacked) {
        const totalBytes = unpacked.buffer.length;
        const safeOffset = Math.max(0, Math.min(Math.floor(offset), totalBytes));
        const toRead = Math.min(safeLen, totalBytes - safeOffset);
        const slice = unpacked.buffer.subarray(safeOffset, safeOffset + toRead);
        return {
          filePath: resolved,
          filename: basename(resolved),
          format: 'glb',
          offset: safeOffset,
          bytesRead: toRead,
          totalBytes,
          done: safeOffset + toRead >= totalBytes,
          chunkBase64: slice.toString('base64'),
          unpacked: unpacked.unpackedMeshopt || unpacked.unpackedDraco,
        };
      }
    }

    return {
      ...this.readModelChunk(resolved, offset, chunkBytes),
      unpacked: false,
    };
  }

  async receiveDroppedGlbChunk(opts: {
    sessionId: string;
    filename: string;
    chunkIndex: number;
    totalChunks: number;
    chunkBase64: string;
  }): Promise<{
    ready: boolean;
    previewToken?: string;
    filename: string;
    format: string;
    totalBytes?: number;
  }> {
    const sid = opts.sessionId.trim();
    if (!sid || opts.totalChunks < 1 || opts.totalChunks > 300 || opts.chunkIndex < 0 || opts.chunkIndex >= opts.totalChunks) {
      throw new Error('无效的拖拽分片参数');
    }

    // Evict stale upload sessions (> 10 min)
    const now = Date.now();
    for (const [k, v] of this.dropUploads.entries()) {
      if (now - v.createdAt > 10 * 60 * 1000) this.dropUploads.delete(k);
    }

    let session = this.dropUploads.get(sid);
    if (!session) {
      session = {
        filename: basename(opts.filename || 'dropped.glb'),
        totalChunks: opts.totalChunks,
        chunks: new Array<Buffer | undefined>(opts.totalChunks).fill(undefined),
        createdAt: now,
      };
      this.dropUploads.set(sid, session);
    }

    session.chunks[opts.chunkIndex] = Buffer.from(opts.chunkBase64 || '', 'base64');
    const allReceived = session.chunks.every((c) => c !== undefined);
    if (!allReceived) {
      return { ready: false, filename: session.filename, format: 'glb' };
    }

    this.dropUploads.delete(sid);
    const merged = Buffer.concat(session.chunks as Buffer[]);
    if (merged.length > 150 * 1024 * 1024) {
      throw new Error('拖拽模型超过 150 MiB 预览上限');
    }

    const unpacked = await unpackGlbBuffer(merged, 'all');
    const previewToken = `drop_${randomUUID().slice(0, 12)}`;

    // Keep at most 2 unpacked drop previews in memory
    while (this.previewBuffers.size >= 2) {
      const oldestKey = this.previewBuffers.keys().next().value;
      if (oldestKey) this.previewBuffers.delete(oldestKey);
      else break;
    }

    this.previewBuffers.set(previewToken, {
      filename: session.filename,
      format: 'glb',
      buffer: unpacked.buffer,
      createdAt: Date.now(),
    });

    return {
      ready: true,
      previewToken,
      filename: session.filename,
      format: 'glb',
      totalBytes: unpacked.buffer.length,
    };
  }
}
