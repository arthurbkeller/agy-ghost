// SPDX-License-Identifier: Apache-2.0
// Optional BYOK stateless fast-lane for direct Gemini Developer API (off by default).

import { performance } from 'node:perf_hooks';

export const DEFAULT_GEMINI_API_MODEL = 'gemini-helium';
const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

export class GeminiApiProvider {
  constructor(options = {}) {
    this.apiKey = options.apiKey ?? '';
    this.model = options.model ?? DEFAULT_GEMINI_API_MODEL;
    this.thinkingLevel = options.thinkingLevel ?? 'minimal';
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 4500;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  isConfigured() {
    return typeof this.apiKey === 'string' && this.apiKey.trim().length > 0;
  }

  async predict(request, { signal } = {}) {
    if (!this.isConfigured()) {
      throw new Error('GeminiApiProvider requires explicit GEMINI_API_KEY and provider="gemini-api"');
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Global fetch is unavailable in this Node runtime');
    }

    const startedAt = performance.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('Gemini API timeout')), this.timeoutMs);
    const onAbort = () => ctrl.abort(signal?.reason ?? new Error('Aborted'));
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw signal.reason ?? new Error('Aborted');
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const modelId = this.model;
      const url = `${this.baseUrl}/${encodeURIComponent(modelId)}:generateContent`;
      const body = {
        systemInstruction: { parts: [{ text: request.systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: request.userPrompt }] }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 64,
          thinkingConfig: { thinkingLevel: this.thinkingLevel },
        },
      };

      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });

      const latencyMs = Math.round(performance.now() - startedAt);
      if (!res.ok) {
        const errText = (await res.text().catch(() => '')).slice(0, 240);
        throw new Error(`Gemini API HTTP ${res.status}: ${errText || res.statusText}`);
      }

      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts ?? [];
      const rawText = parts
        .filter((p) => typeof p?.text === 'string' && !p.thought)
        .map((p) => p.text)
        .join('')
        .trim();

      const usageMeta = data?.usageMetadata ?? {};
      return {
        rawText,
        provider: 'gemini-api',
        model: modelId,
        latencyMs,
        usage: {
          inputTokens: usageMeta.promptTokenCount ?? 0,
          outputTokens: usageMeta.candidatesTokenCount ?? 0,
          thinkingTokens: usageMeta.thoughtsTokenCount ?? 0,
          cacheReadTokens: usageMeta.cachedContentTokenCount ?? 0,
          totalTokens: usageMeta.totalTokenCount ?? 0,
        },
      };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  async prewarm() {
    // Stateless HTTP API requires no worker warm-up.
    return { warmed: false, provider: 'gemini-api' };
  }

  async dispose() {
    return { disposed: true };
  }
}
