// SPDX-License-Identifier: Apache-2.0
/**
 * Minimal zero-dependency Chrome DevTools Protocol (CDP) client for agy-ghost.
 *
 * Security invariants:
 * - Reads DevToolsActivePort via O_NOFOLLOW + fstat owner/mode validation.
 * - Connects strictly to 127.0.0.1 loopback endpoints only.
 * - Executes UI runtime inside Page.createIsolatedWorld (never page main world).
 * - Registers ONLY ONE narrow Runtime.addBinding: `__agyGhostRequest`.
 * - Zero auto-updater, zero relaunch relay, zero SSH/theme/settings/fs bindings.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ISOLATED_WORLD_NAME = 'agy-ghost-isolated';
export const ALLOWED_CDP_BINDINGS = Object.freeze(['__agyGhostRequest']);
export const ALLOWED_ACTIONS = Object.freeze(['predict', 'prewarm', 'cancel']);
export const MAX_BINDING_PAYLOAD_BYTES = 24 * 1024;
export const MAX_TURNS = 8;
export const MAX_TURN_TEXT_CHARS = 6500;

const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const PORT_LINE_RE = /^\d{1,5}$/;
const WS_PATH_RE = /^\/devtools\/[A-Za-z0-9/._-]{1,256}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const ALLOWED_PAYLOAD_KEYS = new Set([
  'requestId',
  'conversationId',
  'paneKey',
  'action',
  'turns',
  'openingGoal',
  'projectName',
]);
const ALLOWED_TURN_KEYS = new Set(['role', 'text']);

export function getDefaultDevToolsPortFile() {
  if (process.platform === 'darwin') {
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'Antigravity',
      'DevToolsActivePort',
    );
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  return path.join(os.homedir(), '.config', 'Antigravity', 'DevToolsActivePort');
}

export function validateBindingName(name) {
  if (typeof name !== 'string' || !ALLOWED_CDP_BINDINGS.includes(name)) {
    throw new Error(
      `Disallowed CDP binding "${String(name)}". Only ${ALLOWED_CDP_BINDINGS.join(', ')} is permitted.`,
    );
  }
  return name;
}

export function validateLoopbackWsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw new Error('Invalid CDP WebSocket URL');
  }
  if (parsed.protocol !== 'ws:') {
    throw new Error(`CDP WebSocket must use ws: protocol, got ${parsed.protocol}`);
  }
  if (parsed.hostname !== '127.0.0.1') {
    throw new Error(`CDP WebSocket must bind strictly to 127.0.0.1, got ${parsed.hostname}`);
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid CDP WebSocket port: ${parsed.port}`);
  }
  if (!WS_PATH_RE.test(parsed.pathname)) {
    throw new Error(`Invalid CDP WebSocket path: ${parsed.pathname}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('CDP WebSocket URL must not contain credentials, query, or fragment');
  }
  return parsed.toString();
}

export function parseDevToolsActivePort(rawText) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    throw new Error('DevToolsActivePort must contain a port and WebSocket path');
  }
  const [portStr, wsPath] = lines;
  if (!PORT_LINE_RE.test(portStr)) {
    throw new Error(`Invalid port in DevToolsActivePort: ${portStr}`);
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Port out of range in DevToolsActivePort: ${port}`);
  }
  if (!WS_PATH_RE.test(wsPath)) {
    throw new Error(`Invalid WebSocket path in DevToolsActivePort: ${wsPath}`);
  }
  const wsUrl = validateLoopbackWsUrl(`ws://127.0.0.1:${port}${wsPath}`);
  return {
    port,
    wsPath,
    httpBase: `http://127.0.0.1:${port}`,
    wsUrl,
  };
}

export function validateDevToolsPortFile(
  filePath = getDefaultDevToolsPortFile(),
  {
    requireMode0600 = false,
    expectedUid = typeof process.getuid === 'function' ? process.getuid() : null,
  } = {},
) {
  const resolved = path.resolve(String(filePath));
  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error('DevToolsActivePort must be a regular non-symlink file');
  }

  const parentDir = path.dirname(resolved);
  const parentStat = fs.lstatSync(parentDir);
  if (expectedUid !== null && parentStat.uid !== expectedUid) {
    throw new Error('DevToolsActivePort parent directory owner mismatch');
  }
  if ((parentStat.mode & 0o022) !== 0) {
    throw new Error('DevToolsActivePort parent directory must not be group/world writable');
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(resolved, openFlags);
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new Error('DevToolsActivePort handle is not a regular file');
    }
    if (expectedUid !== null && fstat.uid !== expectedUid) {
      throw new Error(`DevToolsActivePort owner UID ${fstat.uid} does not match ${expectedUid}`);
    }
    if ((fstat.mode & 0o022) !== 0) {
      throw new Error(
        `DevToolsActivePort mode 0${(fstat.mode & 0o777).toString(8)} must not be group/world writable`,
      );
    }
    if (requireMode0600 && (fstat.mode & 0o077) !== 0) {
      throw new Error(
        `DevToolsActivePort mode 0${(fstat.mode & 0o777).toString(8)} violates strict 0600 policy`,
      );
    }
    if (fstat.size <= 0 || fstat.size > 1024) {
      throw new Error(`Unexpected DevToolsActivePort size: ${fstat.size} bytes`);
    }
    const buf = Buffer.alloc(fstat.size);
    const bytesRead = fs.readSync(fd, buf, 0, fstat.size, 0);
    const parsed = parseDevToolsActivePort(buf.subarray(0, bytesRead).toString('utf8'));
    return {
      ...parsed,
      filePath: resolved,
      uid: fstat.uid,
      mode: fstat.mode & 0o777,
      strictMode0600: (fstat.mode & 0o077) === 0,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function validateBindingPayload(rawPayload) {
  if (typeof rawPayload !== 'string') {
    throw new Error('Binding payload must be a JSON string');
  }
  if (Buffer.byteLength(rawPayload, 'utf8') > MAX_BINDING_PAYLOAD_BYTES) {
    throw new Error('Binding payload exceeds maximum allowed size');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    throw new Error('Binding payload is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Binding payload must be a JSON object');
  }

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_PAYLOAD_KEYS.has(key)) {
      throw new Error(`Disallowed binding payload field: ${key}`);
    }
  }

  const { requestId, conversationId = '', paneKey, action, turns = [], openingGoal = '', projectName = '' } = parsed;
  if (typeof openingGoal !== 'string' || openingGoal.length > 800) {
    throw new Error('Invalid binding openingGoal');
  }
  if (typeof projectName !== 'string' || projectName.length > 120 || CONTROL_CHAR_RE.test(projectName)) {
    throw new Error('Invalid binding projectName');
  }
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    throw new Error('Invalid binding requestId');
  }
  if (typeof action !== 'string' || !ALLOWED_ACTIONS.includes(action)) {
    throw new Error(`Invalid binding action: ${String(action)}`);
  }
  if (
    typeof paneKey !== 'string' ||
    paneKey.length === 0 ||
    paneKey.length > 160 ||
    CONTROL_CHAR_RE.test(paneKey)
  ) {
    throw new Error('Invalid binding paneKey');
  }
  if (
    typeof conversationId !== 'string' ||
    conversationId.length > 128 ||
    CONTROL_CHAR_RE.test(conversationId)
  ) {
    throw new Error('Invalid binding conversationId');
  }
  if (!Array.isArray(turns) || turns.length > MAX_TURNS) {
    throw new Error('Invalid binding turns array');
  }

  const normalizedTurns = turns.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Turn entry must be an object');
    }
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_TURN_KEYS.has(key)) {
        throw new Error(`Disallowed turn field: ${key}`);
      }
    }
    if (entry.role !== 'user' && entry.role !== 'assistant') {
      throw new Error(`Invalid turn role: ${String(entry.role)}`);
    }
    if (typeof entry.text !== 'string') {
      throw new Error('Turn text must be a string');
    }
    return Object.freeze({
      role: entry.role,
      text: entry.text.replace(/\u0000/g, '').slice(0, MAX_TURN_TEXT_CHARS),
    });
  });

  return Object.freeze({
    requestId,
    conversationId,
    paneKey,
    action,
    openingGoal: openingGoal.replace(/\u0000/g, '').slice(0, 800),
    projectName: projectName.replace(/\u0000/g, '').slice(0, 120),
    turns: Object.freeze(normalizedTurns),
  });
}

export class CdpTargetSession {
  constructor({
    targetId,
    wsUrl,
    WebSocketImpl = globalThis.WebSocket,
    onInvalidated = null,
    logger = () => {},
  }) {
    this.targetId = String(targetId || '');
    this.wsUrl = validateLoopbackWsUrl(wsUrl);
    this.WebSocketImpl = WebSocketImpl;
    this.onInvalidated = typeof onInvalidated === 'function' ? onInvalidated : null;
    this.logger = logger;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.isolatedContextId = null;
    this.mountGeneration = 0;
    this._mountPromise = null;
    this._remountPending = false;
    this.registeredBindings = new Set();
    this.onRequest = null;
    this.runtimeScript = '';
    this.styleCss = '';
    this.closed = false;
  }

  isSocketOpen() {
    if (this.closed || !this.ws) return false;
    if (typeof this.ws.readyState === 'number') return this.ws.readyState === 1;
    return true;
  }

  async probe(timeoutMs = 2000) {
    if (!this.isSocketOpen() || !Number.isInteger(this.isolatedContextId)) return false;
    try {
      const res = await this.send(
        'Runtime.evaluate',
        {
          contextId: this.isolatedContextId,
          expression: 'typeof globalThis.__agyGhostDeliver === "function" ? 1 : 0',
          returnByValue: true,
          awaitPromise: false,
        },
        timeoutMs,
      );
      if (res?.exceptionDetails) return false;
      return res?.result?.value === 1;
    } catch {
      return false;
    }
  }

  async connect(timeoutMs = 8000) {
    if (typeof this.WebSocketImpl !== 'function') {
      throw new Error('WebSocket implementation is unavailable (requires Node >= 22)');
    }
    await new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error('Timed out connecting to CDP target'));
      }, timeoutMs);

      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      ws.addEventListener('open', () => finish(null));
      ws.addEventListener('error', () => finish(new Error('CDP WebSocket connection error')));
      ws.addEventListener('close', () => {
        this.closed = true;
        this.mountGeneration++;
        this.#notifyInvalidated();
        finish(new Error('CDP WebSocket closed before open'));
        this.#rejectAllPending(new Error('CDP WebSocket closed'));
      });
      ws.addEventListener('message', (event) => {
        this.#handleMessage(event.data);
      });
    });
  }

  send(method, params = {}, timeoutMs = 10000) {
    if (!this.ws || this.closed) {
      return Promise.reject(new Error('CDP session is closed'));
    }
    if (method === 'Runtime.addBinding') {
      validateBindingName(params?.name);
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async registerBinding(name, executionContextName = ISOLATED_WORLD_NAME) {
    const safeName = validateBindingName(name);
    if (this.registeredBindings.size >= ALLOWED_CDP_BINDINGS.length && !this.registeredBindings.has(safeName)) {
      throw new Error('CDP binding count limit reached');
    }
    await this.send('Runtime.addBinding', {
      name: safeName,
      executionContextName,
    });
    this.registeredBindings.add(safeName);
    return safeName;
  }

  async attachIsolatedRuntime({ runtimeScript, styleCss = '', onRequest }) {
    this.runtimeScript = String(runtimeScript || '');
    this.styleCss = String(styleCss || '');
    this.onRequest = typeof onRequest === 'function' ? onRequest : null;

    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.#runSerializedMount();
  }

  #notifyInvalidated() {
    if (!this.onInvalidated) return;
    try {
      this.onInvalidated(this);
    } catch {}
  }

  #runSerializedMount() {
    if (this._mountPromise) {
      this._remountPending = true;
      return this._mountPromise;
    }
    this._mountPromise = (async () => {
      let lastErr = null;
      do {
        this._remountPending = false;
        if (this.closed) return;
        this.mountGeneration++;
        this.isolatedContextId = null;
        this.#notifyInvalidated();
        try {
          await this.#mountInTopFrame();
          lastErr = null;
        } catch (err) {
          lastErr = err;
          this.isolatedContextId = null;
          if (!this._remountPending || this.closed) {
            throw err;
          }
          this.logger('remount_error', { targetId: this.targetId, reason: err?.message || 'remount_failed' });
        }
      } while (this._remountPending && !this.closed);
      if (lastErr) throw lastErr;
    })().finally(() => {
      this._mountPromise = null;
    });
    return this._mountPromise;
  }

  async #mountInTopFrame() {
    const tree = await this.send('Page.getFrameTree');
    const frameId = tree?.frameTree?.frame?.id;
    if (!frameId) {
      throw new Error('CDP Page.getFrameTree did not return a top frame id');
    }
    const world = await this.send('Page.createIsolatedWorld', {
      frameId,
      worldName: ISOLATED_WORLD_NAME,
      grantUniveralAccess: false,
    });
    const contextId = world?.executionContextId;
    if (!Number.isInteger(contextId)) {
      throw new Error('Page.createIsolatedWorld did not return executionContextId');
    }
    this.isolatedContextId = contextId;
    await this.registerBinding(ALLOWED_CDP_BINDINGS[0], ISOLATED_WORLD_NAME);

    if (this.styleCss) {
      const cssExpr = `(() => {
        const id = 'agy-ghost-style';
        let el = document.getElementById(id);
        if (!el) {
          el = document.createElement('style');
          el.id = id;
          (document.head || document.documentElement).appendChild(el);
        }
        el.textContent = ${JSON.stringify(this.styleCss)};
      })()`;
      const cssRes = await this.send('Runtime.evaluate', {
        contextId,
        expression: cssExpr,
        awaitPromise: false,
      });
      if (cssRes?.exceptionDetails) {
        throw new Error(`CDP CSS injection exception: ${cssRes.exceptionDetails.text || 'evaluate failed'}`);
      }
    }

    if (this.runtimeScript) {
      const rtRes = await this.send('Runtime.evaluate', {
        contextId,
        expression: this.runtimeScript,
        awaitPromise: false,
      });
      if (rtRes?.exceptionDetails) {
        throw new Error(`CDP runtime injection exception: ${rtRes.exceptionDetails.text || 'evaluate failed'}`);
      }
    }
  }

  async deliver(response, opts = {}) {
    if (this.closed || !Number.isInteger(this.isolatedContextId)) return false;
    if (opts && Number.isInteger(opts.generation) && opts.generation !== this.mountGeneration) {
      return false;
    }
    const safeResponse = {
      requestId: String(response?.requestId || ''),
      paneKey: String(response?.paneKey || ''),
      conversationId: String(response?.conversationId || ''),
      ok: Boolean(response?.ok),
      status: typeof response?.status === 'string' ? response.status : '',
      suggestion: typeof response?.suggestion === 'string' ? response.suggestion : '',
      candidates: Array.isArray(response?.candidates)
        ? response.candidates.filter((s) => typeof s === 'string' && s.trim()).slice(0, 3)
        : [],
      reason: typeof response?.reason === 'string' ? response.reason : '',
      cached: Boolean(response?.cached),
      latencyMs: Number.isFinite(response?.latencyMs) ? Math.max(0, Math.round(response.latencyMs)) : 0,
    };
    const encoded = JSON.stringify(JSON.stringify(safeResponse));
    const evalRes = await this.send('Runtime.evaluate', {
      contextId: this.isolatedContextId,
      expression: `typeof globalThis.__agyGhostDeliver === 'function' && (globalThis.__agyGhostDeliver(${encoded}), true)`,
      returnByValue: true,
      awaitPromise: false,
    });
    if (evalRes?.exceptionDetails) return false;
    if (evalRes?.result && Object.prototype.hasOwnProperty.call(evalRes.result, 'value')) {
      return Boolean(evalRes.result.value);
    }
    return true;
  }

  async cleanupAndClose() {
    if (!this.closed && Number.isInteger(this.isolatedContextId)) {
      try {
        await this.send(
          'Runtime.evaluate',
          {
            contextId: this.isolatedContextId,
            expression: `(() => {
              try { if (typeof globalThis.__agyGhostCleanup === 'function') globalThis.__agyGhostCleanup(); } catch {}
              try { const st = document.getElementById('agy-ghost-style'); if (st) st.remove(); } catch {}
            })()`,
            awaitPromise: false,
          },
          2000,
        );
      } catch {
        // Best-effort cleanup during shutdown.
      }
    }
    this.closed = true;
    this.mountGeneration++;
    this.#notifyInvalidated();
    this.isolatedContextId = null;
    this.#rejectAllPending(new Error('CDP session disposed'));
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }

  #handleMessage(rawData) {
    let msg;
    try {
      const text = typeof rawData === 'string' ? rawData : String(rawData);
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message || 'unknown error'}`));
      } else {
        entry.resolve(msg.result || {});
      }
      return;
    }

    if (msg.method === 'Runtime.bindingCalled') {
      const params = msg.params || {};
      if (params.name !== ALLOWED_CDP_BINDINGS[0]) return;
      if (
        !Number.isInteger(this.isolatedContextId) ||
        params.executionContextId !== this.isolatedContextId
      ) {
        return;
      }
      let validated;
      try {
        validated = validateBindingPayload(params.payload);
      } catch (err) {
        this.logger('binding_rejected', { targetId: this.targetId, reason: err.message });
        return;
      }
      if (this.onRequest) {
        Promise.resolve(this.onRequest(validated, this)).catch((err) => {
          this.logger('binding_handler_error', { targetId: this.targetId, reason: err.message });
        });
      }
      return;
    }

    if (msg.method === 'Page.frameNavigated' && msg.params?.frame && !msg.params.frame.parentId) {
      this.#runSerializedMount().catch((err) => {
        this.logger('remount_error', { targetId: this.targetId, reason: err.message });
      });
    }
  }

  #rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }
}

export class CdpClient {
  constructor({
    portFile = getDefaultDevToolsPortFile(),
    requireMode0600 = false,
    runtimeScript = '',
    styleCss = '',
    onRequest = null,
    onWake = null,
    onTargetAttached = null,
    onTargetInvalidated = null,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    pollIntervalMs = 2500,
    fetchTimeoutMs = 2500,
    wakeThresholdMs = 0,
    nowFn = () => Date.now(),
    logger = () => {},
  } = {}) {
    this.portFile = portFile;
    this.requireMode0600 = requireMode0600;
    this.runtimeScript = runtimeScript;
    this.styleCss = styleCss;
    this.onRequest = onRequest;
    this.onWake = typeof onWake === 'function' ? onWake : null;
    this.onTargetAttached = typeof onTargetAttached === 'function' ? onTargetAttached : null;
    this.onTargetInvalidated = typeof onTargetInvalidated === 'function' ? onTargetInvalidated : null;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.pollIntervalMs = pollIntervalMs;
    this.fetchTimeoutMs = fetchTimeoutMs;
    this.wakeThresholdMs = wakeThresholdMs > 0 ? wakeThresholdMs : Math.max(15000, pollIntervalMs * 6);
    this.nowFn = nowFn;
    this.logger = logger;
    this.sessions = new Map();
    this.pollTimer = null;
    this.disposed = false;
    this._syncPromise = null;
    this._pendingForceProbe = false;
    this._lastPollErr = '';
    this._lastPollAt = 0;
  }

  async discoverTargets() {
    const info = validateDevToolsPortFile(this.portFile, {
      requireMode0600: this.requireMode0600,
    });
    const listUrl = `${info.httpBase}/json/list`;
    const fetchOpts = { method: 'GET', redirect: 'error' };
    if (this.fetchTimeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOpts.signal = AbortSignal.timeout(this.fetchTimeoutMs);
    }
    const res = await this.fetchImpl(listUrl, fetchOpts);
    if (!res.ok) {
      throw new Error(`CDP target discovery failed with HTTP ${res.status}`);
    }
    const rawTargets = await res.json();
    if (!Array.isArray(rawTargets)) return [];
    const results = [];
    for (const target of rawTargets) {
      if (!target || target.type !== 'page') continue;
      const pageUrl = String(target.url || '');
      if (pageUrl.startsWith('devtools://') || pageUrl.startsWith('chrome-extension://')) {
        continue;
      }
      if (!target.webSocketDebuggerUrl) continue;
      let safeWsUrl;
      try {
        safeWsUrl = validateLoopbackWsUrl(target.webSocketDebuggerUrl);
        if (new URL(safeWsUrl).port !== String(info.port)) continue;
      } catch {
        continue;
      }
      results.push({
        id: String(target.id || safeWsUrl),
        title: String(target.title || ''),
        url: pageUrl,
        wsUrl: safeWsUrl,
      });
    }
    return results;
  }

  syncTargets(opts = {}) {
    if (this.disposed) return Promise.resolve(0);
    if (opts?.forceProbe) this._pendingForceProbe = true;
    if (this._syncPromise) return this._syncPromise;
    this._syncPromise = (async () => {
      let lastAttached = 0;
      while (!this.disposed) {
        const forceProbe = this._pendingForceProbe;
        this._pendingForceProbe = false;
        lastAttached = await this.#syncTargetsOnce({ forceProbe });
        if (!this._pendingForceProbe) break;
      }
      return lastAttached;
    })().finally(() => {
      this._syncPromise = null;
    });
    return this._syncPromise;
  }

  async #syncTargetsOnce({ forceProbe = false } = {}) {
    if (this.disposed) return 0;
    let targets;
    try {
      targets = await this.discoverTargets();
    } catch (err) {
      for (const [id, session] of this.sessions.entries()) {
        if (!session.isSocketOpen()) {
          this.sessions.delete(id);
          await session.cleanupAndClose();
        }
      }
      throw err;
    }
    this._lastPollErr = '';
    if (this.disposed) return 0;
    const targetsById = new Map(targets.map((t) => [t.id, t]));

    for (const [id, session] of this.sessions.entries()) {
      const target = targetsById.get(id);
      const hasRuntimeOrMounting = Number.isInteger(session.isolatedContextId) || Boolean(session._mountPromise);
      let alive = Boolean(target && session.wsUrl === target.wsUrl && session.isSocketOpen() && hasRuntimeOrMounting);
      if (alive && forceProbe && !session._mountPromise) {
        alive = await session.probe(2000);
        if (!alive) this.logger('cdp_stale_session_evicted', { targetId: id });
      }
      if (!alive) {
        this.sessions.delete(id);
        await session.cleanupAndClose();
      }
    }

    let attached = 0;
    for (const target of targets) {
      if (this.disposed) break;
      const existing = this.sessions.get(target.id);
      if (existing && existing.wsUrl === target.wsUrl && existing.isSocketOpen()) {
        attached += 1;
        continue;
      }
      const session = new CdpTargetSession({
        targetId: target.id,
        wsUrl: target.wsUrl,
        WebSocketImpl: this.WebSocketImpl,
        onInvalidated: this.onTargetInvalidated,
        logger: this.logger,
      });
      try {
        await session.connect();
        if (this.disposed) {
          await session.cleanupAndClose();
          break;
        }
        await session.attachIsolatedRuntime({
          runtimeScript: this.runtimeScript,
          styleCss: this.styleCss,
          onRequest: this.onRequest,
        });
        if (this.disposed) {
          await session.cleanupAndClose();
          break;
        }
        this.sessions.set(target.id, session);
        attached += 1;
        this.logger('cdp_target_attached', { targetId: target.id });
        if (this.onTargetAttached) {
          Promise.resolve(this.onTargetAttached(target, session)).catch(() => {});
        }
      } catch (err) {
        await session.cleanupAndClose();
        this.logger('cdp_target_attach_failed', { targetId: target.id, reason: err.message });
      }
    }
    return attached;
  }

  async start() {
    this.disposed = false;
    this._lastPollErr = '';
    this._lastPollAt = this.nowFn();
    try {
      await this.syncTargets();
    } catch (err) {
      const msg = String(err?.message || err);
      this._lastPollErr = msg;
      this.logger('cdp_initial_sync_deferred', { reason: msg });
    }
    if (this.pollIntervalMs > 0 && !this.disposed) {
      this.pollTimer = setInterval(() => {
        const ts = this.nowFn();
        const elapsed = ts - this._lastPollAt;
        this._lastPollAt = ts;
        const wokeFromSleep = elapsed >= this.wakeThresholdMs;
        if (wokeFromSleep) {
          this.logger('cdp_sleep_wake_detected', { elapsedMs: Math.round(elapsed) });
          if (this.onWake) {
            Promise.resolve(this.onWake(elapsed)).catch((err) => {
              this.logger('cdp_wake_handler_error', { reason: String(err?.message || err) });
            });
          }
        }
        this.syncTargets({ forceProbe: wokeFromSleep }).catch((err) => {
          const msg = String(err?.message || err);
          if (msg !== this._lastPollErr) {
            this._lastPollErr = msg;
            this.logger('cdp_poll_waiting', { reason: msg });
          }
        });
      }, this.pollIntervalMs);
      if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
    }
  }

  async broadcastSuggestion(response) {
    for (const session of this.sessions.values()) {
      if (!session.closed) {
        try {
          await session.deliver(response);
        } catch {}
      }
    }
  }

  async dispose() {
    this.disposed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const sessions = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.allSettled(sessions.map((s) => s.cleanupAndClose()));
  }
}
