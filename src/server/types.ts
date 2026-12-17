export type GenMode = 'text' | 'image' | 'multiview';

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'unknown';

export type ViewportBg = 'obsidian' | 'clay' | 'alabaster' | 'blueprint';
export type LightPreset = 'studio' | 'dramatic' | 'warm' | 'daylight';
export type ThemeOverride = 'auto' | 'dark' | 'light';

export type AuthMethod = 'oauth' | 'apikey';

export interface AccountBalance {
  balance?: number;
  frozen?: number;
  currency?: string;
  balanceAmount?: string;
  frozenAmount?: string;
  displayText: string;
  checkedAt: string;
}

export interface AccountProfile {
  id: string;
  label: string;
  authMethod: AuthMethod;
  endpoint: string;
  proxyUrl?: string;
  isDefault?: boolean;
  /** Non-secret display suffix for API key profiles (e.g. "••••a9f2") */
  keyHint?: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface AccountPublicInfo extends AccountProfile {
  isActive: boolean;
  hasLocalCredentials: boolean;
  balance?: AccountBalance;
}

export interface ResolvedAccountRuntime {
  profile: AccountProfile;
  /** Isolated MCP_REMOTE_CONFIG_DIR for OAuth accounts */
  mcpConfigDir?: string;
  /** 0600 private key file for API key accounts */
  secretKeyPath?: string;
}

export interface StudioJobFile {
  name: string;
  format: string;
  sizeBytes?: number;
  localPath?: string;
  kind?: 'pbr' | 'base' | 'preview' | 'other';
}

export interface StudioJob {
  taskId: string;
  mode: GenMode;
  title: string;
  prompt?: string;
  negativePrompt?: string;
  modelVersion?: string;
  channel: AuthMethod;
  accountId: string;
  accountLabel?: string;
  params: Record<string, unknown>;
  status: JobStatus;
  progress?: number;
  displayUrl?: string;
  previewImageUrl?: string;
  /** Server-side cached remote model download URL (never echoed as secrets to LLM text) */
  remoteModelUrl?: string;
  files: StudioJobFile[];
  localPreviewPath?: string;
  error?: string;
  source: 'studio' | 'chat';
  conversationId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CloudAssetItem {
  id: string;
  taskId?: string;
  modelId?: string;
  title: string;
  mode?: string;
  status?: string;
  createdAt?: string;
  thumbnailUrl?: string;
  modelUrl?: string;
  displayUrl?: string;
  raw?: Record<string, unknown>;
}

export interface LinkedLocalModel {
  path: string;
  title?: string;
  taskId?: string;
  conversationId?: string;
  source: 'chat' | 'studio';
  registeredAt: string;
}

export interface LocalModelEntry {
  path: string;
  name: string;
  format: string;
  sizeBytes: number;
  mtimeMs: number;
  source: 'chat' | 'download' | 'workspace' | 'custom';
  taskId?: string;
  conversationId?: string;
}

export interface StudioPreferences {
  themeOverride: ThemeOverride;
  viewportBg: ViewportBg;
  lightPreset: LightPreset;
  showGrid: boolean;
  autoRotate: boolean;
  autoSyncChatToLocal: boolean;
  defaultModelVersion: string;
  defaultExportDir: string;
  scanDir: string;
}

export interface StudioState {
  version: 1;
  activeAccountId: string;
  accounts: AccountProfile[];
  jobs: StudioJob[];
  linkedLocalModels: LinkedLocalModel[];
  preferences: StudioPreferences;
}

export interface UpstreamHealth {
  connected: boolean;
  state: 'connected' | 'connecting' | 'auth_pending' | 'disconnected' | 'error';
  channel: AuthMethod;
  endpoint: string;
  toolCount: number;
  discoveredTools?: string[];
  activeAccountId: string;
  activeAccountLabel: string;
  activeAuthMethod: AuthMethod;
  balance?: AccountBalance;
  pendingAuthUrl?: string;
  lastError?: string;
  checkedAt: string;
}

export interface ChatSyncSummary {
  conversationsScanned: number;
  discoveredTasks: number;
  newlySyncedJobs: number;
  autoDownloadedCount: number;
  discoveredLocalFiles: number;
  syncedAt: string;
}

export interface StudioBootstrapPayload {
  initialMode: GenMode;
  initialModelPath?: string;
  initialTaskId?: string;
  focusViewport: boolean;
  health: UpstreamHealth;
  accounts: AccountPublicInfo[];
  activeAccountId: string;
  jobs: StudioJob[];
  localModels: LocalModelEntry[];
  preferences: StudioPreferences;
  lastSync?: ChatSyncSummary;
  dataDir: string;
  pluginVersion: string;
}
