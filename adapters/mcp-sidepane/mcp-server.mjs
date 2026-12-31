#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Official Zero-CDP Antigravity MCP App Server (`aux_pane`) for agy-ghost.
 *
 * Security & Architecture Guarantees:
 * - Zero runtime npm dependencies (pure Node >=22 JSON-RPC 2.0 over stdio).
 * - Zero Desktop ConversationService tool-injection vector (uses HeliumPredictorEngine only).
 * - Explicit per-view conversation binding (no global racy active-session.json).
 * - Serves self-contained `ui://agy-ghost/app.html` (`text/html;profile=mcp-app`) with
 *   strict default CSP (`default-src 'none'`).
 * - Exposes 1 model-visible aux_pane entrypoint (`open_ghost_pane`) and app-only tools
 *   (`ghost_list_conversations`, `ghost_predict`, `ghost_cancel`, `ghost_set_profile`).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MODEL,
  DEFAULT_STATE_DIR,
  HeliumPredictorEngine,
  SAFETY_PROFILES,
  resolveDesktopTranscriptPath,
} from '../../packages/engine/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_URI = 'ui://agy-ghost/app.html';
export const APP_MIME = 'text/html;profile=mcp-app';
const SUPPORTED_PROTOCOLS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const SAFE_CID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/;

function getDefaultAppHtmlPath() {
  const override = String(process.env.AGY_GHOST_APP_HTML || '').trim();
  if (override) return path.resolve(override);
  return path.join(__dirname, 'ui', 'app.html');
}

export function discoverDesktopConversations({
  stateDir = process.env.AGY_GHOST_STATE_DIR || process.env.AGY_GHOST_DATA_DIR || process.env.PLUGIN_DATA || DEFAULT_STATE_DIR,
  antigravityBaseDir = path.join(os.homedir(), '.gemini', 'antigravity'),
  limit = 20,
} = {}) {
  const byId = new Map();

  // 1. Read per-conversation hook metadata index (never trust arbitrary transcriptPath from disk).
  const sessionsDir = path.join(stateDir, 'sessions');
  try {
    if (fs.existsSync(sessionsDir)) {
      for (const name of fs.readdirSync(sessionsDir)) {
        if (!name.endsWith('.json')) continue;
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf8'));
          if (!rec || !SAFE_CID_RE.test(String(rec.conversationId || ''))) continue;
          const safePath = resolveDesktopTranscriptPath(rec.conversationId, antigravityBaseDir);
          byId.set(rec.conversationId, {
            conversationId: rec.conversationId,
            label: rec.conversationId.slice(0, 12),
            workspaceName: String(rec.workspaceName || ''),
            transcriptPath: safePath,
            updatedAt: Number(rec.updatedAt) || 0,
          });
        } catch {}
      }
    }
  } catch {}

  // 2. Read-only fallback discovery from Desktop brain/ transcripts.
  const brainDir = path.join(antigravityBaseDir, 'brain');
  try {
    if (fs.existsSync(brainDir)) {
      for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !SAFE_CID_RE.test(entry.name)) continue;
        const tPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const st = fs.lstatSync(tPath);
          if (!st.isFile()) continue;
          const prev = byId.get(entry.name);
          const mtime = Math.round(st.mtimeMs);
          if (!prev || mtime > prev.updatedAt) {
            byId.set(entry.name, {
              conversationId: entry.name,
              label: prev?.label || entry.name.slice(0, 12),
              workspaceName: prev?.workspaceName || '',
              transcriptPath: tPath,
              updatedAt: mtime,
            });
          }
        } catch {}
      }
    }
  } catch {}

  return Array.from(byId.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit);
}

export function createMcpServer({
  engine = null,
  stateDir = process.env.AGY_GHOST_STATE_DIR || process.env.AGY_GHOST_DATA_DIR || process.env.PLUGIN_DATA || DEFAULT_STATE_DIR,
  antigravityBaseDir = path.join(os.homedir(), '.gemini', 'antigravity'),
  appHtmlPath = getDefaultAppHtmlPath(),
  safetyProfile = SAFETY_PROFILES.CONSTRAINED_OPEN,
} = {}) {
  const predictor =
    engine ||
    new HeliumPredictorEngine({
      provider: process.env.AGY_GHOST_PROVIDER || 'agy',
      safetyProfile,
      model: process.env.AGY_GHOST_MODEL || DEFAULT_MODEL,
      stateDir,
    });

  // Per-view explicit state: viewId -> { conversationId, safetyProfile, activeController, activeConversationId }
  const viewStates = new Map();
  // In-flight JSON-RPC request cancellation map: String(rpcId) -> AbortController
  const inflightRpcControllers = new Map();

  function getViewState(viewId) {
    const key = String(viewId || 'default-view').slice(0, 128);
    let st = viewStates.get(key);
    if (!st) {
      st = { conversationId: '', safetyProfile, activeController: null, activeConversationId: '' };
      viewStates.set(key, st);
    }
    return st;
  }

  const tools = [
    {
      name: 'open_ghost_pane',
      title: 'Ghost Predictions',
      description:
        'Open the Agy Ghost Side Pane to inspect, edit, and send Gemini Helium follow-up predictions.',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string', description: 'Optional initial conversation ID' },
          safetyProfile: {
            type: 'string',
            enum: [SAFETY_PROFILES.CONSTRAINED_OPEN, SAFETY_PROFILES.STRICT_CATALOG],
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', title: 'Ghost Predictions', hideFloatingComposer: true }],
        },
      },
    },
    {
      name: 'ghost_list_conversations',
      title: 'List Desktop Conversations',
      description: 'List indexed Antigravity Desktop conversations for explicit per-view binding.',
      inputSchema: {
        type: 'object',
        properties: { viewId: { type: 'string' } },
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'ghost_predict',
      title: 'Predict Next Prompt',
      description: 'Run a read-only Gemini Helium prediction for an explicitly bound conversation.',
      inputSchema: {
        type: 'object',
        properties: {
          viewId: { type: 'string' },
          conversationId: { type: 'string' },
          safetyProfile: {
            type: 'string',
            enum: [SAFETY_PROFILES.CONSTRAINED_OPEN, SAFETY_PROFILES.STRICT_CATALOG],
          },
        },
        required: ['conversationId'],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'ghost_cancel',
      title: 'Cancel Prediction',
      description: 'Cancel an in-flight prediction for a bound conversation.',
      inputSchema: {
        type: 'object',
        properties: {
          viewId: { type: 'string' },
          conversationId: { type: 'string' },
        },
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'ghost_set_profile',
      title: 'Set Safety Profile',
      description: 'Select constrained-open or strict-catalog safety profile for this view.',
      inputSchema: {
        type: 'object',
        properties: {
          viewId: { type: 'string' },
          safetyProfile: {
            type: 'string',
            enum: [SAFETY_PROFILES.CONSTRAINED_OPEN, SAFETY_PROFILES.STRICT_CATALOG],
          },
        },
        required: ['safetyProfile'],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ['app'] } },
    },
  ];

  async function handleToolCall(name, args = {}, { signal: rpcSignal = null } = {}) {
    if (name === 'open_ghost_pane') {
      const conversations = discoverDesktopConversations({ stateDir, antigravityBaseDir });
      const initialCid =
        typeof args.conversationId === 'string' && SAFE_CID_RE.test(args.conversationId.trim())
          ? args.conversationId.trim()
          : '';
      const chosenProfile =
        args.safetyProfile === SAFETY_PROFILES.STRICT_CATALOG
          ? SAFETY_PROFILES.STRICT_CATALOG
          : safetyProfile;
      return {
        content: [
          {
            type: 'text',
            text: `Opened Agy Ghost Side Pane (${conversations.length} Desktop conversations available).`,
          },
        ],
        structuredContent: {
          conversationId: initialCid,
          safetyProfile: chosenProfile,
          conversations,
        },
      };
    }

    if (name === 'ghost_list_conversations') {
      const st = getViewState(args.viewId);
      const conversations = discoverDesktopConversations({ stateDir, antigravityBaseDir });
      return {
        content: [{ type: 'text', text: `Found ${conversations.length} conversations.` }],
        structuredContent: {
          conversationId: st.conversationId,
          safetyProfile: st.safetyProfile,
          conversations,
        },
      };
    }

    if (name === 'ghost_set_profile') {
      const st = getViewState(args.viewId);
      const next =
        args.safetyProfile === SAFETY_PROFILES.STRICT_CATALOG
          ? SAFETY_PROFILES.STRICT_CATALOG
          : SAFETY_PROFILES.CONSTRAINED_OPEN;
      st.safetyProfile = next;
      return {
        content: [{ type: 'text', text: `Safety profile set to ${next}.` }],
        structuredContent: { safetyProfile: next, conversationId: st.conversationId },
      };
    }

    if (name === 'ghost_cancel') {
      const st = getViewState(args.viewId);
      const requestedCid = String(args.conversationId || '').trim();
      const targetCid = requestedCid || st.activeConversationId || st.conversationId || '';
      let canceled = 0;
      if (
        st.activeController &&
        !st.activeController.signal.aborted &&
        (!requestedCid || !st.activeConversationId || st.activeConversationId === requestedCid)
      ) {
        const ctrl = st.activeController;
        st.activeController = null;
        st.activeConversationId = '';
        ctrl.abort(new Error('Canceled by view'));
        canceled = 1;
      }
      return {
        content: [{ type: 'text', text: `Canceled ${canceled} in-flight prediction(s).` }],
        structuredContent: { canceled, conversationId: targetCid },
      };
    }

    if (name === 'ghost_predict') {
      const st = getViewState(args.viewId);
      const cid = String(args.conversationId || '').trim();
      if (!SAFE_CID_RE.test(cid)) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Explicit valid conversationId is required.' }],
          structuredContent: { suggestion: '', reason: 'missing_conversation_id' },
        };
      }
      st.conversationId = cid;
      if (
        args.safetyProfile === SAFETY_PROFILES.CONSTRAINED_OPEN ||
        args.safetyProfile === SAFETY_PROFILES.STRICT_CATALOG
      ) {
        st.safetyProfile = args.safetyProfile;
      }
      const activeProfile = st.safetyProfile;

      // Always resolve transcript strictly inside Desktop antigravity/brain/<cid>/ (ignore metadata paths).
      let transcriptPath;
      try {
        transcriptPath = resolveDesktopTranscriptPath(cid, antigravityBaseDir);
      } catch {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Invalid conversationId.' }],
          structuredContent: { suggestion: '', reason: 'invalid_conversation_id' },
        };
      }

      if (!fs.existsSync(transcriptPath)) {
        return {
          content: [{ type: 'text', text: 'Transcript not found for bound conversation.' }],
          structuredContent: {
            conversationId: cid,
            suggestion: '',
            reason: 'transcript_not_found',
            safetyProfile: activeProfile,
            model: predictor.model,
            cached: false,
            latencyMs: 0,
          },
        };
      }

      // Abort any previous in-flight prediction owned by THIS view only.
      if (st.activeController && !st.activeController.signal.aborted) {
        st.activeController.abort(new Error('Superseded by newer view prediction'));
      }
      const viewController = new AbortController();
      st.activeController = viewController;
      st.activeConversationId = cid;
      const combinedSignal =
        rpcSignal && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([viewController.signal, rpcSignal])
          : viewController.signal;

      let result;
      try {
        result = await predictor.predict({
          conversationId: cid,
          transcriptPath,
          profile: activeProfile,
          signal: combinedSignal,
        });
      } finally {
        if (st.activeController === viewController) {
          st.activeController = null;
          st.activeConversationId = '';
        }
      }

      return {
        content: [
          {
            type: 'text',
            text: result.ok && result.suggestion ? result.suggestion : 'NONE',
          },
        ],
        structuredContent: {
          conversationId: cid,
          suggestion: result.ok && result.suggestion ? result.suggestion : '',
          status: result.status,
          reason: result.reason || '',
          safetyProfile: activeProfile,
          model: result.model || predictor.model,
          cached: Boolean(result.cached),
          latencyMs: result.latencyMs || 0,
        },
      };
    }

    throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  }

  async function handleMessage(msg) {
    if (!msg || msg.jsonrpc !== '2.0') return null;
    const { id, method, params = {} } = msg;
    const isNotification = id === undefined || id === null;

    if (method === 'notifications/initialized') {
      return null;
    }
    if (method === 'notifications/cancelled') {
      const targetId = params?.requestId;
      if (targetId !== undefined && targetId !== null) {
        const ctrl = inflightRpcControllers.get(targetId);
        if (ctrl && !ctrl.signal.aborted) {
          ctrl.abort(new Error(String(params?.reason || 'RPC request cancelled')));
        }
      }
      return null;
    }

    const hasRpcId = !isNotification;
    const rpcController = hasRpcId ? new AbortController() : null;
    if (hasRpcId && rpcController) {
      inflightRpcControllers.set(id, rpcController);
    }

    try {
      let result;
      if (method === 'initialize') {
        const requested = String(params.protocolVersion || '2025-06-18');
        const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : '2025-06-18';
        result = {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: { name: 'agy-ghost', version: '1.1.0' },
        };
      } else if (method === 'ping') {
        result = {};
      } else if (method === 'resources/list') {
        result = {
          resources: [
            {
              uri: APP_URI,
              name: 'Agy Ghost Predictions UI',
              description: 'Zero-CDP MCP App Side Pane for Gemini Helium follow-up predictions.',
              mimeType: APP_MIME,
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        };
      } else if (method === 'resources/read') {
        if (params.uri !== APP_URI) {
          throw Object.assign(new Error(`Unknown resource URI: ${params.uri}`), { code: -32602 });
        }
        const html = fs.readFileSync(appHtmlPath, 'utf8');
        result = {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME,
              text: html,
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        };
      } else if (method === 'tools/list') {
        result = { tools };
      } else if (method === 'tools/call') {
        result = await handleToolCall(params.name, params.arguments || {}, {
          signal: rpcController?.signal ?? null,
        });
      } else {
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
      }

      if (isNotification) return null;
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: Number.isInteger(err?.code) ? err.code : -32603,
          message: err?.message || 'Internal error',
        },
      };
    } finally {
      if (hasRpcId && inflightRpcControllers.get(id) === rpcController) {
        inflightRpcControllers.delete(id);
      }
    }
  }

  async function dispose() {
    for (const st of viewStates.values()) {
      if (st.activeController && !st.activeController.signal.aborted) {
        st.activeController.abort(new Error('MCP server disposed'));
      }
      st.activeController = null;
      st.activeConversationId = '';
    }
    viewStates.clear();
    for (const ctrl of inflightRpcControllers.values()) {
      if (!ctrl.signal.aborted) {
        ctrl.abort(new Error('MCP server disposed'));
      }
    }
    inflightRpcControllers.clear();
    if (!engine && typeof predictor.dispose === 'function') {
      await predictor.dispose();
    }
  }

  return { handleMessage, dispose, tools };
}

function runStdioServer() {
  const server = createMcpServer();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  const shutdown = async () => {
    try {
      await server.dispose();
    } finally {
      process.exit(0);
    }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n',
      );
      return;
    }
    const response = await server.handleMessage(parsed);
    if (response) {
      process.stdout.write(JSON.stringify(response) + '\n');
    }
  });

  rl.on('close', () => {
    shutdown();
  });
}

function isDirectEntry(argv1, modulePath) {
  if (!argv1) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(argv1) === modulePath;
  }
}

const isMain = isDirectEntry(process.argv[1], __filename);
if (isMain) {
  runStdioServer();
}
