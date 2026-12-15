import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const SERVER_ENTRY = join(ROOT, 'dist', 'server.mjs');

async function withServer(fn, extraEnv = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tripo-studio-test-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY, `--data-dir=${dataDir}`],
    env: { ...process.env, ...extraEnv },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'tripo-test-harness', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    await fn(client, dataDir);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('exposes Sculptural Atelier MCP App entrypoints, single-file UI, and multi-account secret isolation', async () => {
  await withServer(async (client, dataDir) => {
    const toolsRes = await client.listTools();
    const openTool = toolsRes.tools.find((t) => t.name === 'open_tripo_studio');
    assert.ok(openTool, 'open_tripo_studio must be registered');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://tripo-studio/app.html');

    for (const expectedTool of [
      'tripo_generate',
      'tripo_get_status',
      'tripo_download_result',
      'tripo_list_cloud_assets',
      'tripo_get_active_account',
      'register_tripo_asset',
    ]) {
      assert.ok(
        toolsRes.tools.some((t) => t.name === expectedTool),
        `Model-facing tool ${expectedTool} must be exposed`
      );
    }

    const entrypoints = openTool._meta?.['com.google.antigravity/ui']?.entrypoints ?? [];
    assert.ok(entrypoints.some((e) => e.type === 'global' && e.title === 'Tripo Studio'));
    assert.ok(
      entrypoints.some(
        (e) => e.type === 'aux_pane' && e.title === 'Tripo Studio' && e.hideFloatingComposer === true
      )
    );

    const readRes = await client.readResource({ uri: 'ui://tripo-studio/app.html' });
    const html = readRes.contents?.[0]?.text ?? '';
    assert.ok(html.length > 50_000, 'Single-file Three.js app.html should be bundled');
    assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024, 'Must stay well under 10 MiB limit');
    assert.ok(html.includes('TRIPO STUDIO'));
    assert.ok(html.includes('SCULPTURAL ATELIER'));
    assert.ok(!html.includes('<!--__INLINE_JS__-->'));
    assert.ok(!html.includes('<!--__INLINE_CSS__-->'));

    // Add Platform API key account -> verify 0600 secret storage & zero leakage
    const fakeSecret = 'tsk_live_super_secret_tripo_token_4291';
    const addApiRes = await client.callTool({
      name: 'app_add_account',
      arguments: {
        label: '测试开发者 API 账号',
        authMethod: 'apikey',
        apiKey: fakeSecret,
        connectNow: false,
      },
    });
    assert.ok(!addApiRes.isError);
    assert.ok(!JSON.stringify(addApiRes).includes(fakeSecret), 'Secret must never echo in tool result');
    const apiAcc = addApiRes.structuredContent?.account;
    assert.equal(apiAcc?.keyHint, '••••4291');

    const stateJson = readFileSync(join(dataDir, 'studio-state.json'), 'utf8');
    assert.ok(!stateJson.includes(fakeSecret), 'Secret must never be stored in studio-state.json');

    const keyFile = join(dataDir, 'secrets', `key-${apiAcc.id}.txt`);
    assert.ok(existsSync(keyFile), 'Secret key file must exist in isolated secrets/');
    const mode = statSync(keyFile).mode & 0o777;
    assert.equal(mode, 0o600, 'Secret key file must be chmod 0600');

    // Add isolated second Studio OAuth account -> verify isolated profile directory
    const addOAuthRes = await client.callTool({
      name: 'app_add_account',
      arguments: {
        label: '第二个 Studio 账号',
        authMethod: 'oauth',
        connectNow: false,
      },
    });
    assert.ok(!addOAuthRes.isError);
    const oauthAcc = addOAuthRes.structuredContent?.account;
    assert.ok(existsSync(join(dataDir, 'auth-profiles', oauthAcc.id)));

    // Switch back to default & purge test accounts
    await client.callTool({
      name: 'app_switch_account',
      arguments: { accountId: 'default-studio', connectNow: false },
    });
    const delApi = await client.callTool({ name: 'app_delete_account', arguments: { accountId: apiAcc.id } });
    assert.equal(delApi.structuredContent?.deleted, true);
    assert.ok(!existsSync(keyFile), 'Deleting account must remove secret file');

    const delOAuth = await client.callTool({ name: 'app_delete_account', arguments: { accountId: oauthAcc.id } });
    assert.equal(delOAuth.structuredContent?.deleted, true);
    assert.ok(!existsSync(join(dataDir, 'auth-profiles', oauthAcc.id)));
  });
});

test('executes end-to-end Tripo Platform API v3 chat generation, polling, archival, chunked read, and non-overwrite export', async () => {
  const fakeGlbBytes = Buffer.from('glTF\x02\x00\x00\x00tripo_mock_pbr_model_payload_v3');
  const expectedKey = 'tsk_mock_api_v3_9999';
  let pollCount = 0;

  // Spin up local mock Tripo OpenAPI v3 server
  const mockSrv = createServer((req, res) => {
    const url = req.url || '/';
    if (url === '/cdn/model_pbr.glb') {
      res.writeHead(200, { 'Content-Type': 'model/gltf-binary' });
      res.end(fakeGlbBytes);
      return;
    }
    if (req.headers.authorization !== `Bearer ${expectedKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 2, status: 'error', message: 'Authentication required' }));
      return;
    }

    if (req.method === 'GET' && url === '/v3/account/balance') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 0,
          data: { balance: 1500, frozen: 0, currency: 'USD', balance_amount: '15.00', frozen_amount: '0.00' },
        })
      );
      return;
    }

    if (req.method === 'POST' && url === '/v3/generation/text-to-model') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { task_id: 'tripo-mock-task-8801' } }));
      return;
    }

    if (req.method === 'GET' && url === '/v3/tasks/tripo-mock-task-8801') {
      pollCount += 1;
      const addr = mockSrv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            task_id: 'tripo-mock-task-8801',
            status: 'success',
            progress: 100,
            output: {
              model_url: `http://127.0.0.1:${port}/cdn/model_pbr.glb`,
              rendered_image_url: `http://127.0.0.1:${port}/cdn/preview.png`,
            },
          },
        })
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 404, message: `Not found: ${url}` }));
  });

  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  const addr = mockSrv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v3`;
  const exportDir = mkdtempSync(join(tmpdir(), 'tripo-export-test-'));

  try {
    await withServer(async (client) => {
      // 1. Add mock v3 API key account and verify live balance
      const addRes = await client.callTool({
        name: 'app_add_account',
        arguments: {
          label: '本地 Mock v3 账号',
          authMethod: 'apikey',
          endpoint: baseUrl,
          apiKey: expectedKey,
          connectNow: true,
        },
      });
      assert.ok(!addRes.isError);
      assert.equal(addRes.structuredContent?.health?.connected, true);
      assert.ok(addRes.structuredContent?.health?.balance?.displayText?.includes('1,500'));

      // 2. Chat triggers tripo_generate directly through the active account
      const genRes = await client.callTool({
        name: 'tripo_generate',
        arguments: {
          mode: 'text',
          prompt: '宋代青瓷雕塑茶壶',
          title: '青瓷茶壶',
          modelVersion: 'v3.5-20261108',
          waitForCompletion: true,
          autoDownload: true,
          exportDir,
        },
      });
      assert.ok(!genRes.isError, `tripo_generate failed: ${JSON.stringify(genRes)}`);
      assert.equal(genRes.structuredContent?.taskId, 'tripo-mock-task-8801');
      assert.equal(genRes.structuredContent?.status, 'completed');
      const localPath = genRes.structuredContent?.localPath;
      const firstExport = genRes.structuredContent?.exportedPath;
      assert.ok(localPath && existsSync(localPath), 'Downloaded GLB must exist in archive');
      assert.ok(firstExport && existsSync(firstExport), 'Exported GLB must exist in exportDir');
      assert.ok(pollCount >= 1);

      // 3. Export a second time to verify non-overwriting suffix (-2)
      const exp2 = await client.callTool({
        name: 'app_export_model',
        arguments: {
          sourcePath: localPath,
          targetDir: exportDir,
          preferredName: '青瓷茶壶',
        },
      });
      assert.ok(!exp2.isError);
      assert.equal(exp2.structuredContent?.renamed, true);
      assert.notEqual(exp2.structuredContent?.exportedPath, firstExport);
      assert.ok(existsSync(exp2.structuredContent?.exportedPath));

      // 4. Stream binary back via 512KB chunk reader (CSP-safe Three.js loader contract)
      const chunkRes = await client.callTool({
        name: 'app_read_model_chunk',
        arguments: { filePath: localPath, offset: 0 },
      });
      assert.ok(!chunkRes.isError);
      assert.equal(chunkRes.structuredContent?.done, true);
      assert.deepEqual(
        Buffer.from(chunkRes.structuredContent?.chunkBase64, 'base64'),
        fakeGlbBytes
      );

      // 5. Opening Tripo Studio with taskId focuses viewport & resolves local PBR path
      const openRes = await client.callTool({
        name: 'open_tripo_studio',
        arguments: { taskId: 'tripo-mock-task-8801' },
      });
      assert.equal(openRes.structuredContent?.focusViewport, true);
      assert.equal(openRes.structuredContent?.initialModelPath, localPath);
    });
  } finally {
    await new Promise((r) => mockSrv.close(r));
    rmSync(exportDir, { recursive: true, force: true });
  }
});

test('synchronizes chat models via passive transcript scan and active register_tripo_asset', async () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'tripo-chat-sync-fixture-'));
  const brainDir = join(fixtureRoot, 'brain');
  const convId = 'conv-tripo-001';
  const logsDir = join(brainDir, convId, '.system_generated', 'logs');
  const meshDir = join(fixtureRoot, 'models');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(meshDir, { recursive: true });

  const localMeshPath = join(meshDir, 'sculpted_lion.glb');
  writeFileSync(localMeshPath, Buffer.from('glTF_dummy_bytes_for_tripo_sync'));

  const transcriptLines = [
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T02:00:00Z',
      tool_calls: [
        {
          name: 'call_mcp_tool',
          args: {
            ServerName: '"tripo-studio_studio"',
            ToolName: '"tripo_generate"',
            Arguments: JSON.stringify({ prompt: '赛博朋克玄武石狮雕像', mode: 'text' }),
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-15T02:00:05Z',
      content: JSON.stringify({
        taskId: 'tripo-chat-scan-7712',
        status: 'completed',
        displayUrl: 'https://studio.tripo3d.ai',
      }),
    }),
  ];
  writeFileSync(join(logsDir, 'transcript.jsonl'), transcriptLines.join('\n') + '\n', 'utf8');

  try {
    await withServer(
      async (client) => {
        const syncRes = await client.callTool({
          name: 'app_sync_chat_models',
          arguments: { pollActive: false, downloadCompleted: false },
        });
        assert.ok(!syncRes.isError);
        const synced = (syncRes.structuredContent?.jobs ?? []).find((j) => j.taskId === 'tripo-chat-scan-7712');
        assert.ok(synced, 'Transcript Tripo task must be discovered');
        assert.equal(synced.source, 'chat');
        assert.equal(synced.title, '赛博朋克玄武石狮雕像');

        const regRes = await client.callTool({
          name: 'register_tripo_asset',
          arguments: {
            taskId: 'tripo-active-reg-9901',
            title: '玄武石狮成品',
            localPath: localMeshPath,
            status: 'completed',
            autoDownload: false,
          },
        });
        assert.ok(!regRes.isError);
        assert.equal(regRes.structuredContent?.synced, true);

        const bootRes = await client.callTool({ name: 'open_tripo_studio', arguments: {} });
        assert.equal(bootRes.structuredContent?.focusViewport, false);
        assert.ok((bootRes.structuredContent?.jobs ?? []).some((j) => j.taskId === 'tripo-chat-scan-7712'));
        assert.ok((bootRes.structuredContent?.jobs ?? []).some((j) => j.taskId === 'tripo-active-reg-9901'));
        assert.ok(
          (bootRes.structuredContent?.localModels ?? []).some((m) => m.path === localMeshPath && m.source === 'chat')
        );
      },
      { ANTIGRAVITY_BRAIN_DIR: brainDir }
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
