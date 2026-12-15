import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import type { GenMode, JobStatus } from './types.js';
import { normalizeTripoStatus } from './upstream.js';

export interface DiscoveredChatTask {
  taskId: string;
  mode: GenMode;
  prompt?: string;
  title?: string;
  displayUrl?: string;
  status?: JobStatus;
  conversationId: string;
  createdAt: string;
}

export interface DiscoveredChatLocalFile {
  path: string;
  name: string;
  format: string;
  sizeBytes: number;
  mtimeMs: number;
  conversationId: string;
}

export interface ChatScanResult {
  tasks: DiscoveredChatTask[];
  localFiles: DiscoveredChatLocalFile[];
  workspaces: string[];
  conversationsScanned: number;
}

const MODEL_EXTS = new Set(['.glb', '.gltf', '.obj', '.stl', '.fbx']);
const PATH_MODEL_RE = /(?:file:\/\/)?(\/[A-Za-z0-9_.\-/~\u4e00-\u9fa5 ()\[\]]+\.(?:glb|gltf|obj|stl|fbx))\b/gi;
const WORKSPACE_RE = /Workspace:\s*(\/[^\r\n]+)/g;
const SPILL_PATH_RE = /saved to:\s*file:\/\/([^\s\r\n]+output\.txt)/i;

interface CachedTranscriptScan {
  stamp: string;
  tasks: DiscoveredChatTask[];
  localFiles: DiscoveredChatLocalFile[];
  workspaces: string[];
}

function unquoteJsonString(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // fall through
    }
  }
  return trimmed;
}

function parseMaybeJson(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;

  try {
    const parsed = JSON.parse(text.slice(firstBrace, lastBrace + 1));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return null;
}

function resolveTripoToolInfo(tc: { name?: string; args?: Record<string, unknown> }): {
  toolName: string;
  toolArgs: Record<string, unknown>;
} | null {
  const name = String(tc?.name ?? '');
  const args = (tc?.args ?? {}) as Record<string, unknown>;

  if (name === 'call_mcp_tool') {
    const serverName = unquoteJsonString(args.ServerName).toLowerCase();
    const toolName = unquoteJsonString(args.ToolName);
    if (!serverName.includes('tripo') && !toolName.toLowerCase().startsWith('tripo_')) {
      return null;
    }
    const parsedArgs = parseMaybeJson(unquoteJsonString(args.Arguments)) ?? {};
    return { toolName, toolArgs: parsedArgs };
  }

  if (name.toLowerCase().includes('tripo_')) {
    const normalized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      const unq = unquoteJsonString(v);
      normalized[k] = parseMaybeJson(unq) ?? unq;
    }
    return { toolName: name, toolArgs: normalized };
  }

  return null;
}

function inferModeFromTool(toolName: string, args: Record<string, unknown>): GenMode {
  const modeArg = typeof args.mode === 'string' ? args.mode.toLowerCase() : '';
  if (modeArg === 'image' || modeArg === 'multiview' || modeArg === 'text') {
    return modeArg;
  }
  const low = toolName.toLowerCase();
  if (low.includes('multiview') || low.includes('multi_view')) return 'multiview';
  if (low.includes('image')) return 'image';
  return 'text';
}

function isIgnoredTempModelPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.includes('/tmp/') ||
    lower.includes('/var/folders/') ||
    lower.includes('/node_modules/') ||
    lower.includes('tripo-studio-test-') ||
    lower.includes('hyper3d-studio-test-') ||
    lower.includes('/.git/')
  );
}

export class AntigravityChatSync {
  private readonly brainDir: string;
  private readonly cache = new Map<string, CachedTranscriptScan>();

  constructor(brainDir?: string) {
    this.brainDir = resolve(
      brainDir || process.env.ANTIGRAVITY_BRAIN_DIR || join(homedir(), '.gemini', 'antigravity', 'brain')
    );
  }

  scan(maxConversations = 45): ChatScanResult {
    if (!existsSync(this.brainDir)) {
      return { tasks: [], localFiles: [], workspaces: [], conversationsScanned: 0 };
    }

    const candidates: Array<{ convId: string; transcriptPath: string; mtimeMs: number; size: number }> = [];
    try {
      for (const entry of readdirSync(this.brainDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const transcriptPath = join(this.brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (!existsSync(transcriptPath)) continue;
        try {
          const st = statSync(transcriptPath);
          if (st.size > 0 && st.size <= 30 * 1024 * 1024) {
            candidates.push({
              convId: entry.name,
              transcriptPath,
              mtimeMs: st.mtimeMs,
              size: st.size,
            });
          }
        } catch {
          // ignore
        }
      }
    } catch {
      return { tasks: [], localFiles: [], workspaces: [], conversationsScanned: 0 };
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const recent = candidates.slice(0, maxConversations);

    const taskById = new Map<string, DiscoveredChatTask>();
    const localByPath = new Map<string, DiscoveredChatLocalFile>();
    const workspaceSet = new Set<string>();

    for (const item of recent) {
      const stamp = `${item.mtimeMs}:${item.size}`;
      let parsed = this.cache.get(item.transcriptPath);
      if (!parsed || parsed.stamp !== stamp) {
        parsed = this.parseTranscript(item.convId, item.transcriptPath, stamp);
        this.cache.set(item.transcriptPath, parsed);
      }

      for (const ws of parsed.workspaces) {
        if (existsSync(ws)) workspaceSet.add(ws);
      }

      for (const t of parsed.tasks) {
        const existing = taskById.get(t.taskId);
        if (!existing) {
          taskById.set(t.taskId, { ...t });
        } else {
          taskById.set(t.taskId, {
            ...existing,
            mode: existing.mode !== 'text' ? existing.mode : t.mode,
            prompt: existing.prompt || t.prompt,
            title: existing.title || t.title,
            displayUrl: t.displayUrl || existing.displayUrl,
            status: t.status === 'completed' ? 'completed' : t.status || existing.status,
          });
        }
      }

      for (const f of parsed.localFiles) {
        if (!localByPath.has(f.path) && existsSync(f.path)) {
          try {
            const st = statSync(f.path);
            if (st.isFile() && st.size > 0) {
              localByPath.set(f.path, {
                ...f,
                sizeBytes: st.size,
                mtimeMs: st.mtimeMs,
              });
            }
          } catch {
            // ignore
          }
        }
      }
    }

    const tasks = Array.from(taskById.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const localFiles = Array.from(localByPath.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);

    return {
      tasks,
      localFiles,
      workspaces: Array.from(workspaceSet),
      conversationsScanned: recent.length,
    };
  }

  private parseTranscript(convId: string, transcriptPath: string, stamp: string): CachedTranscriptScan {
    const taskMap = new Map<string, DiscoveredChatTask>();
    const localPathSet = new Set<string>();
    const workspaceSet = new Set<string>();

    let raw = '';
    try {
      raw = readFileSync(transcriptPath, 'utf8');
    } catch {
      return { stamp, tasks: [], localFiles: [], workspaces: [] };
    }

    const rows: Array<Record<string, unknown>> = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        rows.push(JSON.parse(trimmed) as Record<string, unknown>);
      } catch {
        // skip malformed line
      }
    }

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowType = String(row.type ?? '');
      const createdAt = typeof row.created_at === 'string' ? row.created_at : new Date().toISOString();

      if (rowType === 'SYSTEM_MESSAGE' && typeof row.content === 'string') {
        WORKSPACE_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = WORKSPACE_RE.exec(row.content)) !== null) {
          const ws = m[1].trim();
          if (ws && !ws.includes('<')) workspaceSet.add(ws);
        }
      }

      const textBlob = typeof row.content === 'string' ? row.content : '';
      if (textBlob && /\.(?:glb|gltf|obj|stl|fbx)\b/i.test(textBlob)) {
        PATH_MODEL_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = PATH_MODEL_RE.exec(textBlob)) !== null) {
          const candidate = match[1].trim();
          if (candidate && !isIgnoredTempModelPath(candidate)) {
            const ext = extname(candidate).toLowerCase();
            if (MODEL_EXTS.has(ext)) {
              localPathSet.add(candidate);
            }
          }
        }
      }

      if (rowType === 'PLANNER_RESPONSE' && Array.isArray(row.tool_calls)) {
        const calls = row.tool_calls as Array<{ name?: string; args?: Record<string, unknown> }>;
        for (let cIdx = 0; cIdx < calls.length; cIdx++) {
          const info = resolveTripoToolInfo(calls[cIdx]);
          if (!info) continue;

          let resultRow: Record<string, unknown> | undefined;
          let seenResults = 0;
          for (let j = i + 1; j < rows.length; j++) {
            const nxt = rows[j];
            const nxtType = String(nxt.type ?? '');
            if (nxtType === 'PLANNER_RESPONSE' || nxtType === 'USER_INPUT') break;
            if (nxtType === 'SYSTEM_MESSAGE') continue;
            if (seenResults === cIdx) {
              resultRow = nxt;
              break;
            }
            seenResults++;
          }

          let resultText = typeof resultRow?.content === 'string' ? resultRow.content : '';
          if (resultText) {
            const spillMatch = SPILL_PATH_RE.exec(resultText);
            if (spillMatch) {
              const spillPath = spillMatch[1];
              try {
                if (existsSync(spillPath) && statSync(spillPath).size <= 512 * 1024) {
                  resultText = readFileSync(spillPath, 'utf8');
                }
              } catch {
                // ignore
              }
            }
          }

          const resultJson = parseMaybeJson(resultText);
          const dataObj = (
            resultJson?.data && typeof resultJson.data === 'object' ? resultJson.data : resultJson
          ) as Record<string, unknown> | null;

          const argTaskId =
            typeof info.toolArgs.taskId === 'string'
              ? info.toolArgs.taskId
              : typeof info.toolArgs.task_id === 'string'
                ? info.toolArgs.task_id
                : '';
          const resTaskId =
            typeof dataObj?.taskId === 'string'
              ? dataObj.taskId
              : typeof dataObj?.task_id === 'string'
                ? dataObj.task_id
                : '';

          const taskId = (resTaskId || argTaskId).trim();
          if (!taskId || taskId.length < 6) continue;

          const mode = inferModeFromTool(info.toolName, info.toolArgs);
          const prompt = typeof info.toolArgs.prompt === 'string' ? info.toolArgs.prompt.trim() : undefined;
          const titleArg = typeof info.toolArgs.title === 'string' ? info.toolArgs.title.trim() : undefined;
          const resStatus = normalizeTripoStatus(dataObj?.status ?? resultJson?.status);
          const displayUrl =
            typeof dataObj?.displayUrl === 'string'
              ? dataObj.displayUrl
              : typeof dataObj?.display_url === 'string'
                ? dataObj.display_url
                : undefined;

          const prev = taskMap.get(taskId);
          taskMap.set(taskId, {
            taskId,
            mode: prev?.mode && prev.mode !== 'text' ? prev.mode : mode,
            prompt: prompt || prev?.prompt,
            title: titleArg || (prompt ? prompt.slice(0, 64) : prev?.title),
            displayUrl: displayUrl || prev?.displayUrl,
            status: resStatus === 'completed' ? 'completed' : resStatus !== 'unknown' ? resStatus : prev?.status || 'running',
            conversationId: convId,
            createdAt: prev?.createdAt || createdAt,
          });
        }
      }
    }

    const localFiles: DiscoveredChatLocalFile[] = [];
    for (const p of localPathSet) {
      if (!existsSync(p)) continue;
      try {
        const st = statSync(p);
        if (st.isFile() && st.size > 0 && st.size <= 150 * 1024 * 1024) {
          localFiles.push({
            path: p,
            name: basename(p),
            format: extname(p).slice(1).toLowerCase(),
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
            conversationId: convId,
          });
        }
      } catch {
        // ignore
      }
    }

    return {
      stamp,
      tasks: Array.from(taskMap.values()),
      localFiles,
      workspaces: Array.from(workspaceSet),
    };
  }
}
