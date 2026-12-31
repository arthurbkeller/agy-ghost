// SPDX-License-Identifier: Apache-2.0
// HeliumPredictorEngine facade: per-conversation turn cache, in-flight
// cancellation/dedup, speculative prewarm, and clean resource disposal.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_MODEL,
  PROMPT_VERSION,
  SAFE_CATALOG,
  SAFETY_PROFILES,
  buildPredictionRequest,
  isConfirmationTrap,
  isProjectedTailV1,
  projectTailV1,
  validateCandidates,
  validateSuggestion,
} from '../core/index.mjs';
import { DEFAULT_GEMINI_API_MODEL, GeminiApiProvider } from './gemini-api.mjs';
import {
  DEFAULT_COLD_TURN_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_TURNS_PER_WORKER,
  DEFAULT_MAX_WORKERS,
  DEFAULT_STATE_DIR,
  DEFAULT_TURN_TIMEOUT_MS,
  DENY_ALL_SETTINGS,
  HeliumWorkerPool,
  OwnershipJournal,
  createScopeKey,
  normalizeScope,
  resolveAgyBinary,
} from './helium-pool.mjs';
import {
  parseTranscriptLines,
  readTranscriptTail,
  resolveDesktopTranscriptPath,
} from './transcript.mjs';

export {
  DEFAULT_MODEL,
  PROMPT_VERSION,
  SAFE_CATALOG,
  SAFETY_PROFILES,
  buildPredictionRequest,
  isConfirmationTrap,
  isProjectedTailV1,
  projectTailV1,
  validateCandidates,
  validateSuggestion,
  DEFAULT_GEMINI_API_MODEL,
  GeminiApiProvider,
  DEFAULT_COLD_TURN_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_TURNS_PER_WORKER,
  DEFAULT_MAX_WORKERS,
  DEFAULT_STATE_DIR,
  DEFAULT_TURN_TIMEOUT_MS,
  DENY_ALL_SETTINGS,
  HeliumWorkerPool,
  OwnershipJournal,
  createScopeKey,
  normalizeScope,
  resolveAgyBinary,
  parseTranscriptLines,
  readTranscriptTail,
  resolveDesktopTranscriptPath,
};

const DEFAULT_CACHE_TTL_MS = 15000;
const DEFAULT_CACHE_MAX_ENTRIES = 64;

function hashObject(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

export class HeliumPredictorEngine {
  constructor(options = {}) {
    this.providerName = options.provider ?? 'agy';
    this.safetyProfile = options.safetyProfile ?? options.profile ?? SAFETY_PROFILES.CONSTRAINED_OPEN;
    if (
      this.safetyProfile !== SAFETY_PROFILES.CONSTRAINED_OPEN &&
      this.safetyProfile !== SAFETY_PROFILES.STRICT_CATALOG
    ) {
      throw new Error(`Unsupported safetyProfile: ${this.safetyProfile}`);
    }

    this.policyVersion = options.policyVersion ?? `${PROMPT_VERSION}:${this.safetyProfile}`;
    this.model = options.model ?? (this.providerName === 'gemini-api' ? DEFAULT_GEMINI_API_MODEL : DEFAULT_MODEL);
    this.stateDir = options.stateDir ?? DEFAULT_STATE_DIR;
    this.voiceProfileOverride = typeof options.voiceProfile === 'string' ? options.voiceProfile : null;
    this._voiceCache = { mtimeMs: -1, text: '' };
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.cacheMaxEntries = options.cacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;

    if (options.backend) {
      this.backend = options.backend;
    } else if (this.providerName === 'gemini-api') {
      const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY ?? '';
      if (!apiKey.trim()) {
        throw new Error('provider="gemini-api" requires explicit GEMINI_API_KEY');
      }
      this.backend = new GeminiApiProvider({
        apiKey,
        model: this.model,
        thinkingLevel: options.thinkingLevel ?? 'minimal',
        baseUrl: options.baseUrl,
        timeoutMs: options.turnTimeoutMs ?? 4500,
        fetchImpl: options.fetchImpl,
      });
    } else if (this.providerName === 'agy') {
      this.backend = new HeliumWorkerPool({
        agyBin: options.agyBin,
        model: this.model,
        effort: options.effort ?? null,
        stateDir: options.stateDir,
        maxWorkers: options.maxWorkers ?? DEFAULT_MAX_WORKERS,
        maxTurnsPerWorker: options.maxTurnsPerWorker ?? DEFAULT_MAX_TURNS_PER_WORKER,
        idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
        turnTimeoutMs: options.turnTimeoutMs,
        coldTurnTimeoutMs: options.coldTurnTimeoutMs,
        settingsObject: options.settingsObject,
        extraArgs: options.extraArgs,
        cleanupArgsBuilder: options.cleanupArgsBuilder,
        spawnImpl: options.spawnImpl,
        execFileImpl: options.execFileImpl,
      });
    } else {
      throw new Error(`Unsupported provider: ${this.providerName}`);
    }

    this._cache = new Map(); // cacheKey -> { expiresAt, result }
    this._inFlight = new Map(); // scopeKey -> physical job
    this._drainingJobs = new Map(); // cacheKey -> soft-canceled agy job still settling into cache
    this._drainingControllers = new Set(); // active backend AbortControllers so dispose() cleans up all turns
    this._pendingJobPromises = new Set(); // physical job promises awaited cleanly during dispose()
    this._jobSeq = 0;
    this._stats = {
      cacheHits: 0,
      cacheMisses: 0,
      deduped: 0,
      drainingReattached: 0,
      canceled: 0,
      backendAttempts: 0,
      backendOk: 0,
      backendNone: 0,
      backendErrors: 0,
      backendTimeouts: 0,
      backendCanceled: 0,
    };
    this._disposed = false;
  }

  _loadVoiceProfile() {
    if (this.voiceProfileOverride !== null) return this.voiceProfileOverride;
    const voicePath = path.join(this.stateDir, 'voice.txt');
    let fd = null;
    try {
      fd = fs.openSync(voicePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size <= 0 || st.size > 4096) return '';
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return '';
      if (this._voiceCache.mtimeMs === st.mtimeMs) return this._voiceCache.text;
      const buf = Buffer.alloc(st.size);
      const n = fs.readSync(fd, buf, 0, st.size, 0);
      const text = buf.subarray(0, n).toString('utf8').trim().slice(0, 600);
      this._voiceCache = { mtimeMs: st.mtimeMs, text };
      return text;
    } catch {
      return '';
    } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch {}
    }
  }

  setSafetyProfile(profile) {
    if (profile !== SAFETY_PROFILES.CONSTRAINED_OPEN && profile !== SAFETY_PROFILES.STRICT_CATALOG) {
      throw new Error(`Unsupported safetyProfile: ${profile}`);
    }
    this.safetyProfile = profile;
    this.policyVersion = `${PROMPT_VERSION}:${profile}`;
    this._cache.clear();
  }

  _scopeFrom(params = {}) {
    return normalizeScope({
      account: params.account ?? 'default',
      workspace: params.workspace ?? '',
      conversationId: params.conversationId,
      policyVersion: params.policyVersion ?? `${PROMPT_VERSION}:${params.profile ?? this.safetyProfile}`,
    });
  }

  _cacheGet(key) {
    const entry = this._cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this._cache.delete(key);
      return null;
    }
    // Refresh LRU order
    this._cache.delete(key);
    this._cache.set(key, entry);
    return entry.result;
  }

  _cacheSet(key, result) {
    if (this._cache.has(key)) this._cache.delete(key);
    this._cache.set(key, { expiresAt: Date.now() + this.cacheTtlMs, result });
    while (this._cache.size > this.cacheMaxEntries) {
      const oldest = this._cache.keys().next().value;
      this._cache.delete(oldest);
    }
  }

  async prewarm(scope) {
    if (this._disposed) return { warmed: false, disposed: true };
    const normalized = this._scopeFrom(scope);
    if (typeof this.backend.prewarm !== 'function') {
      return { warmed: false };
    }
    return this.backend.prewarm(normalized);
  }

  async primeStandby(scope = {}) {
    if (this._disposed) return { primed: false, disposed: true };
    if (typeof this.backend.primeStandby !== 'function') {
      return { primed: false };
    }
    const normalized = this._scopeFrom({ ...scope, conversationId: '__standby__' });
    return this.backend.primeStandby(normalized);
  }

  _canceledPayload(profile = this.safetyProfile, reason = 'canceled') {
    return {
      ok: false,
      suggestion: null,
      candidates: [],
      value: 'NONE',
      status: 'canceled',
      reason,
      cached: false,
      latencyMs: 0,
      provider: this.providerName,
      model: this.model,
      profile,
      usage: null,
      toolKilled: false,
    };
  }

  _normalizeDismissed(dismissed) {
    if (!dismissed) return null;
    if (Array.isArray(dismissed)) return dismissed.length > 0 ? [...dismissed] : null;
    if (typeof dismissed === 'string') return null;
    if (typeof dismissed[Symbol.iterator] === 'function') {
      const list = [...dismissed];
      return list.length > 0 ? list : null;
    }
    return null;
  }

  _cloneResult(baseResult) {
    if (!baseResult || typeof baseResult !== 'object') return baseResult;
    return {
      ...baseResult,
      candidates: Array.isArray(baseResult.candidates) ? [...baseResult.candidates] : [],
      usage: baseResult.usage && typeof baseResult.usage === 'object' ? { ...baseResult.usage } : baseResult.usage ?? null,
    };
  }

  _applyDismissed(baseResult, dismissed, { profile, tail, catalog } = {}) {
    const cloned = this._cloneResult(baseResult);
    if (!cloned || !cloned.ok) return cloned;
    const dismissedList = this._normalizeDismissed(dismissed);
    if (!dismissedList) return cloned;
    const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
    const dismissedNorm = new Set(dismissedList.map(norm).filter(Boolean));
    const poolList =
      cloned.candidates.length > 0
        ? cloned.candidates
        : cloned.suggestion
          ? [cloned.suggestion]
          : [];
    const surviving = [];
    for (const cand of poolList) {
      if (dismissedNorm.has(norm(cand))) continue;
      const recheck = validateSuggestion(cand, {
        profile,
        tail,
        dismissed: dismissedList,
        catalog,
      });
      if (recheck.ok) surviving.push(recheck.suggestion);
    }
    if (surviving.length === 0) {
      return {
        ...cloned,
        ok: false,
        suggestion: null,
        candidates: [],
        value: 'NONE',
        status: 'none',
        reason: 'dismissed',
      };
    }
    return {
      ...cloned,
      ok: true,
      suggestion: surviving[0],
      candidates: surviving,
      value: surviving[0],
      status: 'ok',
    };
  }

  _trackDrainingJob(job) {
    if (!job || job.settled || job.hardCanceled) return;
    if (this._drainingJobs.has(job.cacheKey)) this._drainingJobs.delete(job.cacheKey);
    this._drainingJobs.set(job.cacheKey, job);
    while (this._drainingJobs.size > 32) {
      const oldestKey = this._drainingJobs.keys().next().value;
      const oldest = this._drainingJobs.get(oldestKey);
      this._drainingJobs.delete(oldestKey);
      if (oldest && !oldest.settled && oldest.subscribers.size === 0) {
        oldest.hardCanceled = true;
        if (!oldest.backendController.signal.aborted) {
          oldest.backendController.abort(new Error('Draining queue limit exceeded'));
        }
      }
    }
  }

  _releaseJobSubscribers(job, reason, { hard = false, countStat = true } = {}) {
    if (!job) return;
    if (this._inFlight.get(job.scopeKey) === job) {
      this._inFlight.delete(job.scopeKey);
    }
    const activeSubs = [...job.subscribers];
    for (const sub of activeSubs) {
      sub.cancel(reason);
    }
    // Keep persistent agy workers warm on routine UI cancel so the in-flight turn
    // can be reattached on immediate retry or settle cleanly into cache.
    const shouldAbortBackend = hard || this.providerName !== 'agy';
    if (shouldAbortBackend) {
      job.hardCanceled = true;
      if (this._drainingJobs.get(job.cacheKey) === job) {
        this._drainingJobs.delete(job.cacheKey);
      }
      if (!job.backendController.signal.aborted) {
        job.backendController.abort(reason);
      }
    } else if (!job.settled) {
      this._trackDrainingJob(job);
    }
    if (countStat) this._stats.canceled++;
  }

  cancel(conversationIdOrScope, options = {}) {
    if (!conversationIdOrScope) return 0;
    const hard = Boolean(options?.hard);
    let canceled = 0;
    if (typeof conversationIdOrScope === 'string') {
      for (const [, job] of [...this._inFlight.entries()]) {
        if (job.conversationId === conversationIdOrScope) {
          this._releaseJobSubscribers(job, new Error('Canceled'), { hard });
          canceled++;
        }
      }
      if (hard) {
        for (const [, job] of [...this._drainingJobs.entries()]) {
          if (job.conversationId === conversationIdOrScope) {
            this._releaseJobSubscribers(job, new Error('Canceled'), { hard: true, countStat: false });
          }
        }
      }
      return canceled;
    }
    const scopeKey = createScopeKey(this._scopeFrom(conversationIdOrScope));
    const job = this._inFlight.get(scopeKey);
    if (job) {
      this._releaseJobSubscribers(job, new Error('Canceled'), { hard });
      canceled++;
    }
    if (hard) {
      for (const [, draining] of [...this._drainingJobs.entries()]) {
        if (draining.scopeKey === scopeKey) {
          this._releaseJobSubscribers(draining, new Error('Canceled'), { hard: true, countStat: false });
        }
      }
    }
    return canceled;
  }

  async predict(params = {}) {
    const profile = params.profile ?? this.safetyProfile;
    if (this._disposed) {
      return this._canceledPayload(profile, 'disposed');
    }
    if (params.signal?.aborted) {
      return this._canceledPayload(profile, 'canceled');
    }

    const startedAt = performance.now();
    const scope = this._scopeFrom({ ...params, profile });
    const scopeKey = createScopeKey(scope);

    let tail;
    let inProgress = false;
    if (params.turns) {
      tail = isProjectedTailV1(params.turns)
        ? params.turns
        : projectTailV1(params.turns, {
            openingGoal: params.openingGoal,
            projectName: params.projectName,
          });
    } else if (params.transcriptPath) {
      const read = await readTranscriptTail(params.transcriptPath);
      if (this._disposed) return this._canceledPayload(profile, 'disposed');
      if (params.signal?.aborted) return this._canceledPayload(profile, 'canceled');
      tail = read.tail;
      inProgress = read.inProgress;
    } else {
      tail = projectTailV1([]);
    }

    if (inProgress) {
      return {
        ok: false,
        suggestion: null,
        candidates: [],
        value: 'NONE',
        status: 'none',
        reason: 'turn_in_progress',
        cached: false,
        latencyMs: Math.round(performance.now() - startedAt),
        provider: this.providerName,
        model: this.model,
        profile,
        usage: null,
        toolKilled: false,
      };
    }

    const voiceProfile = params.voiceProfile ?? this._loadVoiceProfile();
    const request = buildPredictionRequest(tail, {
      profile,
      model: this.model,
      catalog: params.catalog,
      openingGoal: params.openingGoal,
      projectName: params.projectName,
      voiceProfile,
    });

    if (!request.eligible) {
      return {
        ok: false,
        suggestion: null,
        candidates: [],
        value: 'NONE',
        status: 'none',
        reason: 'ineligible_turn',
        cached: false,
        latencyMs: Math.round(performance.now() - startedAt),
        provider: this.providerName,
        model: this.model,
        profile,
        usage: null,
        toolKilled: false,
      };
    }

    if (isConfirmationTrap(request.tail.lastAssistant)) {
      return {
        ok: false,
        suggestion: null,
        candidates: [],
        value: 'NONE',
        status: 'none',
        reason: 'confirmation_trap',
        cached: false,
        latencyMs: Math.round(performance.now() - startedAt),
        provider: this.providerName,
        model: this.model,
        profile,
        usage: null,
        toolKilled: false,
      };
    }

    // Derive canonical digest from effective rendered prompt + tail turns so
    // pre-projected TailV1 metadata overrides (openingGoal, projectName) never collide.
    const tailDigest = hashObject({
      turns: request.tail.turns,
      userPrompt: request.userPrompt,
      systemPrompt: request.systemPrompt,
    });
    const cacheKey = hashObject({
      scopeKey,
      turnRevision: params.turnRevision ?? tailDigest,
      tailDigest,
      provider: this.providerName,
      model: this.model,
      profile,
      catalog: params.catalog ?? null,
      promptVersion: PROMPT_VERSION,
    });

    const dismissCtx = { profile, tail: request.tail, catalog: params.catalog };
    const normalizedDismissed = this._normalizeDismissed(params.dismissed);
    const cached = this._cacheGet(cacheKey);
    if (cached && !params.bypassCache) {
      this._stats.cacheHits++;
      const filtered = this._applyDismissed(cached, normalizedDismissed, dismissCtx);
      return { ...filtered, cached: true, latencyMs: 0 };
    }
    this._stats.cacheMisses++;

    // 1. Coalesce onto active in-flight job if exact match
    const existing = this._inFlight.get(scopeKey);
    if (existing) {
      if (existing.cacheKey === cacheKey && !existing.hardCanceled && !existing.settled) {
        this._stats.deduped++;
        return this._attachSubscriber(existing, params.signal, normalizedDismissed, dismissCtx);
      }
      this._releaseJobSubscribers(existing, new Error('Superseded by newer turn'));
    }

    // 2. Reattach onto a still-valid soft-canceled draining agy job with exact same cacheKey
    const draining = this._drainingJobs.get(cacheKey);
    if (draining && !draining.settled && !draining.hardCanceled && draining.scopeKey === scopeKey) {
      this._drainingJobs.delete(cacheKey);
      this._inFlight.set(scopeKey, draining);
      this._stats.deduped++;
      this._stats.drainingReattached++;
      return this._attachSubscriber(draining, params.signal, normalizedDismissed, dismissCtx);
    }

    const backendController = new AbortController();
    const job = {
      id: ++this._jobSeq,
      scopeKey,
      conversationId: scope.conversationId,
      cacheKey,
      profile,
      backendController,
      subscribers: new Set(),
      settled: false,
      hardCanceled: false,
      promise: null,
    };

    // Register BEFORE invoking backend.predict() so synchronous backend throws clean up _inFlight cleanly
    this._inFlight.set(scopeKey, job);
    this._drainingControllers.add(backendController);
    this._stats.backendAttempts++;
    job.promise = (async () => {
      try {
        const raw = this.providerName === 'gemini-api'
          ? await this.backend.predict(request, { signal: backendController.signal })
          : await this.backend.predict(scope, request, { signal: backendController.signal });

        if (raw?.toolKilled) {
          this._stats.backendNone++;
          return {
            ok: false,
            suggestion: null,
            candidates: [],
            value: 'NONE',
            status: 'none',
            reason: raw.killedReason || 'tool_killed',
            cached: false,
            latencyMs: raw.latencyMs ?? Math.round(performance.now() - startedAt),
            provider: raw.provider ?? this.providerName,
            model: raw.model ?? this.model,
            profile,
            usage: raw.usage ?? null,
            toolKilled: true,
          };
        }

        // Validate WITHOUT caller-specific dismissed list so cached candidates remain
        // clean and reusable across subscribers with independent dismissed lists.
        const validated = validateCandidates(raw?.rawText ?? '', {
          profile,
          tail: request.tail,
          catalog: params.catalog,
          maxCandidates: profile === SAFETY_PROFILES.STRICT_CATALOG ? 1 : 3,
        });

        const finalResult = {
          ok: validated.ok,
          suggestion: validated.suggestion,
          candidates: validated.candidates,
          value: validated.value,
          status: validated.ok ? 'ok' : 'none',
          reason: validated.reason,
          cached: false,
          latencyMs: raw?.latencyMs ?? Math.round(performance.now() - startedAt),
          provider: raw?.provider ?? this.providerName,
          model: raw?.model ?? this.model,
          profile,
          usage: raw?.usage ?? null,
          toolKilled: false,
        };

        if (validated.ok) this._stats.backendOk++;
        else this._stats.backendNone++;

        if (!this._disposed && !job.hardCanceled) {
          this._cacheSet(cacheKey, this._cloneResult(finalResult));
        }
        return finalResult;
      } catch (err) {
        const isAbort = backendController.signal.aborted || err?.name === 'AbortError';
        const msg = err?.message || 'provider_error';
        if (isAbort) {
          this._stats.backendCanceled++;
        } else {
          this._stats.backendErrors++;
          if (/\btimed?\s*out|timeout\b/i.test(msg)) this._stats.backendTimeouts++;
        }
        return {
          ok: false,
          suggestion: null,
          candidates: [],
          value: 'NONE',
          status: isAbort ? 'canceled' : 'error',
          reason: isAbort ? 'canceled' : msg,
          cached: false,
          latencyMs: Math.round(performance.now() - startedAt),
          provider: this.providerName,
          model: this.model,
          profile,
          usage: null,
          toolKilled: false,
        };
      } finally {
        job.settled = true;
        this._drainingControllers.delete(backendController);
        if (this._inFlight.get(scopeKey) === job) {
          this._inFlight.delete(scopeKey);
        }
        if (this._drainingJobs.get(cacheKey) === job) {
          this._drainingJobs.delete(cacheKey);
        }
      }
    })();
    this._pendingJobPromises.add(job.promise);
    job.promise.finally(() => {
      this._pendingJobPromises.delete(job.promise);
    });

    return this._attachSubscriber(job, params.signal, normalizedDismissed, dismissCtx);
  }

  _attachSubscriber(job, callerSignal, dismissed, dismissCtx) {
    return new Promise((resolve) => {
      let settled = false;
      const sub = {
        cancel: (reason) => {
          finish(this._canceledPayload(job.profile ?? this.safetyProfile, reason === 'disposed' ? 'disposed' : 'canceled'));
        },
      };
      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
        job.subscribers.delete(sub);
        resolve(res);
      };
      const onCallerAbort = () => {
        finish(this._canceledPayload(job.profile ?? this.safetyProfile, 'canceled'));
        // Only transition the physical job when the LAST active subscriber leaves
        if (job.subscribers.size === 0 && !job.settled) {
          this._releaseJobSubscribers(job, callerSignal?.reason ?? new Error('All subscribers aborted'), {
            hard: false,
          });
        }
      };

      if (callerSignal?.aborted) {
        finish(this._canceledPayload(job.profile ?? this.safetyProfile, 'canceled'));
        return;
      }
      job.subscribers.add(sub);
      if (callerSignal) callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      job.promise.then((res) => {
        try {
          finish(this._applyDismissed(res, dismissed, dismissCtx));
        } catch {
          finish(this._cloneResult(res));
        }
      });
    });
  }

  getStats() {
    return {
      provider: this.providerName,
      model: this.model,
      safetyProfile: this.safetyProfile,
      cacheSize: this._cache.size,
      inFlight: this._inFlight.size,
      draining: this._drainingJobs.size,
      ...this._stats,
      pool: typeof this.backend.getActiveWorkers === 'function'
        ? { activeWorkers: this.backend.getActiveWorkers().length, ...this.backend.stats }
        : null,
    };
  }

  async onWake() {
    if (typeof this.backend.retireIdleWorkers === 'function') {
      return this.backend.retireIdleWorkers('wake_reset');
    }
    return 0;
  }

  async reapOrphanedSessions() {
    if (typeof this.backend.reapOrphanedSessions === 'function') {
      return this.backend.reapOrphanedSessions();
    }
    return { checked: 0, cleaned: 0 };
  }

  async dispose() {
    this._disposed = true;
    const jobs = new Set([...this._inFlight.values(), ...this._drainingJobs.values()]);
    this._inFlight.clear();
    this._drainingJobs.clear();
    for (const job of jobs) {
      job.hardCanceled = true;
      for (const sub of [...job.subscribers]) sub.cancel('disposed');
      if (!job.backendController.signal.aborted) {
        job.backendController.abort(new Error('Engine disposed'));
      }
    }
    for (const ctrl of this._drainingControllers) {
      ctrl.abort(new Error('Engine disposed'));
    }
    this._drainingControllers.clear();
    this._cache.clear();
    if (typeof this.backend.dispose === 'function') {
      await this.backend.dispose();
    }
    if (this._pendingJobPromises.size > 0) {
      await Promise.allSettled([...this._pendingJobPromises]);
    }
  }
}
