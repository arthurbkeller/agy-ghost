// SPDX-License-Identifier: Apache-2.0
// Clean-room core exports for agy-ghost (<400 LOC total, zero runtime deps).

export {
  DEFAULT_MODEL,
  PROMPT_VERSION,
  SYSTEM_PROMPT_CONSTRAINED,
  SYSTEM_PROMPT_STRICT,
  escapeXmlDelimiters,
  isProjectedTailV1,
  projectTailV1,
  buildPredictionRequest,
} from './prompt.mjs';

export {
  SAFETY_PROFILES,
  SAFE_CATALOG,
  isConfirmationTrap,
  validateSuggestion,
  validateCandidates,
} from './safety.mjs';
