// SPDX-License-Identifier: Apache-2.0
// Conversation-isolated warm agy stream-json worker pool with tool-kill watchdog
// and out-of-band ownership journal cleanup.

import { spawn, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { DEFAULT_MODEL } from '../core/index.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_STATE_DIR = join(homedir(), '.gemini', 'antigravity', 'agy-ghost');
export const DEFAULT_MAX_WORKERS = 6;
export const DEFAULT_MAX_TURNS_PER_WORKER = 8;
export const DEFAULT_IDLE_TIMEOUT_MS = 12 * 60 * 1000;
export const DEFAULT_TURN_TIMEOUT_MS = 18000;
export const DEFAULT_COLD_TURN_TIMEOUT_MS = 35000;

const PLACEHOLDER_CID_RE = /^(?:(?:main|side|subagent)\|idx:\d+|__standby__)$/;

export function isPlaceholderConversationId(cid) {
  return PLACEHOLDER_CID_RE.test(String(cid ?? '').trim());
}

export const DENY_ALL_SETTINGS = Object.freeze({
  agentMode: '',
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  disableSlashCommands: true,
  notifications: false,
  permissions: Object.freeze({
    allow: Object.freeze([]),
    ask: Object.freeze([]),
    deny: Object.freeze([
      'command(*)',
      'read_file(*)',
      'write_file(*)',
      'read_url(*)',
      'execute_url(*)',
      'mcp(*)',
    ]),
  }),
});

const SAFE_STEP_TYPES = new Set([
  'user_input',
  'agent_response',
  'checkpoint',
  'thinking',
  'planner_response',
  'status',
]);

const SOFT_DENY_STDERR_RE = /\b(?:soft[- ]?denied|permission\s+denied|tool\s+blocked|requires\s+approval|not\s+allowed\s+to\s+run)\b/i;

export function normalizeScope(scope = {}) {
  const account = String(scope.account ?? 'default').trim() || 'default';
  const workspace = String(scope.workspace ?? '').trim();
  const conversationId = String(scope.conversationId ?? '').trim();
  const policyVersion = String(scope.policyVersion ?? 'v1').trim() || 'v1';
  if (!conversationId) {
    throw new Error('Worker scope requires non-empty conversationId');
  }
  return { account, workspace, conversationId, policyVersion };
}

export function createScopeKey(scope) {
  const s = normalizeScope(scope);
  return createHash('sha256')
    .update(JSON.stringify([s.account, s.workspace, s.conversationId, s.policyVersion]))
    .digest('hex');
}

export function resolveAgyBinary(explicitBin) {
  if (explicitBin) return explicitBin;
  if (process.env.AGY_GHOST_AGY_BIN) return process.env.AGY_GHOST_AGY_BIN;
  const localAgy = join(homedir(), '.local', 'bin', 'agy');
  try {
    accessSync(localAgy, fsConstants.X_OK);
    return localAgy;
  } catch {
    return 'agy';
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isToolStep(stepUpdate) {
  if (!stepUpdate || typeof stepUpdate !== 'object') return false;
  if (stepUpdate.tool_name || stepUpdate.tool_info || stepUpdate.subagent_info) return true;
  const stepType = String(stepUpdate.step_type ?? '').toLowerCase();
  if (!stepType) return false;
  if (stepType.includes('tool') || stepType.includes('subagent') || stepType.includes('command')) return true;
  return !SAFE_STEP_TYPES.has(stepType);
}

const JOURNAL_FILE_RE = /^worker-journal(?:\.(\d+))?\.json$/;

export class OwnershipJournal {
  constructor(stateDir, options = {}) {
    this.stateDir = stateDir;
    this.ownerPid = options.ownerPid ?? process.pid;
    this.filePath = join(stateDir, `worker-journal.${this.ownerPid}.json`);
    this._lock = Promise.resolve();
  }

  async ensureDir() {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await chmod(this.stateDir, 0o700);
  }

  async _withLock(fn) {
    const prev = this._lock;
    let release;
    this._lock = new Promise((r) => { release = r; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async _readFileRaw(path = this.filePath) {
    try {
      const raw = await readFile(path, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    } catch {
      return [];
    }
  }

  async readEntries() {
    return this._withLock(() => this._readFileRaw(this.filePath));
  }

  async _writeFileEntries(path, sessions) {
    await this.ensureDir();
    const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    const body = JSON.stringify({ version: 1, ownerPid: this.ownerPid, updatedAt: new Date().toISOString(), sessions }, null, 2);
    await writeFile(tmp, body, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
    await chmod(path, 0o600);
  }

  async listJournalFiles() {
    try {
      const names = await readdir(this.stateDir);
      const out = [];
      for (const name of names) {
        const m = JOURNAL_FILE_RE.exec(name);
        if (!m) continue;
        out.push({
          filePath: join(this.stateDir, name),
          ownerPid: m[1] ? Number(m[1]) : null,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  async readAllOrphanJournals() {
    return this._withLock(async () => {
      const files = await this.listJournalFiles();
      const out = [];
      for (const f of files) {
        const isMine = f.filePath === this.filePath;
        if (!isMine && f.ownerPid !== null && isPidAlive(f.ownerPid)) {
          continue; // Never interfere with another live process's journal
        }
        const entries = await this._readFileRaw(f.filePath);
        out.push({ ...f, isMine, entries });
      }
      return out;
    });
  }

  async hasOwnedSession(cliConversationId) {
    if (!cliConversationId) return false;
    return this._withLock(async () => {
      const mine = await this._readFileRaw(this.filePath);
      if (mine.some((e) => e.cliConversationId === cliConversationId)) return true;
      const files = await this.listJournalFiles();
      for (const f of files) {
        if (f.filePath === this.filePath) continue;
        if (f.ownerPid !== null && isPidAlive(f.ownerPid)) continue;
        const entries = await this._readFileRaw(f.filePath);
        if (entries.some((e) => e.cliConversationId === cliConversationId)) return true;
      }
      return false;
    });
  }

  async record(entry) {
    return this._withLock(async () => {
      const entries = await this._readFileRaw(this.filePath);
      const idx = entries.findIndex((e) => e.cliConversationId === entry.cliConversationId);
      const next = {
        cliConversationId: entry.cliConversationId,
        workerId: entry.workerId,
        scopeHash: entry.scopeHash,
        pid: entry.pid ?? null,
        createdAt: entry.createdAt ?? new Date().toISOString(),
        state: entry.state ?? 'active',
      };
      if (idx >= 0) entries[idx] = { ...entries[idx], ...next };
      else entries.push(next);
      await this._writeFileEntries(this.filePath, entries);
    });
  }

  async markState(cliConversationId, state) {
    if (!cliConversationId) return;
    return this._withLock(async () => {
      const entries = await this._readFileRaw(this.filePath);
      const target = entries.find((e) => e.cliConversationId === cliConversationId);
      if (!target) return;
      target.state = state;
      await this._writeFileEntries(this.filePath, entries);
    });
  }

  async remove(cliConversationId, targetFilePath = null) {
    if (!cliConversationId) return;
    return this._withLock(async () => {
      const path = targetFilePath ?? this.filePath;
      const entries = await this._readFileRaw(path);
      const filtered = entries.filter((e) => e.cliConversationId !== cliConversationId);
      if (filtered.length !== entries.length) {
        if (filtered.length === 0 && path !== this.filePath) {
          await unlink(path).catch(() => {});
        } else {
          await this._writeFileEntries(path, filtered);
        }
      }
    });
  }

  async pruneDeadEmptyJournals() {
    return this._withLock(async () => {
      const files = await this.listJournalFiles();
      for (const f of files) {
        if (f.filePath === this.filePath) continue;
        if (f.ownerPid !== null && isPidAlive(f.ownerPid)) continue;
        const entries = await this._readFileRaw(f.filePath);
        if (entries.length === 0) {
          await unlink(f.filePath).catch(() => {});
        }
      }
    });
  }
}

export class HeliumWorkerPool {
  constructor(options = {}) {
    this.agyBin = resolveAgyBinary(options.agyBin);
    this.model = options.model ?? DEFAULT_MODEL;
    this.effort = options.effort ?? null;
    this.stateDir = options.stateDir ?? DEFAULT_STATE_DIR;
    this.maxWorkers = Math.max(1, Math.min(options.maxWorkers ?? DEFAULT_MAX_WORKERS, 8));
    this.maxTurnsPerWorker = options.maxTurnsPerWorker ?? DEFAULT_MAX_TURNS_PER_WORKER;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.coldTurnTimeoutMs = options.coldTurnTimeoutMs ?? (options.turnTimeoutMs ?? DEFAULT_COLD_TURN_TIMEOUT_MS);
    this.settingsObject = options.settingsObject ?? DENY_ALL_SETTINGS;
    this.extraArgs = Array.isArray(options.extraArgs) ? [...options.extraArgs] : [];
    this.cleanupArgsBuilder = options.cleanupArgsBuilder ?? ((cid) => ['conversations', 'clean', '--yes', cid]);
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.execFileImpl = options.execFileImpl ?? execFileAsync;

    this.journal = new OwnershipJournal(this.stateDir);
    this.settingsPath = join(this.stateDir, 'deny-all-settings.json');
    this.workdirPath = join(this.stateDir, 'workdir');
    this.workers = new Map(); // scopeKey -> worker record (NEVER transferred across scopes)
    this._liveWorkers = new Set(); // all spawned workers until exit + cleanup settle
    this._cleanups = new Map(); // cliConversationId -> in-flight cleanup Promise
    this._cleanupPromises = new Set();
    this._retirePromises = new Set();
    this._allocLock = Promise.resolve();
    this._scopeQueues = new Map(); // scopeKey -> tail Promise (serializes per scope before worker acquisition)
    this._capacityWaiters = new Set(); // wake callbacks when all slots are busy/reserved
    this._capacityEpoch = 0; // monotonic counter preventing lost wakeups between failed alloc and wait registration
    this.disposed = false;
    this.stats = {
      spawns: 0,
      turns: 0,
      coldTurns: 0,
      warmTurns: 0,
      evictions: 0,
      busyWaits: 0,
      scopeCollisionsBlocked: 0,
      toolKills: 0,
      cleanupsOk: 0,
      cleanupsFailed: 0,
    };
    this._setupPromise = null;
  }

  async _ensureRuntimeFiles() {
    if (!this._setupPromise) {
      this._setupPromise = (async () => {
        await this.journal.ensureDir();
        await mkdir(this.workdirPath, { recursive: true, mode: 0o700 });
        await chmod(this.workdirPath, 0o700);
        const tmp = `${this.settingsPath}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(this.settingsObject, null, 2), { mode: 0o600 });
        await chmod(tmp, 0o600);
        await rename(tmp, this.settingsPath);
        await chmod(this.settingsPath, 0o600);
      })().catch((err) => {
        this._setupPromise = null;
        throw err;
      });
    }
    return this._setupPromise;
  }

  _buildSpawnArgs() {
    const args = [
      ...this.extraArgs,
      '--no-server',
      '--model', this.model,
      ...(this.effort ? ['--effort', this.effort] : []),
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--disable-slash-commands',
      '--settings', this.settingsPath,
    ];
    return args;
  }

  _buildChildEnv(scope) {
    const env = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME || homedir(),
      USER: process.env.USER || '',
      LANG: process.env.LANG || 'en_US.UTF-8',
      TMPDIR: process.env.TMPDIR || '/tmp',
      AGY_GHOST_WORKER: '1',
    };
    if (scope.account && scope.account !== 'default') {
      env.AGY_ACCOUNT = scope.account;
    }
    return env;
  }

  _sameScope(a, b) {
    return (
      a.account === b.account &&
      a.workspace === b.workspace &&
      a.conversationId === b.conversationId &&
      a.policyVersion === b.policyVersion
    );
  }

  _notifyCapacityWaiters() {
    this._capacityEpoch++;
    if (this._capacityWaiters.size === 0) return;
    const waiters = [...this._capacityWaiters];
    this._capacityWaiters.clear();
    for (const wake of waiters) {
      try {
        wake();
      } catch {}
    }
  }

  _waitForCapacity(signal) {
    if (this.disposed) return Promise.reject(new Error('HeliumWorkerPool has been disposed'));
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        this._capacityWaiters.delete(onWake);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const onWake = () => {
        if (done) return;
        done = true;
        cleanup();
        if (this.disposed) reject(new Error('HeliumWorkerPool has been disposed'));
        else resolve();
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(signal.reason ?? new Error('Aborted'));
      };
      this._capacityWaiters.add(onWake);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async _evictIfNeeded(targetScopeKey, { allowBusyEviction = false } = {}) {
    while (this.workers.size >= this.maxWorkers) {
      let victimKey = null;
      let oldestActivity = Infinity;
      for (const [k, w] of this.workers.entries()) {
        if (k === targetScopeKey) continue;
        const inUse = Boolean(w.busy || w.reserved);
        if (!allowBusyEviction && inUse) continue;
        // Prefer idle workers first; fall back to oldest overall when explicitly allowed
        const score = inUse ? w.lastUsedAt + 1e12 : w.lastUsedAt;
        if (score < oldestActivity) {
          oldestActivity = score;
          victimKey = k;
        }
      }
      if (!victimKey) return false;
      const victim = this.workers.get(victimKey);
      if (victim) {
        this.stats.evictions++;
        this._retireWorkerInBackground(victim, 'evicted', Boolean(victim.busy));
      }
    }
    return true;
  }

  _retireWorkerInBackground(worker, reason, forceKill = false) {
    if (!worker) return;
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    if (this.workers.get(worker.scopeKey) === worker) {
      this.workers.delete(worker.scopeKey);
    }
    this._notifyCapacityWaiters();
    const task = this._retireWorker(worker, reason, forceKill).catch(() => {});
    this._retirePromises.add(task);
    task.finally(() => this._retirePromises.delete(task));
  }

  async _withAllocLock(fn) {
    const prev = this._allocLock;
    let release;
    this._allocLock = new Promise((r) => { release = r; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  _findAdoptableWorker(normalized, { placeholdersOnly = false } = {}) {
    let best = null;
    for (const w of this.workers.values()) {
      if (w.closed || w.reserved || w.everUsed || w.turns > 0 || w.busy || w.pending || w.child.exitCode !== null) continue;
      if (w.scope.account !== normalized.account || w.scope.policyVersion !== normalized.policyVersion) continue;
      const isPlaceholder = isPlaceholderConversationId(w.scope.conversationId);
      if (placeholdersOnly && !isPlaceholder) continue;
      if (!best) {
        best = { worker: w, isPlaceholder };
      } else if (isPlaceholder && !best.isPlaceholder) {
        best = { worker: w, isPlaceholder };
      } else if (isPlaceholder === best.isPlaceholder && w.lastUsedAt < best.worker.lastUsedAt) {
        best = { worker: w, isPlaceholder };
      }
    }
    return best ? best.worker : null;
  }

  _adoptWorker(worker, normalized, scopeKey, { reserve = false } = {}) {
    if (this.workers.get(worker.scopeKey) === worker) {
      this.workers.delete(worker.scopeKey);
    }
    worker.scope = normalized;
    worker.scopeKey = scopeKey;
    if (reserve) worker.reserved = true;
    worker.lastUsedAt = Date.now();
    this.workers.set(scopeKey, worker);
    this._touchIdleTimer(worker);
    if (worker.cliConversationId) {
      this.journal.record({
        cliConversationId: worker.cliConversationId,
        workerId: worker.id,
        scopeHash: scopeKey,
        pid: worker.child.pid ?? null,
        state: 'active',
      }).catch(() => {});
    }
    return worker;
  }

  async _getOrSpawnWorker(scope, { allowAdoptAnyUntouched = false, allowBusyEviction = false, reserve = false } = {}) {
    return this._withAllocLock(async () => {
      if (this.disposed) throw new Error('HeliumWorkerPool has been disposed');
      const normalized = normalizeScope(scope);
      const scopeKey = createScopeKey(normalized);

      const existing = this.workers.get(scopeKey);
      if (existing) {
        if (!this._sameScope(existing.scope, normalized)) {
          this.stats.scopeCollisionsBlocked++;
          throw new Error('Scope collision guard tripped: refusing cross-conversation worker reuse');
        }
        if (!existing.closed && existing.turns < this.maxTurnsPerWorker && existing.child.exitCode === null) {
          if (reserve) {
            if (existing.reserved || existing.busy) return null;
            existing.reserved = true;
          }
          this._touchIdleTimer(existing);
          return existing;
        }
        this._retireWorkerInBackground(existing, 'rotated', Boolean(existing.busy));
      }

      // Safely adopt an untouched 0-turn prewarmed/standby worker (zero bytes ever written to stdin)
      if (!isPlaceholderConversationId(normalized.conversationId)) {
        const adoptable = this._findAdoptableWorker(normalized, { placeholdersOnly: !allowAdoptAnyUntouched });
        if (adoptable) {
          return this._adoptWorker(adoptable, normalized, scopeKey, { reserve });
        }
      } else {
        const existingPlaceholder = this._findAdoptableWorker(normalized, { placeholdersOnly: true });
        if (existingPlaceholder) {
          if (reserve) {
            return this._adoptWorker(existingPlaceholder, normalized, scopeKey, { reserve: true });
          }
          this._touchIdleTimer(existingPlaceholder);
          return existingPlaceholder;
        }
      }

      await this._ensureRuntimeFiles();
      const evicted = await this._evictIfNeeded(scopeKey, { allowBusyEviction });
      if (!evicted && !allowBusyEviction) return null;
      if (this.disposed) throw new Error('HeliumWorkerPool has been disposed');

      const args = this._buildSpawnArgs();
      const child = this.spawnImpl(this.agyBin, args, {
        cwd: this.workdirPath,
        env: this._buildChildEnv(normalized),
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let resolveExit;
      const exitPromise = new Promise((r) => { resolveExit = r; });

      const worker = {
        id: randomUUID(),
        scope: normalized,
        scopeKey,
        child,
        cliConversationId: null,
        promptedCliConversationId: null,
        everUsed: false,
        reserved: Boolean(reserve),
        turns: 0,
        busy: false,
        closed: false,
        toolKilled: false,
        lastUsedAt: Date.now(),
        idleTimer: null,
        stdoutBuf: '',
        stderrBuf: '',
        pending: null, // { resolve, reject, textDeltas, stepUsage, startedAt, timer }
        lastCumulativeUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
        queue: Promise.resolve(),
        initSeen: false,
        exitPromise,
        resolveExit,
      };

      this.stats.spawns++;
      this.workers.set(scopeKey, worker);
      this._liveWorkers.add(worker);
      try {
        this._wireChild(worker);
        this._touchIdleTimer(worker);
      } catch (err) {
        worker.closed = true;
        worker.reserved = false;
        if (this.workers.get(scopeKey) === worker) this.workers.delete(scopeKey);
        this._liveWorkers.delete(worker);
        this._notifyCapacityWaiters();
        try { child.kill?.('SIGKILL'); } catch {}
        throw err;
      }
      return worker;
    });
  }

  _touchIdleTimer(worker) {
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    if (worker.closed || this.idleTimeoutMs <= 0) return;
    worker.idleTimer = setTimeout(() => {
      if (!worker.closed && !worker.busy && !worker.reserved) {
        this._retireWorker(worker, 'idle_timeout').catch(() => {});
      }
    }, this.idleTimeoutMs);
    worker.idleTimer.unref?.();
  }

  _wireChild(worker) {
    const { child } = worker;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    child.stdout?.on('data', (chunk) => {
      worker.stdoutBuf += chunk;
      let nl;
      while ((nl = worker.stdoutBuf.indexOf('\n')) !== -1) {
        const line = worker.stdoutBuf.slice(0, nl).trim();
        worker.stdoutBuf = worker.stdoutBuf.slice(nl + 1);
        if (line) this._handleStdoutLine(worker, line);
      }
    });

    child.stderr?.on('data', (chunk) => {
      worker.stderrBuf = (worker.stderrBuf + chunk).slice(-2048);
      if (worker.pending && SOFT_DENY_STDERR_RE.test(chunk)) {
        this._triggerToolKill(worker, 'stderr_soft_deny');
      }
    });

    child.on('error', (err) => {
      worker.closed = true;
      worker.reserved = false;
      this._liveWorkers.delete(worker);
      worker.resolveExit();
      if (this.workers.get(worker.scopeKey) === worker) {
        this.workers.delete(worker.scopeKey);
      }
      this._notifyCapacityWaiters();
      if (worker.idleTimer) clearTimeout(worker.idleTimer);
      if (worker.pending) {
        const p = worker.pending;
        worker.pending = null;
        clearTimeout(p.timer);
        p.reject(err);
      }
    });

    child.on('exit', (code, signal) => {
      worker.closed = true;
      worker.reserved = false;
      this._liveWorkers.delete(worker);
      if (worker.cliConversationId) {
        const cleanupTask = this._cleanupCliSession(worker.cliConversationId).catch(() => {});
        this._cleanupPromises.add(cleanupTask);
        cleanupTask.finally(() => this._cleanupPromises.delete(cleanupTask));
      }
      worker.resolveExit();
      if (this.workers.get(worker.scopeKey) === worker) {
        this.workers.delete(worker.scopeKey);
      }
      this._notifyCapacityWaiters();
      if (worker.idleTimer) clearTimeout(worker.idleTimer);
      if (worker.pending) {
        const p = worker.pending;
        worker.pending = null;
        clearTimeout(p.timer);
        if (worker.toolKilled) {
          p.resolve({
            rawText: 'NONE',
            toolKilled: true,
            killedReason: worker.killedReason || 'tool_step_detected',
            provider: 'agy',
            model: this.model,
            latencyMs: Math.round(performance.now() - p.startedAt),
            usage: null,
            cliConversationId: worker.cliConversationId,
          });
        } else {
          p.reject(new Error(`agy worker exited prematurely (code=${code}, signal=${signal})`));
        }
      }
    });
  }

  _recordCliConversationId(worker, cid) {
    if (!cid || typeof cid !== 'string' || worker.cliConversationId === cid) return;
    if (worker.cliConversationId && worker.cliConversationId !== cid) {
      // Session identity rotated inside child CLI: next turn must re-send full system prompt
      worker.promptedCliConversationId = null;
    }
    worker.cliConversationId = cid;
    this.journal.record({
      cliConversationId: cid,
      workerId: worker.id,
      scopeHash: worker.scopeKey,
      pid: worker.child.pid ?? null,
      state: 'active',
    }).catch(() => {});
  }

  _triggerToolKill(worker, reason) {
    if (worker.toolKilled) return;
    worker.toolKilled = true;
    worker.killedReason = reason;
    worker.closed = true;
    worker.reserved = false;
    this.stats.toolKills++;
    if (this.workers.get(worker.scopeKey) === worker) {
      this.workers.delete(worker.scopeKey);
    }
    this._notifyCapacityWaiters();
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    try {
      worker.child.kill('SIGKILL');
    } catch {
      // Child already exited
    }
    if (worker.pending) {
      const p = worker.pending;
      worker.pending = null;
      clearTimeout(p.timer);
      p.resolve({
        rawText: 'NONE',
        toolKilled: true,
        killedReason: reason,
        provider: 'agy',
        model: this.model,
        latencyMs: Math.round(performance.now() - p.startedAt),
        usage: null,
        cliConversationId: worker.cliConversationId,
      });
    }
  }

  _handleStdoutLine(worker, line) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      return;
    }
    if (!evt || typeof evt !== 'object') return;

    const topCid = evt.conversation_id || evt.result?.conversation_id || evt.step_update?.conversation_id;
    if (topCid) this._recordCliConversationId(worker, topCid);

    if (evt.event === 'init') {
      worker.initSeen = true;
      const permMode = evt.init?.permission_mode;
      if (!permMode || String(permMode).toLowerCase() !== 'strict') {
        this._triggerToolKill(worker, `unsafe_permission_mode:${permMode ?? 'missing'}`);
      }
      return;
    }

    if (evt.event === 'step_update') {
      const su = evt.step_update ?? evt;
      if (isToolStep(su)) {
        const detail = su.tool_name || su.tool_info?.name || su.step_type || 'tool_step';
        this._triggerToolKill(worker, `tool_step:${detail}`);
        return;
      }
      if (worker.pending && typeof su.text_delta === 'string') {
        worker.pending.textDeltas.push(su.text_delta);
      }
      if (worker.pending && su.step_type === 'agent_response' && su.state === 'DONE' && su.usage) {
        const suUsage = su.usage;
        const inputTokens = suUsage.input_tokens ?? 0;
        const cacheReadTokens = suUsage.cache_read_tokens ?? 0;
        const denom = inputTokens + cacheReadTokens;
        worker.pending.stepUsage = {
          inputTokens,
          outputTokens: suUsage.output_tokens ?? 0,
          thinkingTokens: suUsage.thinking_tokens ?? 0,
          cacheReadTokens,
          totalTokens: suUsage.total_tokens ?? (inputTokens + (suUsage.output_tokens ?? 0)),
          cacheHitRatio: denom > 0 ? cacheReadTokens / denom : 0,
        };
      }
      return;
    }

    if (evt.event === 'result') {
      const res = evt.result ?? evt;
      if (!worker.pending) return;
      const status = String(res.status ?? 'SUCCESS').toUpperCase();
      if (status !== 'SUCCESS') {
        const p = worker.pending;
        worker.pending = null;
        clearTimeout(p.timer);
        p.reject(new Error(res.error || `agy turn failed with status ${status}`));
        return;
      }
      if (!worker.initSeen) {
        this._triggerToolKill(worker, 'missing_init');
        return;
      }
      const p = worker.pending;
      worker.pending = null;
      clearTimeout(p.timer);
      const latencyMs = Math.round(performance.now() - p.startedAt);
      const rawText = typeof res.response === 'string' && res.response.length > 0
        ? res.response
        : p.textDeltas.join('');
      const u = res.usage ?? {};
      const cumulative = {
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        thinkingTokens: u.thinking_tokens ?? 0,
        cacheReadTokens: u.cache_read_tokens ?? 0,
        totalTokens: u.total_tokens ?? 0,
      };
      const prev = worker.lastCumulativeUsage;
      const deltaInput = Math.max(0, cumulative.inputTokens - prev.inputTokens);
      const deltaCache = Math.max(0, cumulative.cacheReadTokens - prev.cacheReadTokens);
      const deltaDenom = deltaInput + deltaCache;
      const fallbackTurnUsage = {
        inputTokens: deltaInput,
        outputTokens: Math.max(0, cumulative.outputTokens - prev.outputTokens),
        thinkingTokens: Math.max(0, cumulative.thinkingTokens - prev.thinkingTokens),
        cacheReadTokens: deltaCache,
        totalTokens: Math.max(0, cumulative.totalTokens - prev.totalTokens),
        cacheHitRatio: deltaDenom > 0 ? deltaCache / deltaDenom : 0,
      };
      worker.lastCumulativeUsage = cumulative;
      p.resolve({
        rawText,
        toolKilled: false,
        killedReason: null,
        provider: 'agy',
        model: this.model,
        latencyMs,
        usage: p.stepUsage ?? fallbackTurnUsage,
        cumulativeUsage: cumulative,
        cliConversationId: worker.cliConversationId,
      });
    }
  }

  async _sendTurn(worker, promptText, { signal, expectedScope = null } = {}) {
    if (worker.closed || worker.child.exitCode !== null) {
      throw new Error('Worker is closed');
    }
    if (expectedScope && !this._sameScope(worker.scope, expectedScope)) {
      this.stats.scopeCollisionsBlocked++;
      throw new Error('Scope mismatch guard tripped before write');
    }
    const payload = JSON.stringify({ event: 'user', message: { content: promptText } }) + '\n';
    const startedAt = performance.now();

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('Aborted'));
        return;
      }

      const cleanupAbort = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };

      const finishResolve = (val) => {
        cleanupAbort();
        resolve(val);
      };
      const finishReject = (err) => {
        cleanupAbort();
        reject(err);
      };

      const timeoutMs = worker.turns === 0 ? this.coldTurnTimeoutMs : this.turnTimeoutMs;
      const timer = setTimeout(() => {
        if (worker.pending) {
          worker.pending = null;
          this._retireWorker(worker, 'turn_timeout', true).catch(() => {});
          finishReject(new Error('agy turn timed out'));
        }
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        if (worker.pending) {
          worker.pending = null;
          clearTimeout(timer);
          // Retire worker on mid-turn cancel so stream protocol stays synchronized
          this._retireWorker(worker, 'aborted', true).catch(() => {});
          finishReject(signal.reason ?? new Error('Aborted'));
        }
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      worker.pending = {
        resolve: finishResolve,
        reject: finishReject,
        textDeltas: [],
        stepUsage: null,
        startedAt,
        timer,
      };

      // Permanently lock worker to its bound scope before a single byte touches stdin
      worker.everUsed = true;
      try {
        worker.child.stdin.write(payload, 'utf8');
      } catch (err) {
        worker.pending = null;
        clearTimeout(timer);
        finishReject(err);
      }
    });
  }

  async predict(scope, request, { signal } = {}) {
    if (this.disposed) throw new Error('HeliumWorkerPool has been disposed');
    if (signal?.aborted) throw (signal.reason ?? new Error('Aborted'));
    const normalized = normalizeScope(scope);
    const scopeKey = createScopeKey(normalized);

    const run = async () => {
      if (this.disposed) throw new Error('HeliumWorkerPool has been disposed');
      if (signal?.aborted) throw (signal.reason ?? new Error('Aborted'));

      let worker = null;
      while (!worker) {
        if (this.disposed) throw new Error('HeliumWorkerPool has been disposed');
        if (signal?.aborted) throw (signal.reason ?? new Error('Aborted'));
        const epochBefore = this._capacityEpoch;
        worker = await this._getOrSpawnWorker(normalized, {
          allowAdoptAnyUntouched: true,
          allowBusyEviction: false,
          reserve: true,
        });
        if (!worker) {
          if (this._capacityEpoch !== epochBefore) continue;
          this.stats.busyWaits++;
          await this._waitForCapacity(signal);
        }
      }

      worker.busy = true;
      worker.lastUsedAt = Date.now();
      try {
        const needsFullPrompt =
          worker.turns === 0 ||
          !worker.initSeen ||
          Boolean(worker.cliConversationId && worker.promptedCliConversationId !== worker.cliConversationId);
        const promptText = needsFullPrompt ? request.fullPrompt : (request.userPrompt || request.fullPrompt);
        if (worker.turns === 0) this.stats.coldTurns++;
        else this.stats.warmTurns++;
        const result = await this._sendTurn(worker, promptText, { signal, expectedScope: normalized });
        worker.turns++;
        if (needsFullPrompt && worker.cliConversationId) {
          worker.promptedCliConversationId = worker.cliConversationId;
        }
        this.stats.turns++;
        worker.lastUsedAt = Date.now();
        if (!worker.closed && worker.turns >= this.maxTurnsPerWorker) {
          this._retireWorkerInBackground(worker, 'max_turns', false);
        } else {
          this._touchIdleTimer(worker);
        }
        return result;
      } catch (err) {
        this._retireWorkerInBackground(worker, 'turn_error', true);
        throw err;
      } finally {
        worker.busy = false;
        worker.reserved = false;
        this._notifyCapacityWaiters();
      }
    };

    const prev = this._scopeQueues.get(scopeKey) || Promise.resolve();
    const next = prev.then(run, run);
    const tail = next.catch(() => {});
    this._scopeQueues.set(scopeKey, tail);
    tail.finally(() => {
      if (this._scopeQueues.get(scopeKey) === tail) {
        this._scopeQueues.delete(scopeKey);
      }
    });
    return next;
  }

  async primeStandby(scope = {}) {
    if (this.disposed) return { primed: false, reason: 'disposed' };
    const normalized = normalizeScope({ ...scope, conversationId: '__standby__' });
    return this._withAllocLock(async () => {
      if (this.disposed) return { primed: false, reason: 'disposed' };
      // Never evict an active conversation worker to make room for standby
      if (this.workers.size >= this.maxWorkers) return { primed: false, reason: 'at_capacity' };
      const existingUntouched = this._findAdoptableWorker(normalized, { placeholdersOnly: true });
      if (existingUntouched) {
        this._touchIdleTimer(existingUntouched);
        return { primed: false, alreadyReady: true, workerId: existingUntouched.id };
      }
      await this._ensureRuntimeFiles();
      if (this.disposed || this.workers.size >= this.maxWorkers) return { primed: false, reason: 'at_capacity' };
      const scopeKey = createScopeKey(normalized);
      const args = this._buildSpawnArgs();
      const child = this.spawnImpl(this.agyBin, args, {
        cwd: this.workdirPath,
        env: this._buildChildEnv(normalized),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let resolveExit;
      const exitPromise = new Promise((r) => { resolveExit = r; });
      const worker = {
        id: randomUUID(),
        scope: normalized,
        scopeKey,
        child,
        cliConversationId: null,
        promptedCliConversationId: null,
        everUsed: false,
        reserved: false,
        turns: 0,
        busy: false,
        closed: false,
        toolKilled: false,
        lastUsedAt: Date.now(),
        idleTimer: null,
        stdoutBuf: '',
        stderrBuf: '',
        pending: null,
        lastCumulativeUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
        queue: Promise.resolve(),
        initSeen: false,
        exitPromise,
        resolveExit,
      };
      this.stats.spawns++;
      this.workers.set(scopeKey, worker);
      this._liveWorkers.add(worker);
      try {
        this._wireChild(worker);
        this._touchIdleTimer(worker);
      } catch (err) {
        worker.closed = true;
        if (this.workers.get(scopeKey) === worker) this.workers.delete(scopeKey);
        this._liveWorkers.delete(worker);
        this._notifyCapacityWaiters();
        try { child.kill?.('SIGKILL'); } catch {}
        throw err;
      }
      return { primed: true, alreadyReady: false, workerId: worker.id };
    });
  }

  async prewarm(scope) {
    // Per verified agy v1.6.4 behavior: spawning with open stdin boots the CLI &
    // embedded language server asynchronously (~1.8s) with zero LLM tokens spent.
    const normalized = normalizeScope(scope);
    const scopeKey = createScopeKey(normalized);
    const existing = this.workers.get(scopeKey);
    if (existing && !existing.closed && existing.child.exitCode === null) {
      this._touchIdleTimer(existing);
      return { warmed: false, alreadyWarm: true, scopeKey, workerId: existing.id };
    }
    const worker = await this._getOrSpawnWorker(normalized, { allowAdoptAnyUntouched: false, allowBusyEviction: false });
    if (!worker) {
      return { warmed: false, alreadyWarm: false, skippedBusyAtCapacity: true, scopeKey, workerId: null };
    }
    return { warmed: true, alreadyWarm: false, scopeKey, workerId: worker.id };
  }

  async _retireWorker(worker, reason, forceKill = false) {
    if (!worker) return;
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    if (this.workers.get(worker.scopeKey) === worker) {
      this.workers.delete(worker.scopeKey);
    }
    const cid = worker.cliConversationId;
    if (!worker.closed) {
      worker.closed = true;
      if (cid) {
        await this.journal.markState(cid, 'pending_cleanup').catch(() => {});
      }
      if (worker.child.exitCode === null) {
        const killTimer = setTimeout(() => {
          try {
            worker.child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, forceKill ? 50 : 1200);
        killTimer.unref?.();
        try {
          if (forceKill) {
            worker.child.kill('SIGKILL');
          } else {
            worker.child.stdin?.end();
          }
        } catch {
          try {
            worker.child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        await worker.exitPromise;
        clearTimeout(killTimer);
      }
    } else if (worker.child.exitCode === null) {
      await worker.exitPromise;
    }

    if (cid) {
      await this._cleanupCliSession(cid);
    }
  }

  async _cleanupCliSession(cliConversationId, journalFilePath = null) {
    if (!cliConversationId) return false;
    const inflight = this._cleanups.get(cliConversationId);
    if (inflight) return inflight;

    const task = (async () => {
      try {
        const owned = await this.journal.hasOwnedSession(cliConversationId);
        if (!owned) {
          return false; // Never touch unowned sessions
        }
        const args = this.cleanupArgsBuilder(cliConversationId);
        await this.execFileImpl(this.agyBin, args, {
          cwd: this.workdirPath,
          timeout: 10000,
          env: {
            PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
            HOME: process.env.HOME || homedir(),
            AGY_GHOST_WORKER: '1',
          },
        });
        await this.journal.remove(cliConversationId, journalFilePath);
        this.stats.cleanupsOk++;
        return true;
      } catch (err) {
        const errOut = `${err?.stderr ?? ''} ${err?.message ?? ''}`;
        if (/not found/i.test(errOut)) {
          await this.journal.remove(cliConversationId, journalFilePath);
          this.stats.cleanupsOk++;
          return true;
        }
        if (!journalFilePath || journalFilePath === this.journal.filePath) {
          await this.journal.markState(cliConversationId, 'pending_cleanup').catch(() => {});
        }
        this.stats.cleanupsFailed++;
        return false;
      } finally {
        this._cleanups.delete(cliConversationId);
      }
    })();

    this._cleanups.set(cliConversationId, task);
    return task;
  }

  async reapOrphanedSessions() {
    await this._ensureRuntimeFiles();
    const journals = await this.journal.readAllOrphanJournals();
    const activeIds = new Set([...this.workers.values()].map((w) => w.cliConversationId).filter(Boolean));
    let checked = 0;
    let cleaned = 0;
    for (const j of journals) {
      for (const entry of j.entries) {
        checked++;
        if (activeIds.has(entry.cliConversationId)) continue;
        if (entry.state === 'active' && isPidAlive(entry.pid)) continue;
        const ok = await this._cleanupCliSession(entry.cliConversationId, j.filePath);
        if (ok) cleaned++;
      }
    }
    await this.journal.pruneDeadEmptyJournals().catch(() => {});
    return { checked, cleaned };
  }

  async retireIdleWorkers(reason = 'wake_reset') {
    const idle = [...this.workers.values()].filter((w) => !w.busy && !w.reserved && !w.closed);
    await Promise.allSettled(idle.map((w) => this._retireWorker(w, reason, false)));
    return idle.length;
  }

  getActiveWorkers() {
    return [...this.workers.values()].map((w) => ({
      workerId: w.id,
      scopeKey: w.scopeKey,
      scope: { ...w.scope },
      turns: w.turns,
      busy: w.busy,
      reserved: w.reserved,
      cliConversationId: w.cliConversationId,
    }));
  }

  async dispose() {
    this.disposed = true;
    this._notifyCapacityWaiters();
    const all = new Set([...this.workers.values(), ...this._liveWorkers]);
    await Promise.all([...all].map((w) => this._retireWorker(w, 'dispose', false)));
    await Promise.all([...this._retirePromises]);
    await Promise.all([...this._cleanupPromises]);
    await this.reapOrphanedSessions().catch(() => {});
  }
}
