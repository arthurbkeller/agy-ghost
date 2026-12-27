#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Antigravity Sidecar entrypoint (`sidecars/agy_ghost/main.mjs`).
 *
 * Runs the headless Gemini Helium prediction daemon with an authenticated loopback
 * hook receiver and zero CDP by default (opt-in CDP only if AGY_GHOST_ENABLE_CDP=1).
 * Logs strictly redacted metadata so no transcripts, prompts, or tokens enter sidecar logs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SAFETY_PROFILES } from '../../packages/engine/index.mjs';
import { createRedactedLogger, runDaemonWithSignals } from '../../adapters/desktop-cdp/daemon.mjs';

const __filename = fileURLToPath(import.meta.url);

export async function startSidecar(env = process.env) {
  const cdpEnabled = String(env.AGY_GHOST_ENABLE_CDP || '') === '1';
  const safetyProfile =
    env.AGY_GHOST_SAFETY_PROFILE === SAFETY_PROFILES.STRICT_CATALOG
      ? SAFETY_PROFILES.STRICT_CATALOG
      : SAFETY_PROFILES.CONSTRAINED_OPEN;
  const stateDir = String(env.AGY_GHOST_STATE_DIR || env.PLUGIN_DATA || '').trim() || undefined;
  const logger = createRedactedLogger(process.stderr);

  return runDaemonWithSignals({
    cdpEnabled,
    safetyProfile,
    stateDir,
    provider: env.AGY_GHOST_PROVIDER || 'agy',
    model: env.AGY_GHOST_MODEL || undefined,
    logger,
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
  startSidecar().catch((err) => {
    process.stderr.write(
      JSON.stringify({
        ts: new Date().toISOString(),
        component: 'agy-ghost-sidecar',
        event: 'fatal',
        reason: err?.message || String(err),
      }) + '\n',
    );
    process.exit(1);
  });
}
