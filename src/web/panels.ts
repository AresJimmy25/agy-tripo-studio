import type {
  AccountPublicInfo,
  AuthMethod,
  CloudAssetItem,
  GenMode,
  LocalModelEntry,
  StudioJob,
  StudioPreferences,
  UpstreamHealth,
} from '../server/types.js';

export interface UploadedImageDraft {
  filename: string;
  dataUrl: string;
  base64Data: string;
}

export interface CreatorFormState {
  prompt: string;
  negativePrompt: string;
  modelVersion: string;
  texture: boolean;
  pbr: boolean;
  faceLimit: string;
  style: string;
  seed: string;
  showAdvanced: boolean;
  singleImage: UploadedImageDraft | null;
  singleImagePath: string;
  views: Partial<Record<'front' | 'left' | 'back' | 'right', UploadedImageDraft>>;
}

export const STARTER_PROMPTS: Array<{ label: string; prompt: string }> = [
  {
    label: '钛金机甲头盔',
    prompt:
      'Precision sculptural cybernetic samurai helmet bust, matte anodized dark titanium shell with micro electric-lime optical visor seam, crisp industrial hard-surface bevels, neutral studio product lighting',
  },
  {
    label: '宋瓷茶壶',
    prompt:
      'Minimalist Song dynasty celadon porcelain teapot with carved walnut handle and subtle crackle ceramic glaze, museum object proportions, clean silhouette',
  },
  {
    label: '侦察无人机',
    prompt:
      'Compact industrial reconnaissance quad-drone, matte carbon fiber chassis, precision machined aluminum gimbal camera dome, sleek aerospace design',
  },
  {
    label: '赛博石狮',
    prompt:
      'Contemporary sculptural guardian lion statue fusing traditional Chinese stone carving with geometric dark basalt facets and subtle brass inlay, museum plinth ready',
  },
];

const MODEL_VERSION_OPTIONS = [
  { id: 'auto', name: '自动推荐', sub: '跟随通道旗舰' },
  { id: 'v3.5-20261108', name: 'H3.5 旗舰', sub: '超高精几何+PBR' },
  { id: 'v3.1-20260211', name: 'H3.1 精密', sub: 'AAA 道具标准' },
  { id: 'P2-20260801', name: 'P2 拓扑', sub: '原生干净四边面' },
];

const MODE_LABELS: Record<GenMode, string> = {
  text: '文生',
  image: '单图',
  multiview: '多视图',
};

const STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '生成中',
  completed: '已完成',
  failed: '失败',
  unknown: '待确认',
};

const VIEW_SLOTS: Array<{ key: 'front' | 'left' | 'back' | 'right'; label: string; code: string }> = [
  { key: 'front', label: '前视图', code: 'FRONT · 0°' },
  { key: 'left', label: '左视图', code: 'LEFT · 90°' },
  { key: 'back', label: '背视图', code: 'BACK · 180°' },
  { key: 'right', label: '右视图', code: 'RIGHT · 270°' },
];

export function esc(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatCompactNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

export function formatTimeAgo(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

export function renderCreatorPanel(mode: GenMode, form: CreatorFormState): string {
  const sections: string[] = [];

  if (mode === 'text') {
    sections.push(`
      <div class="field-group">
        <div class="field-label">
          <span>创作提示词</span>
          <span class="field-hint">支持中 / 英</span>
        </div>
        <textarea
          id="input-prompt"
          class="input-area"
          placeholder="描述主体形态、材质质感与结构细节，例如：哑光钛金与陶瓷拼接的未来派茶具，干净几何倒角…"
        >${esc(form.prompt)}</textarea>
        <div class="starter-row">
          ${STARTER_PROMPTS.map(
            (s, i) =>
              `<button type="button" class="starter-chip" data-starter-idx="${i}">✦ ${esc(s.label)}</button>`
          ).join('')}
        </div>
      </div>
    `);
  } else if (mode === 'image') {
    sections.push(`
      <div class="field-group">
        <div class="field-label">
          <span>参考概念图</span>
          <span class="field-hint">PNG / JPG / WEBP</span>
        </div>
        <div id="single-image-drop" class="dropzone" data-drop-single="1">
          ${
            form.singleImage
              ? `
                <img src="${esc(form.singleImage.dataUrl)}" alt="参考图预览" />
                <div class="dropzone-caption">${esc(form.singleImage.filename)}</div>
                <button type="button" class="dropzone-clear" data-clear-single="1" title="清空参考图">✕</button>
              `
              : `
                <div style="font-size:20px;color:var(--accent)">＋</div>
                <div class="dropzone-caption">点击选择或拖拽参考图到此处</div>
                <div class="field-hint">主体居中、背景干净效果最佳</div>
              `
          }
          <input id="single-image-file" type="file" accept="image/png,image/jpeg,image/webp" class="hidden" />
        </div>
        <input
          id="input-single-path"
          class="input-line"
          type="text"
          placeholder="或直接粘贴本机图片绝对路径（如 /Users/.../ref.png）"
          value="${esc(form.singleImagePath)}"
        />
      </div>
      <div class="field-group">
        <div class="field-label">
          <span>补充描述（可选）</span>
          <span class="field-hint">增强材质细节</span>
        </div>
        <input
          id="input-prompt"
          class="input-line"
          type="text"
          placeholder="例如：陶瓷高光釉面，底部金属底座"
          value="${esc(form.prompt)}"
        />
      </div>
    `);
  } else {
    sections.push(`
      <div class="field-group">
        <div class="field-label">
          <span>四向正交视图</span>
          <span class="field-hint">至少上传 2 张（推荐前+侧+背）</span>
        </div>
        <div class="multiview-grid">
          ${VIEW_SLOTS.map((slot) => {
            const img = form.views[slot.key];
            return `
              <div class="mv-slot ${img ? 'filled' : ''}" data-mv-slot="${slot.key}">
                ${
                  img
                    ? `
                      <img src="${esc(img.dataUrl)}" alt="${esc(slot.label)}" />
                      <button type="button" class="dropzone-clear" data-clear-mv="${slot.key}" title="清空${esc(slot.label)}">✕</button>
                    `
                    : `<div style="font-size:16px;color:var(--text-muted)">＋</div>`
                }
                <span class="mv-tag">${esc(slot.label)} · ${esc(slot.code.split(' · ')[0])}</span>
                <input type="file" accept="image/png,image/jpeg,image/webp" class="hidden" data-mv-input="${slot.key}" />
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `);
  }

  // Model version cards
  sections.push(`
    <div class="field-group">
      <div class="field-label">
        <span>Tripo 模型引擎</span>
        <span class="field-hint">${esc(form.modelVersion)}</span>
      </div>
      <div class="version-grid">
        ${MODEL_VERSION_OPTIONS.map(
          (v) => `
            <button type="button" class="ver-card ${form.modelVersion === v.id ? 'active' : ''}" data-model-ver="${esc(v.id)}">
              <span class="ver-name">${esc(v.name)}</span>
              <span class="ver-sub">${esc(v.sub)}</span>
            </button>
          `
        ).join('')}
      </div>
    </div>
  `);

  // Clean PBR & Texture switches
  sections.push(`
    <div class="field-group">
      <div class="toggle-row">
        <div class="toggle-copy">
          <span class="toggle-title">PBR 物理材质贴图</span>
          <span class="toggle-desc">生成金属度 / 粗糙度 / 法线通道</span>
        </div>
        <button type="button" class="switch ${form.pbr ? 'on' : ''}" data-toggle-field="pbr" aria-pressed="${form.pbr}"></button>
      </div>
      <div class="toggle-row">
        <div class="toggle-copy">
          <span class="toggle-title">生成表面贴图</span>
          <span class="toggle-desc">关闭时输出纯白模几何体</span>
        </div>
        <button type="button" class="switch ${form.texture ? 'on' : ''}" data-toggle-field="texture" aria-pressed="${form.texture}"></button>
      </div>
    </div>
  `);

  // Collapsible advanced parameters
  sections.push(`
    <div class="field-group">
      <button type="button" class="advanced-toggle" id="btn-toggle-advanced">
        <span>高级参数（负向词 / 面数 / 风格 / 种子）</span>
        <span>${form.showAdvanced ? '▴' : '▾'}</span>
      </button>
      ${
        form.showAdvanced
          ? `
            <div class="advanced-box">
              <div class="field-group">
                <span class="field-label">负向提示词</span>
                <input id="input-neg-prompt" class="input-line" type="text" placeholder="不希望出现的元素，如 blurry, broken mesh" value="${esc(form.negativePrompt)}" />
              </div>
              <div class="two-col">
                <div class="field-group">
                  <span class="field-label">面数上限</span>
                  <input id="input-face-limit" class="input-line" type="number" min="500" max="2000000" placeholder="自动" value="${esc(form.faceLimit)}" />
                </div>
                <div class="field-group">
                  <span class="field-label">随机种子</span>
                  <input id="input-seed" class="input-line" type="number" placeholder="随机" value="${esc(form.seed)}" />
                </div>
              </div>
              <div class="field-group">
                <span class="field-label">风格标签（可选）</span>
                <select id="input-style" class="input-select">
                  <option value="" ${form.style === '' ? 'selected' : ''}>默认写实 / 原图还原</option>
                  <option value="person:person2cartoon" ${form.style === 'person:person2cartoon' ? 'selected' : ''}>卡通角色</option>
                  <option value="object:clay" ${form.style === 'object:clay' ? 'selected' : ''}>粘土雕塑</option>
                  <option value="object:steampunk" ${form.style === 'object:steampunk' ? 'selected' : ''}>蒸汽朋克</option>
                  <option value="object:barbie" ${form.style === 'object:barbie' ? 'selected' : ''}>潮玩手办</option>
                  <option value="object:christmas" ${form.style === 'object:christmas' ? 'selected' : ''}>节日装饰</option>
                </select>
              </div>
            </div>
          `
          : ''
      }
    </div>
  `);

  return sections.join('');
}

export function renderCreatorFooter(health: UpstreamHealth, submitting: boolean): string {
  const channelLabel = health.channel === 'oauth' ? 'Studio OAuth' : 'Platform API v3';
  const balText = health.balance?.displayText || (health.connected ? '已就绪' : '点击右上角账号可连接');
  return `
    <button type="button" id="btn-submit-gen" class="btn-primary-lime" ${submitting ? 'disabled' : ''}>
      ${submitting ? '正在提交至 Tripo…' : '✦ 生成 3D 模型'}
    </button>
    <div class="footer-hint">
      <span>${esc(health.activeAccountLabel)} · ${esc(channelLabel)}</span>
      <span>${esc(balText)}</span>
    </div>
  `;
}

export function renderRightRail(opts: {
  tab: 'jobs' | 'cloud' | 'local';
  jobs: StudioJob[];
  jobFilter: 'all' | 'chat' | 'studio' | 'active';
  cloudAssets: CloudAssetItem[];
  cloudNote?: string;
  cloudLoading: boolean;
  localModels: LocalModelEntry[];
  localFilter: 'all' | 'chat' | 'download' | 'workspace';
  activeTaskId?: string;
  activeLocalPath?: string;
  health: UpstreamHealth;
}): string {
  if (opts.tab === 'jobs') {
    const filtered = opts.jobs.filter((j) => {
      if (opts.jobFilter === 'chat') return j.source === 'chat';
      if (opts.jobFilter === 'studio') return j.source === 'studio';
      if (opts.jobFilter === 'active') return j.status === 'queued' || j.status === 'running';
      return true;
    });

    const filterBar = `
      <div class="filter-strip">
        ${(
          [
            ['all', '全部'],
            ['chat', '对话同步'],
            ['studio', '工作台'],
            ['active', '进行中'],
          ] as const
        )
          .map(
            ([id, label]) =>
              `<button type="button" class="filter-chip ${opts.jobFilter === id ? 'active' : ''}" data-job-filter="${id}">${label}</button>`
          )
          .join('')}
      </div>
    `;

    if (filtered.length === 0) {
      return (
        filterBar +
        `<div class="empty-state">
          <strong>暂无匹配的 Tripo 任务</strong>
          <span>在左侧发起生成，或直接在反重力对话里说「帮我生成一个 3D 模型」，进度与成品会自动同步到这里。</span>
        </div>`
      );
    }

    return (
      filterBar +
      filtered
        .map((j) => {
          const isRunning = j.status === 'queued' || j.status === 'running';
          const isSelected = Boolean(opts.activeTaskId && opts.activeTaskId === j.taskId);
          const statusLabel =
            isRunning && typeof j.progress === 'number'
              ? `${STATUS_LABELS[j.status] || j.status} ${j.progress}%`
              : STATUS_LABELS[j.status] || j.status;

          return `
            <article class="asset-card ${isSelected ? 'selected' : ''}">
              <div class="card-head">
                <div class="card-title">${esc(j.title)}</div>
                <span class="pill-tag ${esc(j.status)}">${esc(statusLabel)}</span>
              </div>
              <div class="card-badges">
                <span class="pill-tag ${j.source === 'chat' ? 'chat' : ''}">${j.source === 'chat' ? '对话同步' : '工作台'}</span>
                <span class="pill-tag">${esc(MODE_LABELS[j.mode] || j.mode)}</span>
                <span class="pill-tag">${j.channel === 'oauth' ? 'OAuth' : 'API'}</span>
                ${j.modelVersion && j.modelVersion !== 'auto' ? `<span class="pill-tag">${esc(j.modelVersion.split('-')[0])}</span>` : ''}
              </div>
              ${
                isRunning
                  ? `<div class="progress-track"><div class="progress-fill" style="width:${Math.max(8, j.progress ?? 12)}%"></div></div>`
                  : ''
              }
              ${j.error ? `<div style="font-size:11px;color:var(--danger)">${esc(j.error)}</div>` : ''}
              <div class="card-meta">
                <span>${esc(j.accountLabel || 'Tripo')}</span>
                <span>· ${esc(formatTimeAgo(j.updatedAt || j.createdAt))}</span>
                ${j.localPreviewPath ? `<span>· 已归档</span>` : ''}
              </div>
              <div class="card-actions">
                ${
                  j.status === 'completed'
                    ? `<button type="button" class="lime-xs" data-preview-job="${esc(j.taskId)}">3D 预览</button>`
                    : `<button type="button" class="ghost-xs" data-poll-job="${esc(j.taskId)}">刷新进度</button>`
                }
                ${
                  j.localPreviewPath
                    ? `
                      <button type="button" class="ghost-xs" data-export-path="${esc(j.localPreviewPath)}" data-export-name="${esc(j.title)}">导出</button>
                      <button type="button" class="ghost-xs" data-copy-text="${esc(j.localPreviewPath)}">复制路径</button>
                    `
                    : j.status === 'completed'
                      ? `<button type="button" class="ghost-xs" data-download-job="${esc(j.taskId)}">下载归档</button>`
                      : ''
                }
                <button type="button" class="ghost-xs" data-remove-job="${esc(j.taskId)}" title="移除卡片">移除</button>
              </div>
            </article>
          `;
        })
        .join('')
    );
  }

  if (opts.tab === 'cloud') {
    const headerAction = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <span class="field-hint">${opts.health.channel === 'oauth' ? 'Studio OAuth 网页云库' : 'Platform API 模式'}</span>
        <button type="button" class="ghost-xs" id="btn-refresh-cloud">${opts.cloudLoading ? '拉取中…' : '↻ 刷新云库'}</button>
      </div>
    `;

    if (opts.cloudLoading) {
      return headerAction + `<div class="empty-state"><strong>正在拉取 Tripo 云端资产…</strong></div>`;
    }

    if (opts.cloudAssets.length === 0) {
      return (
        headerAction +
        `<div class="empty-state">
          <strong>${opts.health.channel === 'apikey' ? '当前为 Platform API 通道' : '云库暂无可展示条目'}</strong>
          <span>${esc(opts.cloudNote || '连接 Tripo Studio OAuth 账号后，点击「刷新云库」即可拉取你在 studio.tripo3d.ai 生成的历史资产。')}</span>
        </div>`
      );
    }

    return (
      headerAction +
      opts.cloudAssets
        .map(
          (item) => `
            <article class="asset-card">
              <div class="card-head">
                <div class="card-title">${esc(item.title)}</div>
                ${item.status ? `<span class="pill-tag">${esc(item.status)}</span>` : ''}
              </div>
              <div class="card-meta">
                <span>ID: ${esc(item.id.slice(0, 12))}</span>
                ${item.createdAt ? `<span>· ${esc(formatTimeAgo(item.createdAt))}</span>` : ''}
              </div>
              <div class="card-actions">
                <button
                  type="button"
                  class="lime-xs"
                  data-cloud-preview="${esc(item.taskId || item.id)}"
                  data-cloud-model-id="${esc(item.modelId || '')}"
                  data-cloud-title="${esc(item.title)}"
                >下载并 3D 预览</button>
              </div>
            </article>
          `
        )
        .join('')
    );
  }

  // Local archive tab
  const filteredLocal = opts.localModels.filter((m) => {
    if (opts.localFilter === 'all') return true;
    return m.source === opts.localFilter;
  });

  const localFilterBar = `
    <div class="filter-strip">
      ${(
        [
          ['all', '全部'],
          ['chat', '对话成品'],
          ['download', '已归档'],
          ['workspace', '工作区'],
        ] as const
      )
        .map(
          ([id, label]) =>
            `<button type="button" class="filter-chip ${opts.localFilter === id ? 'active' : ''}" data-local-filter="${id}">${label}</button>`
        )
        .join('')}
    </div>
  `;

  if (filteredLocal.length === 0) {
    return (
      localFilterBar +
      `<div class="empty-state">
        <strong>暂未发现本地 3D 模型</strong>
        <span>可把电脑上的 .glb / .fbx / .obj / .stl 直接拖进中央 3D 舞台预览，或等待 Tripo 生成自动归档。</span>
      </div>`
    );
  }

  const srcLabels: Record<string, string> = {
    chat: '对话成品',
    download: '已归档',
    workspace: '工作区',
    custom: '扫描目录',
  };

  return (
    localFilterBar +
    filteredLocal
      .map((m) => {
        const isSelected = Boolean(opts.activeLocalPath && opts.activeLocalPath === m.path);
        return `
          <article class="asset-card ${isSelected ? 'selected' : ''}">
            <div class="card-head">
              <div class="card-title">${esc(m.name)}</div>
              <span class="pill-tag">${esc(m.format.toUpperCase())}</span>
            </div>
            <div class="card-badges">
              <span class="pill-tag ${m.source === 'chat' ? 'chat' : ''}">${esc(srcLabels[m.source] || m.source)}</span>
              <span class="pill-tag">${esc(formatBytes(m.sizeBytes))}</span>
            </div>
            <div class="card-meta" title="${esc(m.path)}">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:290px">${esc(m.path)}</span>
            </div>
            <div class="card-actions">
              <button type="button" class="lime-xs" data-preview-local="${esc(m.path)}">3D 预览</button>
              <button type="button" class="ghost-xs" data-export-path="${esc(m.path)}" data-export-name="${esc(m.name)}">导出副本</button>
              <button type="button" class="ghost-xs" data-copy-text="${esc(m.path)}">复制路径</button>
            </div>
          </article>
        `;
      })
      .join('')
  );
}

export function renderAccountPopover(accounts: AccountPublicInfo[], health: UpstreamHealth): string {
  const statusMap: Record<UpstreamHealth['state'], string> = {
    connected: '已连接',
    connecting: '连接中…',
    auth_pending: '等待浏览器授权…',
    disconnected: '待连接',
    error: '连接异常',
  };

  return `
    <div class="pop-head">
      <div>
        <div class="pop-title">Tripo 多账号切换</div>
        <div class="pop-sub">对话生成与工作台实时跟随当前激活账号</div>
      </div>
      <span class="pill-tag">${esc(statusMap[health.state] || health.state)}</span>
    </div>
    ${
      health.lastError
        ? `<div class="info-callout" style="margin-bottom:10px;border-color:rgba(251,113,133,0.4);color:var(--danger)">${esc(health.lastError)}</div>`
        : ''
    }
    <div class="acc-list">
      ${accounts
        .map((acc) => {
          const isOAuth = acc.authMethod === 'oauth';
          const credText = isOAuth
            ? acc.hasLocalCredentials
              ? '已缓存独立令牌'
              : '未登录授权'
            : acc.keyHint || '未配置密钥';
          const balText = acc.balance?.displayText;
          return `
            <div class="acc-card ${acc.isActive ? 'active' : ''}">
              <div class="acc-card-top">
                <div class="acc-card-name">
                  ${acc.isActive ? '<span style="color:var(--accent)">●</span>' : ''}
                  <span>${esc(acc.label)}</span>
                </div>
                <span class="channel-tag ${acc.authMethod}">${isOAuth ? 'Studio OAuth' : 'Platform API'}</span>
              </div>
              <div class="acc-card-meta">
                <span>${esc(credText)}</span>
                ${balText ? `<span style="color:var(--accent)">· ${esc(balText)}</span>` : ''}
              </div>
              <div class="acc-card-actions">
                ${
                  acc.isActive
                    ? `
                      <button type="button" class="lime-xs" data-connect-active="1">${
                        isOAuth ? (health.connected ? '重连验证' : '浏览器登录授权') : '测试余额'
                      }</button>
                      <button type="button" class="ghost-xs" data-reauth-acc="${esc(acc.id)}" data-reauth-method="${acc.authMethod}">${
                        isOAuth ? '重新授权/换号' : '更新 Key'
                      }</button>
                    `
                    : `
                      <button type="button" class="lime-xs" data-switch-acc="${esc(acc.id)}">切换到此账号</button>
                      ${
                        !acc.isDefault
                          ? `<button type="button" class="danger-xs" data-delete-acc="${esc(acc.id)}">删除</button>`
                          : ''
                      }
                    `
                }
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
    <div class="pop-foot">
      <button type="button" id="btn-open-add-acc" class="lime-xs" style="flex:1;justify-content:center;height:32px">+ 添加新账号</button>
      <button type="button" id="btn-refresh-active-acc" class="ghost-xs" style="height:32px">↻ 刷新状态</button>
    </div>
  `;
}

export function renderAccountModalBody(method: AuthMethod, mode: 'add' | 'updateKey', targetAcc?: AccountPublicInfo): string {
  if (mode === 'updateKey' && targetAcc) {
    return `
      <div class="info-callout">
        正在更新账号 <strong>${esc(targetAcc.label)}</strong> 的 Platform API Key。密钥将以 <code>0600</code> 权限写入本地独立密钥目录，永不落日志或暴露给对话模型。
      </div>
      <div class="field-group">
        <span class="field-label">新的 Tripo Platform API Key</span>
        <input id="acc-apikey" class="input-line" type="password" placeholder="tsk_..." autocomplete="off" />
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:4px;">
        <button type="button" class="ghost-xs" data-close-modal="account-modal" style="height:34px;padding:0 14px">取消</button>
        <button type="button" id="btn-save-updated-key" class="lime-xs" data-target-id="${esc(targetAcc.id)}" style="height:34px;padding:0 16px">保存并验证余额</button>
      </div>
    `;
  }

  return `
    <div class="auth-method-grid">
      <button type="button" class="auth-method-card ${method === 'oauth' ? 'active' : ''}" data-pick-auth="oauth">
        <span class="auth-method-title">Tripo Studio OAuth</span>
        <span class="auth-method-desc">共享 studio.tripo3d.ai 网页订阅/每日积分与云库，独立目录隔离</span>
      </button>
      <button type="button" class="auth-method-card ${method === 'apikey' ? 'active' : ''}" data-pick-auth="apikey">
        <span class="auth-method-title">Platform API Key (v3)</span>
        <span class="auth-method-desc">使用 platform.tripo3d.ai 开发者 tsk_... 密钥直连官方 v3 REST</span>
      </button>
    </div>

    <div class="field-group">
      <span class="field-label">账号备注名称</span>
      <input id="acc-label" class="input-line" type="text" placeholder="${method === 'oauth' ? '例如：个人主力号 / 工作室小号' : '例如：开发者 API 账号'}" />
    </div>

    ${
      method === 'apikey'
        ? `
          <div class="field-group">
            <span class="field-label">Tripo API Key（tsk_...）</span>
            <input id="acc-apikey" class="input-line" type="password" placeholder="粘贴 platform.tripo3d.ai 生成的 tsk_ 密钥" autocomplete="off" />
          </div>
          <div class="field-group">
            <span class="field-label">API Endpoint（支持 v3 / 兼容 v2）</span>
            <input id="acc-endpoint" class="input-line" type="text" value="https://openapi.tripo3d.ai/v3" />
          </div>
        `
        : `
          <div class="field-group">
            <span class="field-label">Tripo Studio MCP Endpoint</span>
            <input id="acc-endpoint" class="input-line" type="text" value="https://msapi.tripo3d.ai/mcp" />
          </div>
          <div class="info-callout">
            每个 OAuth 账号拥有独立的隔离凭据目录（不干扰主号及 Hyper3D）。若需绑定第二个网页账号，发起授权时可点击顶部提示条的<strong>「复制授权链接」</strong>粘贴至 Chrome 无痕窗口登录。
          </div>
        `
    }

    <div class="field-group">
      <span class="field-label">可选 HTTP 代理（留空自动跟随系统）</span>
      <input id="acc-proxy" class="input-line" type="text" placeholder="http://127.0.0.1:7890" />
    </div>

    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:4px;">
      <button type="button" class="ghost-xs" data-close-modal="account-modal" style="height:34px;padding:0 14px">取消</button>
      <button type="button" id="btn-submit-add-acc" class="lime-xs" style="height:34px;padding:0 16px">${
        method === 'oauth' ? '创建并打开浏览器授权' : '保存密钥并测试连通'
      }</button>
    </div>
  `;
}

export function renderExportModalBody(sourcePath: string, defaultDir: string, defaultName: string): string {
  return `
    <div class="info-callout">
      导出采用<strong>严格防覆盖策略</strong>：若目标目录已存在同名文件，将自动递增为 <code>-2</code>、<code>-3</code>，绝不覆盖已有项目资产。
    </div>
    <div class="field-group">
      <span class="field-label">源文件</span>
      <input class="input-line" type="text" value="${esc(sourcePath)}" readonly style="opacity:0.75" />
    </div>
    <div class="field-group">
      <span class="field-label">目标目录（默认当前活跃工作区或偏好目录）</span>
      <input id="export-target-dir" class="input-line" type="text" value="${esc(defaultDir)}" placeholder="/Users/.../outputs" />
    </div>
    <div class="field-group">
      <span class="field-label">导出文件名（不含扩展名）</span>
      <input id="export-pref-name" class="input-line" type="text" value="${esc(defaultName)}" placeholder="tripo_asset" />
    </div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:4px;">
      <button type="button" class="ghost-xs" data-close-modal="export-modal" style="height:34px;padding:0 14px">取消</button>
      <button type="button" id="btn-confirm-export" class="lime-xs" data-src="${esc(sourcePath)}" style="height:34px;padding:0 16px">立即导出副本</button>
    </div>
  `;
}

export function renderSettingsModalBody(prefs: StudioPreferences, dataDir: string): string {
  return `
    <div class="field-group">
      <span class="field-label">外观主题</span>
      <select id="pref-theme" class="input-select">
        <option value="auto" ${prefs.themeOverride === 'auto' ? 'selected' : ''}>跟随反重力宿主</option>
        <option value="dark" ${prefs.themeOverride === 'dark' ? 'selected' : ''}>曜黑雕塑（深色）</option>
        <option value="light" ${prefs.themeOverride === 'light' ? 'selected' : ''}>画廊白盒（浅色）</option>
      </select>
    </div>
    <div class="field-group">
      <span class="field-label">默认 Tripo 模型引擎</span>
      <select id="pref-model" class="input-select">
        ${MODEL_VERSION_OPTIONS.map(
          (v) =>
            `<option value="${esc(v.id)}" ${prefs.defaultModelVersion === v.id ? 'selected' : ''}>${esc(v.name)} (${esc(v.id)})</option>`
        ).join('')}
      </select>
    </div>
    <div class="field-group">
      <span class="field-label">默认导出目标目录</span>
      <input id="pref-export-dir" class="input-line" type="text" value="${esc(prefs.defaultExportDir)}" />
    </div>
    <div class="field-group">
      <span class="field-label">额外本地扫描目录</span>
      <input id="pref-scan-dir" class="input-line" type="text" value="${esc(prefs.scanDir)}" />
    </div>
    <div class="toggle-row">
      <div class="toggle-copy">
        <span class="toggle-title">对话成品自动归档到本地</span>
        <span class="toggle-desc">检测到对话 Tripo 任务完成时自动下载 PBR GLB</span>
      </div>
      <button type="button" id="pref-autosync-toggle" class="switch ${prefs.autoSyncChatToLocal ? 'on' : ''}" data-val="${prefs.autoSyncChatToLocal ? '1' : '0'}"></button>
    </div>
    <div class="info-callout" style="font-family:var(--font-mono);font-size:10.5px;">
      隔离数据目录：${esc(dataDir)}
    </div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:4px;">
      <button type="button" class="ghost-xs" data-close-modal="settings-modal" style="height:34px;padding:0 14px">取消</button>
      <button type="button" id="btn-save-settings" class="lime-xs" style="height:34px;padding:0 16px">保存偏好</button>
    </div>
  `;
}
