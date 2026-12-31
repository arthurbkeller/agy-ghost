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
    this._inFlight = new Map(); // scopeKey -> { cacheKey, uiController, backendController, profile, promise, subscribers }
    this._drainingControllers = new Set(); // active backend AbortControllers so dispose() cleans up soft-canceled turns
    this._stats = { cacheHits: 0, cacheMisses: 0, deduped: 0, canceled: 0 };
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

  _cancelFlight(flight, reason, { hard = false } = {}) {
    if (!flight) return;
    if (this._inFlight.get(flight.scopeKey) === flight) {
      this._inFlight.delete(flight.scopeKey);
    }
    if (!flight.uiController.signal.aborted) {
      flight.uiController.abort(reason);
    }
    // Keep persistent agy workers warm on routine UI cancel so the in-flight turn
    // settles cleanly into cache instead of SIGKILLing a 22k-token warm session.
    const shouldAbortBackend = hard || this.providerName !== 'agy';
    if (shouldAbortBackend && !flight.backendController.signal.aborted) {
      flight.backendController.abort(reason);
    }
    this._stats.canceled++;
  }

  cancel(conversationIdOrScope, options = {}) {
    if (!conversationIdOrScope) return 0;
    const hard = Boolean(options?.hard);
    let canceled = 0;
    if (typeof conversationIdOrScope === 'string') {
      for (const [, flight] of [...this._inFlight.entries()]) {
        if (flight.conversationId === conversationIdOrScope) {
          this._cancelFlight(flight, new Error('Canceled'), { hard });
          canceled++;
        }
      }
      return canceled;
    }
    const scopeKey = createScopeKey(this._scopeFrom(conversationIdOrScope));
    const flight = this._inFlight.get(scopeKey);
    if (flight) {
      this._cancelFlight(flight, new Error('Canceled'), { hard });
      canceled++;
    }
    return canceled;
  }

  async predict(params = {}) {
    if (this._disposed) {
      return {
        ok: false,
        suggestion: null,
        value: 'NONE',
        status: 'canceled',
        reason: 'disposed',
        cached: false,
        latencyMs: 0,
        provider: this.providerName,
        model: this.model,
        profile: params.profile ?? this.safetyProfile,
        usage: null,
        toolKilled: false,
      };
    }

    const startedAt = performance.now();
    const profile = params.profile ?? this.safetyProfile;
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

    const tailDigest = hashObject({
      turns: request.tail.turns,
      openingGoal: request.tail.openingGoal,
      projectName: request.tail.projectName,
      voiceHash: voiceProfile ? hashObject(voiceProfile).slice(0, 12) : '',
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

    const cached = this._cacheGet(cacheKey);
    if (cached && !params.bypassCache) {
      this._stats.cacheHits++;
      // Re-check every cached candidate against caller's dismissed list
      if (cached.ok && params.dismissed) {
        const poolList = Array.isArray(cached.candidates) && cached.candidates.length > 0
          ? cached.candidates
          : cached.suggestion
            ? [cached.suggestion]
            : [];
        const surviving = [];
        for (const cand of poolList) {
          const recheck = validateSuggestion(cand, {
            profile,
            tail: request.tail,
            dismissed: params.dismissed,
            catalog: params.catalog,
          });
          if (recheck.ok) surviving.push(recheck.suggestion);
        }
        if (surviving.length === 0) {
          return {
            ...cached,
            ok: false,
            suggestion: null,
            candidates: [],
            value: 'NONE',
            status: 'none',
            reason: 'dismissed',
            cached: true,
            latencyMs: 0,
          };
        }
        return {
          ...cached,
          ok: true,
          suggestion: surviving[0],
          candidates: surviving,
          value: surviving[0],
          status: 'ok',
          cached: true,
          latencyMs: 0,
        };
      }
      return { ...cached, cached: true, latencyMs: 0 };
    }
    this._stats.cacheMisses++;

    // Coalesce identical in-flight turn or soft-cancel superseded turn on same conversation
    const existing = this._inFlight.get(scopeKey);
    if (existing) {
      if (existing.cacheKey === cacheKey) {
        this._stats.deduped++;
        return this._attachSubscriber(existing, params.signal);
      }
      this._cancelFlight(existing, new Error('Superseded by newer turn'));
    }

    const uiController = new AbortController();
    const backendController = new AbortController();
    const flight = {
      scopeKey,
      conversationId: scope.conversationId,
      cacheKey,
      profile,
      uiController,
      backendController,
      subscribers: 0,
      promise: null,
    };

    this._drainingControllers.add(backendController);
    flight.promise = (async () => {
      try {
        const raw = this.providerName === 'gemini-api'
          ? await this.backend.predict(request, { signal: backendController.signal })
          : await this.backend.predict(scope, request, { signal: backendController.signal });

        if (raw?.toolKilled) {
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

        const validated = validateCandidates(raw?.rawText ?? '', {
          profile,
          tail: request.tail,
          dismissed: params.dismissed,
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

        if (!this._disposed) {
          this._cacheSet(cacheKey, finalResult);
        }
        return finalResult;
      } catch (err) {
        const isAbort = backendController.signal.aborted || uiController.signal.aborted || err?.name === 'AbortError';
        return {
          ok: false,
          suggestion: null,
          candidates: [],
          value: 'NONE',
          status: isAbort ? 'canceled' : 'error',
          reason: isAbort ? 'canceled' : (err?.message || 'provider_error'),
          cached: false,
          latencyMs: Math.round(performance.now() - startedAt),
          provider: this.providerName,
          model: this.model,
          profile,
          usage: null,
          toolKilled: false,
        };
      } finally {
        this._drainingControllers.delete(backendController);
        if (this._inFlight.get(scopeKey) === flight) {
          this._inFlight.delete(scopeKey);
        }
      }
    })();

    this._inFlight.set(scopeKey, flight);
    return this._attachSubscriber(flight, params.signal);
  }

  _attachSubscriber(flight, callerSignal) {
    flight.subscribers++;
    return new Promise((resolve) => {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        flight.uiController.signal.removeEventListener('abort', onUiAbort);
        if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
        flight.subscribers = Math.max(0, flight.subscribers - 1);
        resolve(res);
      };
      const canceledPayload = () => ({
        ok: false,
        suggestion: null,
        candidates: [],
        value: 'NONE',
        status: 'canceled',
        reason: 'canceled',
        cached: false,
        latencyMs: 0,
        provider: this.providerName,
        model: this.model,
        profile: flight.profile ?? this.safetyProfile,
        usage: null,
        toolKilled: false,
      });
      const onUiAbort = () => done(canceledPayload());
      const onCallerAbort = () => {
        done(canceledPayload());
        if (flight.subscribers === 0 && !flight.uiController.signal.aborted) {
          this._cancelFlight(flight, callerSignal.reason ?? new Error('All subscribers aborted'));
        }
      };

      if (flight.uiController.signal.aborted) {
        onUiAbort();
        return;
      }
      if (callerSignal?.aborted) {
        onCallerAbort();
        return;
      }
      flight.uiController.signal.addEventListener('abort', onUiAbort, { once: true });
      if (callerSignal) callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      flight.promise.then((res) => done(res));
    });
  }

  getStats() {
    return {
      provider: this.providerName,
      model: this.model,
      safetyProfile: this.safetyProfile,
      cacheSize: this._cache.size,
      inFlight: this._inFlight.size,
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
    for (const [, flight] of this._inFlight.entries()) {
      flight.uiController.abort(new Error('Engine disposed'));
      flight.backendController.abort(new Error('Engine disposed'));
    }
    this._inFlight.clear();
    for (const ctrl of this._drainingControllers) {
      ctrl.abort(new Error('Engine disposed'));
    }
    this._drainingControllers.clear();
    this._cache.clear();
    if (typeof this.backend.dispose === 'function') {
      await this.backend.dispose();
    }
  }
}
