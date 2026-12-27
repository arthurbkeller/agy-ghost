#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Antigravity Desktop PreInvocation / Stop hook notifier for agy-ghost.
 *
 * Security & Latency Invariants:
 * - Strictly guarded to Desktop `antigravity/` transcript paths so headless `agy` CLI
 *   workers (`antigravity-cli/`) and IDE sessions (`antigravity-ide/`) NEVER recursively
 *   fire hooks.
 * - Fire-and-forget loopback notification with <15ms hard budget.
 * - Writes per-conversation index entries (never a racy global `active-session.json`).
 * - Always fails open with exit code 0 and strict protojson stdout.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP_PRODUCT_RE = /(?:^|\/)antigravity\//;
const EXCLUDED_PRODUCT_RE = /(?:^|\/)antigravity-(?:cli|ide)\//;
const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{6,128}$/;

export function getStateDir(env = process.env) {
  const override = String(env.AGY_GHOST_STATE_DIR || env.PLUGIN_DATA || '').trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.gemini', 'antigravity', 'agy-ghost');
}

export function isDesktopTranscriptPath(transcriptPath, artifactDirectoryPath = '') {
  const tp = String(transcriptPath || '').replace(/\\/g, '/').trim();
  const ap = String(artifactDirectoryPath || '').replace(/\\/g, '/').trim();
  if (!tp && !ap) return false;
  if (tp && EXCLUDED_PRODUCT_RE.test(tp)) return false;
  if (ap && EXCLUDED_PRODUCT_RE.test(ap)) return false;
  // When transcriptPath is supplied, transcriptPath ITSELF must belong to Desktop antigravity/.
  if (tp) return DESKTOP_PRODUCT_RE.test(tp);
  return DESKTOP_PRODUCT_RE.test(ap);
}

export function shouldNotifyHook(payload, env = process.env) {
  if (!payload || typeof payload !== 'object') return false;
  if (String(env.AGY_GHOST_WORKER || '') === '1') return false;
  if (!isDesktopTranscriptPath(payload.transcriptPath, payload.artifactDirectoryPath)) {
    return false;
  }
  const event = String(payload.hookEventName || '');
  if (event === 'PreInvocation') {
    return Number(payload.invocationNum) === 0;
  }
  if (event === 'Stop') {
    if (payload.continuationActive === true) return false;
    if (payload.fullyIdle === false) return false;
    const reason = String(payload.terminationReason || 'NO_TOOL_CALL');
    return reason === 'NO_TOOL_CALL' || reason === '';
  }
  return false;
}

export function buildHookResponse(payload) {
  const event = String(payload?.hookEventName || '');
  if (event === 'Stop') {
    return { decision: 'allow' };
  }
  return {};
}

export function recordSessionMetadata(payload, stateDir = getStateDir()) {
  const conversationId = String(payload?.conversationId || '').trim();
  if (!SAFE_CONV_ID_RE.test(conversationId)) return false;
  try {
    const sessionsDir = path.join(stateDir, 'sessions');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(stateDir, 0o700);
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(sessionsDir, 0o700);
    const metaPath = path.join(sessionsDir, `${conversationId}.json`);
    const workspaces = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
    const workspacePath = typeof workspaces[0] === 'string' ? workspaces[0] : String(payload.cwd || '');
    const record = {
      conversationId,
      transcriptPath: String(payload.transcriptPath || ''),
      workspacePath,
      workspaceName: workspacePath ? path.basename(workspacePath) : '',
      lastEvent: String(payload.hookEventName || ''),
      updatedAt: Date.now(),
    };
    const tmpPath = `${metaPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(record) + '\n', { mode: 0o600 });
    fs.renameSync(tmpPath, metaPath);
    return true;
  } catch {
    return false;
  }
}

export function readDaemonConnection(stateDir = getStateDir()) {
  try {
    const infoPath = path.join(stateDir, 'daemon.json');
    const tokenPath = path.join(stateDir, 'hook-token');
    const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    const port = Number(info?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) return null;
    return { port, token };
  } catch {
    return null;
  }
}

export function sendHookNotification(payload, { stateDir = getStateDir(), timeoutMs = 12 } = {}) {
  const conn = readDaemonConnection(stateDir);
  if (!conn) return Promise.resolve(false);

  const body = JSON.stringify({
    event: String(payload.hookEventName || ''),
    conversationId: String(payload.conversationId || ''),
    transcriptPath: String(payload.transcriptPath || ''),
    terminationReason: String(payload.terminationReason || ''),
    fullyIdle: payload.fullyIdle !== false,
    invocationNum: Number.isFinite(payload.invocationNum) ? payload.invocationNum : 0,
  });

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(ok);
    };

    const req = http.request(
      {
        host: '127.0.0.1',
        port: conn.port,
        path: '/hook',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body, 'utf8'),
          'X-Agy-Ghost-Token': conn.token,
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        finish(res.statusCode >= 200 && res.statusCode < 300);
      },
    );

    const hardTimer = setTimeout(() => {
      try {
        req.destroy();
      } catch {}
      finish(false);
    }, timeoutMs);
    if (typeof hardTimer.unref === 'function') hardTimer.unref();

    req.on('error', () => finish(false));
    req.on('timeout', () => {
      try {
        req.destroy();
      } catch {}
      finish(false);
    });
    req.end(body);
  });
}

async function runCli() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }

  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }

  const response = buildHookResponse(payload);
  try {
    if (shouldNotifyHook(payload, process.env)) {
      const stateDir = getStateDir(process.env);
      recordSessionMetadata(payload, stateDir);
      await sendHookNotification(payload, { stateDir, timeoutMs: 12 });
    }
  } catch {
    // Always fail open so hooks never block Antigravity's agent loop.
  }

  process.stdout.write(JSON.stringify(response) + '\n');
}

function isDirectEntry(argv1, moduleUrl) {
  if (!argv1) return false;
  const modulePath = fileURLToPath(moduleUrl);
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(argv1) === modulePath;
  }
}

const isMain = isDirectEntry(process.argv[1], import.meta.url);
if (isMain) {
  runCli().catch(() => {
    process.stdout.write('{}\n');
    process.exit(0);
  });
}
