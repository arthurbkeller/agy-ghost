// SPDX-License-Identifier: Apache-2.0
/**
 * agy-ghost runtime daemon:
 * - Connects HeliumPredictorEngine (../../packages/engine/index.mjs)
 * - Optional opt-in isolated-world CDP client (./cdp-client.mjs)
 * - Authenticated loopback HTTP receiver for Desktop PreInvocation/Stop hooks
 *   (strictly 127.0.0.1 + 0600 256-bit X-Agy-Ghost-Token verified with crypto.timingSafeEqual)
 * - 0700 state directory (~/.gemini/antigravity/agy-ghost/), redacted metadata-only logs
 * - Graceful SIGTERM/SIGINT cleanup removing injected DOM/styles and disposing workers.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MODEL,
  DEFAULT_STATE_DIR,
  HeliumPredictorEngine,
  SAFETY_PROFILES,
  resolveDesktopTranscriptPath,
} from '../../packages/engine/index.mjs';
import { CdpClient, getDefaultDevToolsPortFile } from './cdp-client.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return '1.1.0';
}
const DAEMON_VERSION = readPackageVersion();

const MAX_HOOK_BODY_BYTES = 16 * 1024;
const TOKEN_HEX_RE = /^[0-9a-f]{64}$/;
const REDACTED_KEYS = new Set([
  'text',
  'prompt',
  'turns',
  'lastUser',
  'lastAssistant',
  'suggestion',
  'rawText',
  'token',
  'authorization',
  'x-agy-ghost-token',
  'apiKey',
]);

export function redactLogFields(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    const lower = k.toLowerCase();
    if (REDACTED_KEYS.has(k) || REDACTED_KEYS.has(lower)) {
      out[k] = '[REDACTED]';
      continue;
    }
    if (k === 'conversationId' && typeof v === 'string') {
      out[k] = v.length > 10 ? `${v.slice(0, 8)}...` : v;
      continue;
    }
    if (typeof v === 'string' && v.length > 160) {
      out[k] = `${v.slice(0, 120)}...[truncated]`;
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function createRedactedLogger(stream = process.stderr) {
  return (event, fields = {}) => {
    try {
      const entry = {
        ts: new Date().toISOString(),
        component: 'agy-ghost-daemon',
        event: String(event || 'info'),
        ...redactLogFields(fields),
      };
      stream.write(JSON.stringify(entry) + '\n');
    } catch {}
  };
}

export function verifyHookToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function ensureStateDirAndToken(stateDir = DEFAULT_STATE_DIR) {
  const resolvedDir = path.resolve(String(stateDir || DEFAULT_STATE_DIR));
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(resolvedDir, 0o700);

  const tokenPath = path.join(resolvedDir, 'hook-token');
  let token = '';
  try {
    const st = fs.lstatSync(tokenPath);
    // Reject symlinks or loose permissions (>0600): regenerate fresh secret if previously exposed.
    if (!st.isSymbolicLink() && st.isFile() && (st.mode & 0o077) === 0) {
      const existing = fs.readFileSync(tokenPath, 'utf8').trim();
      if (TOKEN_HEX_RE.test(existing)) {
        token = existing;
      }
    }
  } catch {}

  if (!token) {
    token = crypto.randomBytes(32).toString('hex');
    const tmpPath = `${tokenPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, `${token}\n`, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, tokenPath);
    fs.chmodSync(tokenPath, 0o600);
  }

  return { stateDir: resolvedDir, tokenPath, token };
}

function readJsonBody(req, maxBytes = MAX_HOOK_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        const parsed = text.trim() ? JSON.parse(text) : {};
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export class AgyGhostDaemon {
  constructor(options = {}) {
    this.stateDir = path.resolve(
      String(options.stateDir || process.env.AGY_GHOST_STATE_DIR || process.env.PLUGIN_DATA || DEFAULT_STATE_DIR),
    );
    this.antigravityBaseDir = path.resolve(
      String(options.antigravityBaseDir || path.join(os.homedir(), '.gemini', 'antigravity')),
    );
    this.cdpEnabled = Boolean(options.cdpEnabled);
    this.safetyProfile = options.safetyProfile || SAFETY_PROFILES.CONSTRAINED_OPEN;
    this.provider = options.provider || 'agy';
    this.model = options.model || (this.provider === 'gemini-api' ? undefined : DEFAULT_MODEL);
    this.hookPort = Number.isInteger(options.hookPort) ? options.hookPort : 0;
    this.portFile = options.portFile || getDefaultDevToolsPortFile();
    this.logger = typeof options.logger === 'function' ? options.logger : createRedactedLogger();

    this.engine =
      options.engine ||
      new HeliumPredictorEngine({
        provider: this.provider,
        safetyProfile: this.safetyProfile,
        model: this.model,
        stateDir: this.stateDir,
        apiKey: options.apiKey,
        agyBin: options.agyBin,
      });

    this.cdpClient = options.cdpClient || null;
    this.hookServer = null;
    this.hookToken = '';
    this.boundPort = null;
    this.daemonInfoPath = path.join(this.stateDir, 'daemon.json');
    this.started = false;
    this.stopping = false;
    this._cdpRequests = new Map(); // `${sessionId}:${requestId}` -> { controller, conversationId, paneKey, session, generation }
    this._opStats = {
      cdpPredictRequests: 0,
      cdpCancelRequests: 0,
      cdpDeliveredOk: 0,
      cdpDeliveredFalse: 0,
      cdpDeliverErrors: 0,
    };
  }

  getOperationalStats() {
    return {
      version: DAEMON_VERSION,
      ...this._opStats,
      activeCdpRequests: this._cdpRequests.size,
      engine: this.engine && typeof this.engine.getStats === 'function' ? this.engine.getStats() : null,
    };
  }

  abortSessionRequests(session) {
    if (!session) return 0;
    let aborted = 0;
    for (const [key, entry] of [...this._cdpRequests.entries()]) {
      if (entry.session === session) {
        this._cdpRequests.delete(key);
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(new Error('CDP session invalidated'));
          aborted++;
        }
      }
    }
    return aborted;
  }

  getHookServerAddress() {
    if (!this.hookServer) return null;
    const addr = this.hookServer.address();
    if (!addr || typeof addr === 'string') return null;
    return { host: addr.address, port: addr.port };
  }

  async start() {
    if (this.started) return this.getHookServerAddress();
    const { token } = ensureStateDirAndToken(this.stateDir);
    this.hookToken = token;
    this.#trimLogFileIfLarge();

    const existing = await this.#inspectExistingDaemon();
    if (existing && !this.cdpEnabled && existing.cdpEnabled) {
      this.logger('daemon_deferred_to_cdp', { activePid: existing.pid, port: existing.port });
      this.deferred = true;
      return { deferred: true, host: existing.host || '127.0.0.1', port: existing.port, pid: existing.pid };
    }

    await this.#stopExistingDaemonIfAny(existing);

    await this.#startHookServer();
    const addr = this.getHookServerAddress();
    this.boundPort = addr?.port ?? null;

    const infoPayload = JSON.stringify({
      pid: process.pid,
      host: '127.0.0.1',
      port: this.boundPort,
      cdpEnabled: this.cdpEnabled,
      safetyProfile: this.safetyProfile,
      model: this.model,
      startedAt: Date.now(),
    });
    const tmpInfo = `${this.daemonInfoPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpInfo, `${infoPayload}\n`, { mode: 0o600 });
    fs.chmodSync(tmpInfo, 0o600);
    fs.renameSync(tmpInfo, this.daemonInfoPath);

    if (this.cdpEnabled) {
      if (!this.cdpClient) {
        const runtimeScript = fs.readFileSync(path.join(__dirname, 'composer-ghost.js'), 'utf8');
        const styleCss = fs.readFileSync(path.join(__dirname, 'composer-ghost.css'), 'utf8');
        this.cdpClient = new CdpClient({
          portFile: this.portFile,
          runtimeScript,
          styleCss,
          onRequest: (req, session) => this.handleCdpRequest(req, session),
          onWake: (elapsedMs) => this.handleSleepWake(elapsedMs),
          onTargetAttached: () => {
            if (!this.stopping && this.engine && typeof this.engine.primeStandby === 'function') {
              this.engine.primeStandby().catch(() => {});
            }
          },
          onTargetInvalidated: (session) => {
            this.abortSessionRequests(session);
          },
          logger: this.logger,
        });
      }
      await this.cdpClient.start();
    }

    if (this.engine && typeof this.engine.reapOrphanedSessions === 'function') {
      this.engine.reapOrphanedSessions().catch(() => {});
    }
    if (this.cdpEnabled && this.cdpClient?.sessions?.size > 0 && this.engine && typeof this.engine.primeStandby === 'function') {
      this.engine.primeStandby().catch(() => {});
    }

    this.started = true;
    const pool = this.engine?.backend;
    this.logger('daemon_started', {
      version: DAEMON_VERSION,
      port: this.boundPort,
      cdpEnabled: this.cdpEnabled,
      safetyProfile: this.safetyProfile,
      model: this.model,
      maxWorkers: pool?.maxWorkers ?? null,
      maxTurnsPerWorker: pool?.maxTurnsPerWorker ?? null,
      turnTimeoutMs: pool?.turnTimeoutMs ?? null,
      coldTurnTimeoutMs: pool?.coldTurnTimeoutMs ?? null,
    });
    return addr;
  }

  #trimLogFileIfLarge(maxBytes = 2 * 1024 * 1024, keepBytes = 128 * 1024) {
    const logPath = path.join(this.stateDir, 'daemon.log');
    try {
      const st = fs.lstatSync(logPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= maxBytes) return;
      const fd = fs.openSync(logPath, 'r+');
      try {
        const buf = Buffer.alloc(Math.min(keepBytes, st.size));
        fs.readSync(fd, buf, 0, buf.length, st.size - buf.length);
        fs.ftruncateSync(fd, 0);
        fs.writeSync(fd, buf, 0, buf.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      fs.chmodSync(logPath, 0o600);
    } catch {}
  }

  async #inspectExistingDaemon() {
    let parsed = null;
    try {
      const raw = fs.readFileSync(this.daemonInfoPath, 'utf8');
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const existingPid = parsed?.pid;
    if (!Number.isInteger(existingPid) || existingPid <= 1 || existingPid === process.pid) {
      return null;
    }
    try {
      const { execFileSync } = await import('node:child_process');
      const cmd = execFileSync('ps', ['-p', String(existingPid), '-o', 'command='], { encoding: 'utf8', timeout: 1000 });
      if (!cmd.includes('agy-ghost')) return null;
      return {
        pid: existingPid,
        host: parsed.host || '127.0.0.1',
        port: parsed.port ?? null,
        cdpEnabled: Boolean(parsed.cdpEnabled),
      };
    } catch {
      return null;
    }
  }

  async #stopExistingDaemonIfAny(existing = null) {
    const info = existing || (await this.#inspectExistingDaemon());
    if (!info?.pid) return;
    const existingPid = info.pid;
    this.logger('replacing_existing_daemon', { previousPid: existingPid });
    try {
      process.kill(existingPid, 'SIGTERM');
    } catch {
      return;
    }
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        process.kill(existingPid, 0);
      } catch {
        break;
      }
    }
  }

  async #startHookServer() {
    this.hookServer = http.createServer(async (req, res) => {
      try {
        if (req.method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
          return;
        }
        const urlPath = String(req.url || '').split('?')[0];
        if (urlPath !== '/hook') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'not_found' }));
          return;
        }
        const providedToken = String(req.headers['x-agy-ghost-token'] || '');
        if (!verifyHookToken(providedToken, this.hookToken)) {
          this.logger('hook_auth_failed', { path: urlPath });
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
          return;
        }
        const payload = await readJsonBody(req);
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, accepted: true }));
        this.handleHookPayload(payload).catch((err) => {
          this.logger('hook_dispatch_error', { reason: err.message });
        });
      } catch (err) {
        const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'internal_error' }));
      }
    });

    await new Promise((resolve, reject) => {
      this.hookServer.once('error', reject);
      this.hookServer.listen(this.hookPort, '127.0.0.1', () => {
        this.hookServer.removeListener('error', reject);
        resolve();
      });
    });
  }

  async handleHookPayload(payload) {
    if (!payload || typeof payload !== 'object' || this.stopping) return null;
    const event = String(payload.event || '');
    const conversationId = String(payload.conversationId || '').trim();
    if (!conversationId) return null;

    if (event === 'PreInvocation' && Number(payload.invocationNum) === 0) {
      this.logger('hook_prewarm', { conversationId });
      return this.engine.prewarm({ conversationId });
    }

    if (event === 'Stop') {
      if (!this.cdpEnabled && !this.cdpClient) {
        return null;
      }
      const reason = String(payload.terminationReason || 'NO_TOOL_CALL');
      if (payload.fullyIdle === false || (reason && reason !== 'NO_TOOL_CALL')) {
        return null;
      }
      let expectedPath;
      try {
        expectedPath = resolveDesktopTranscriptPath(conversationId, this.antigravityBaseDir);
      } catch {
        this.logger('hook_invalid_conversation_id', { conversationId });
        return null;
      }
      const suppliedPath = String(payload.transcriptPath || '').trim();
      if (suppliedPath && path.resolve(suppliedPath) !== expectedPath) {
        this.logger('hook_transcript_path_rejected', { conversationId });
        return null;
      }
      if (!fs.existsSync(expectedPath)) return null;
      const result = await this.engine.predict({ conversationId, transcriptPath: expectedPath });
      this.logger('hook_stop_predict', {
        conversationId,
        status: result.status,
        cached: result.cached,
        latencyMs: result.latencyMs,
        reason: result.reason,
      });
      if (this.cdpClient && result.ok && result.suggestion) {
        await this.cdpClient.broadcastSuggestion({
          requestId: '',
          paneKey: '',
          conversationId,
          ok: true,
          status: result.status || 'ok',
          suggestion: result.suggestion,
          candidates: result.candidates || [result.suggestion],
          reason: result.reason || '',
          cached: result.cached,
          latencyMs: result.latencyMs,
        });
      }
      return result;
    }

    return null;
  }

  async handleSleepWake(elapsedMs = 0) {
    if (this.stopping) return 0;
    const retired =
      this.engine && typeof this.engine.onWake === 'function'
        ? await this.engine.onWake()
        : 0;
    this.logger('daemon_sleep_wake_recovery', { elapsedMs: Math.round(elapsedMs), retiredIdleWorkers: retired });
    if (this.cdpEnabled && this.cdpClient?.sessions?.size > 0 && this.engine && typeof this.engine.primeStandby === 'function') {
      this.engine.primeStandby().catch(() => {});
    }
    return retired;
  }

  #cdpRequestKey(req, session) {
    const sessionId = session?.targetId ? String(session.targetId) : 'default';
    return `${sessionId}:${String(req?.requestId || '')}`;
  }

  async handleCdpRequest(req, session) {
    if (this.stopping) return null;
    const scopeCid = req.conversationId || req.paneKey;
    if (req.action === 'prewarm') {
      this.logger('cdp_prewarm', { conversationId: scopeCid });
      await this.engine.prewarm({ conversationId: scopeCid });
      return null;
    }
    if (req.action === 'cancel') {
      this._opStats.cdpCancelRequests++;
      let canceled = 0;
      if (req.requestId) {
        const key = this.#cdpRequestKey(req, session);
        const entry = this._cdpRequests.get(key);
        if (
          entry &&
          (!req.paneKey || !entry.paneKey || entry.paneKey === req.paneKey) &&
          (!req.conversationId || !entry.conversationId || entry.conversationId === req.conversationId)
        ) {
          this._cdpRequests.delete(key);
          if (!entry.controller.signal.aborted) {
            entry.controller.abort(new Error('Canceled by caller'));
            canceled = 1;
          }
        }
      } else {
        canceled = this.engine.cancel(scopeCid);
      }
      this.logger('cdp_cancel', { conversationId: scopeCid, requestId: req.requestId || '', canceled });
      return null;
    }
    if (req.action === 'predict') {
      this._opStats.cdpPredictRequests++;
      const controller = new AbortController();
      const generation = Number.isInteger(session?.mountGeneration) ? session.mountGeneration : null;
      const reqKey = req.requestId ? this.#cdpRequestKey(req, session) : '';
      const entry = {
        controller,
        conversationId: req.conversationId || '',
        paneKey: req.paneKey || '',
        session: session || null,
        generation,
      };
      if (reqKey) {
        const prev = this._cdpRequests.get(reqKey);
        if (prev && !prev.controller.signal.aborted) {
          prev.controller.abort(new Error('Replaced by duplicate requestId'));
        }
        this._cdpRequests.set(reqKey, entry);
      }
      let result;
      try {
        result = await this.engine.predict({
          conversationId: scopeCid,
          turns: req.turns,
          openingGoal: req.openingGoal || '',
          projectName: req.projectName || '',
          signal: controller.signal,
        });
      } finally {
        if (reqKey && this._cdpRequests.get(reqKey) === entry) {
          this._cdpRequests.delete(reqKey);
        }
      }
      let delivered = null;
      if (session && typeof session.deliver === 'function') {
        try {
          const deliverOpts = generation !== null ? { generation } : undefined;
          const ok = await session.deliver(
            {
              requestId: req.requestId,
              paneKey: req.paneKey,
              conversationId: req.conversationId,
              ok: result.ok,
              status: result.status || (result.ok ? 'ok' : 'none'),
              suggestion: result.suggestion || '',
              candidates: Array.isArray(result.candidates) ? result.candidates : [],
              reason: result.reason || '',
              cached: result.cached,
              latencyMs: result.latencyMs,
            },
            deliverOpts,
          );
          delivered = ok !== false;
          if (delivered) this._opStats.cdpDeliveredOk++;
          else this._opStats.cdpDeliveredFalse++;
        } catch (err) {
          delivered = false;
          this._opStats.cdpDeliverErrors++;
          const msg = String(err?.message || '');
          const reasonCategory = /timeout/i.test(msg)
            ? 'cdp_timeout'
            : /closed|disposed/i.test(msg)
              ? 'session_closed'
              : 'deliver_failed';
          this.logger('cdp_deliver_error', {
            conversationId: scopeCid,
            requestId: req.requestId || '',
            reason: reasonCategory,
          });
        }
      }
      this.logger('cdp_predict', {
        conversationId: scopeCid,
        status: result.status,
        candidates: Array.isArray(result.candidates) ? result.candidates.length : 0,
        cached: result.cached,
        latencyMs: result.latencyMs,
        delivered,
        reason: result.reason,
      });
      if (
        !result.cached &&
        result.status === 'ok' &&
        this.cdpEnabled &&
        this.engine &&
        typeof this.engine.primeStandby === 'function'
      ) {
        this.engine.primeStandby().catch(() => {});
      }
      return result;
    }
    return null;
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.logger('daemon_stopping', { cdpEnabled: this.cdpEnabled });

    for (const [key, entry] of [...this._cdpRequests.entries()]) {
      this._cdpRequests.delete(key);
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new Error('Daemon stopping'));
      }
    }

    try {
      const infoRaw = fs.readFileSync(this.daemonInfoPath, 'utf8');
      const info = JSON.parse(infoRaw);
      if (info && info.pid === process.pid) {
        fs.unlinkSync(this.daemonInfoPath);
      }
    } catch {}

    if (this.hookServer) {
      await new Promise((resolve) => {
        this.hookServer.close(() => resolve());
      });
      this.hookServer = null;
    }

    if (this.cdpClient) {
      await this.cdpClient.dispose();
    }

    if (this.engine && typeof this.engine.dispose === 'function') {
      await this.engine.dispose();
    }

    this.started = false;
    this.logger('daemon_stopped', {});
  }
}

export async function runDaemonWithSignals(options = {}) {
  const daemon = new AgyGhostDaemon(options);
  let exiting = false;
  const shutdown = async (signal) => {
    if (exiting) return;
    exiting = true;
    daemon.logger('signal_received', { signal });
    try {
      await daemon.stop();
    } finally {
      process.exit(0);
    }
  };
  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });
  const startRes = await daemon.start();
  if (startRes && startRes.deferred) {
    if (daemon.engine && typeof daemon.engine.dispose === 'function') {
      await daemon.engine.dispose();
    }
    return daemon;
  }
  return daemon;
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
  const args = new Set(process.argv.slice(2));
  runDaemonWithSignals({ cdpEnabled: args.has('--cdp') }).catch((err) => {
    process.stderr.write(`[agy-ghost] Daemon error: ${err?.message || err}\n`);
    process.exit(1);
  });
}
