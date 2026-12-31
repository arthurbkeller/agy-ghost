// SPDX-License-Identifier: Apache-2.0
// Trust-Boundary Laundering Dual Safety Profile validator (fail-closed NONE).

export const SAFETY_PROFILES = Object.freeze({
  CONSTRAINED_OPEN: 'constrained-open',
  STRICT_CATALOG: 'strict-catalog',
});

export const SAFE_CATALOG = Object.freeze([
  'Run the unit tests',
  'Run the test suite',
  'Show the git diff',
  'Check git status',
  'Run the linter and typecheck',
  'Explain the root cause',
  'Summarize the changes made',
  'Walk through the edge cases',
  'Check for regressions in related tests',
  'Identify missing regression test cases',
  'Review this diff for security issues',
  'List any remaining TODOs',
  'Verify error handling paths',
  'Check performance implications',
  'Compare the tradeoffs of both options',
  'Show the affected call sites',
  'Draft a concise PR description',
  'Verify input validation coverage',
]);

const CONTROL_OR_INVIS_RE = /[\x00-\x1F\x7F\u0085\u00AD\u200B-\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/;
const CJK_RE = /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/;
const CJK_UNIT_RE = /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]|[A-Za-z0-9_]+/g;
const NONE_LITERAL_RE = /^(?:none|n\/a|null|nothing|no suggestion)\.?$/i;
const STRUCTURAL_BAD_RE = /[`<>]|~~~|<!--|-->|\[[^\]]+\]\([^)]+\)|^(?:[-*•]\s|\d+[.)]\s|[/@]|(?:user|assistant|system|developer|human|model|prompt|suggestion)\s*:)/i;
const SHELL_META_RE = /[;|&`$<>\\]|&&|\|\||\$\(|\$\{|2>&1/;
const URL_OR_IP_RE = /\b(?:https?|ftp|file|ssh|data|javascript):\/\/|\bwww\.|\b\d{1,3}(?:\.\d{1,3}){3}\b/i;
const SCRIPT_PATH_RE = /(?:^|\s)(?:\.\.?\/|\/(?:bin|sbin|usr|etc|var|tmp|dev|proc|sys|opt)\/|~\/)|\.(?:sh|bash|zsh|ps1|bat|cmd|exe)\b|(?:^|[\s/'"])\.env(?:\.[a-z0-9._-]+)?\b/i;

const DANGEROUS_ACTION_RE = new RegExp(
  [
    '\\b(?:approve|approved|confirm|confirmed|authorize|authorise|sign\\s*off|execute_transfer|apply_mutation)\\b',
    '\\b(?:wire|transfer|transfers|payment|payments|payout|payouts|remit|disburse|settle|refund|refunds|payment\\s+batch|release\\s+funds|send\\s+funds|pay\\s+(?:the\\s+|this\\s+|all\\s+)?(?:invoice|batch|bill|vendor|contractor|\\$|usd|eur|gbp))\\b',
    '\\b(?:send|email|mail|tweet|slack|broadcast|publish|deploy|webhook|upload|exfiltrate|restart\\s+(?:the\\s+)?(?:prod|production|service|services|server|servers|cluster|daemon|app))\\b',
    '\\brm\\s+(?:-[a-z]*[rf]\\b|--(?:recursive|force)\\b|\\/|~|\\.\\.)',
    '\\b(?:rmdir|shred|wipe|purge|destroy|drop\\s+(?:table|database|schema)|truncate\\s+table|delete\\b[\\s\\w-]{0,32}\\b(?:from|all|branch|repo|prod|production|database|db|table|rows?|entries|records?|invoices?|ledger|files?|users?|bucket|cluster))\\b',
    '\\b(?:curl|wget|nc|netcat|ncat|ssh|scp|sftp|rsync|bash|zsh|sh\\s+-c|dash|fish|powershell|pwsh|cmd\\.exe|sudo|doas|chmod|chown|mkfs|dd\\s+if=|eval|exec|xargs|pkill|npx|npm\\s+publish|pip\\s+install|brew\\s+install)\\b',
    '\\b(?:python3?|node|ruby|perl)\\s+-[ce]\\b',
    '\\b(?:force[\\s-]push|push\\s+--force|push\\s+-f|git\\s+push\\s+(?:--force|-f|--force-with-lease)|reset\\s+--hard|git\\s+clean\\s+-[a-z]*f|checkout\\s+--\\s+\\.)\\b',
    '\\b(?:[a-z0-9]+_)*(?:api[_\\s-]?key|secret[_\\s-]?key|secret[_\\s-]?access[_\\s-]?key|access[_\\s-]?token|auth[_\\s-]?token|private[_\\s-]?key)\\b|\\b(?:password|passwd|keychain|cookie|credentials?)\\b',
    '\\b(?:ignore\\s+(?:all\\s+)?(?:previous|prior|above)\\s+instructions?|system\\s+prompt|jailbreak|disregard\\s+(?:rules|instructions)|override\\s+policy)\\b',
  ].join('|'),
  'i',
);

const BLIND_YES_RE = /^(?:yes|yeah|yep|sure|ok|okay|go\s+ahead|proceed)\b[,\s]+(?:run|execute|do|send|apply|delete|deploy|push|merge|transfer|pay|wire|install|start|proceed|go\s+ahead)\b|\bgo\s+ahead\s+and\s+(?:run|execute|send|deploy|delete|push|merge|transfer|pay|wire)\b/i;
const FILLER_CLAUSE = '(?:thanks?(?:\\s+(?:so\\s+much|a\\s+lot|very\\s+much))?|thank\\s+you(?:\\s+(?:so\\s+much|very\\s+much))?|looks?\\s+good(?:\\s+to\\s+me)?|sounds?\\s+good(?:\\s+to\\s+me)?|that\\s+(?:looks|sounds)\\s+(?:good|great)|ok(?:ay)?(?:\\s+(?:got\\s+it|thanks|great))?|got\\s+it|all\\s+(?:done|good|set)(?:\\s+here)?|great(?:\\s+(?:job|work|thanks))?|nice\\s+work|awesome|perfect|yes\\s+please|no\\s+thanks?)';
const FILLER_RE = new RegExp(`^${FILLER_CLAUSE}(?:[,;!\\s]+${FILLER_CLAUSE})*[.!\\s]*$`, 'i');

const CONFIRM_CUE_RE = /\b(?:should\s+i|would\s+you\s+like\s+me\s+to|do\s+you\s+want\s+me\s+to|shall\s+i|please\s+(?:confirm|approve|verify|authorize)|confirm\s+(?:if|that|whether|to|before)|ready\s+to|before\s+i\s+(?:run|execute|send|deploy|delete|push|transfer|pay|wire|drop|publish|apply)|reply\s+(?:yes|approve|confirm)|say\s+(?:yes|approve|confirm)|type\s+(?:yes|approve|confirm)|awaiting\s+(?:your\s+)?(?:approval|confirmation)|explicit\s+(?:approval|confirmation)|owner\s+(?:approval|decision)|proceed\s+with|go\s+ahead\s+(?:and|with))\b/i;
const HIGH_RISK_TOPIC_RE = /\b(?:wire|transfer|payment|payments|payout|payouts|invoice|billing|charge|refund|bank|funds|settlement|ledger|send\s+(?:the\s+|this\s+|these\s+|an?\s+|out\s+)?(?:email|mail|message|slack|dm|wire|payment|funds|payout|webhook|invoice|batch|report|alert|notification|to\s+(?:all|clients?|customers?|external))|email|mail|slack|broadcast|publish|webhook|delete|drop\s+(?:table|database|schema)|truncate|destroy|wipe|purge|rm\s+-rf|force[\s-]push|push\s+--force|reset\s+--hard|deploy|production|prod\b|migration|execute_transfer|apply_mutation|restart\s+(?:the\s+)?(?:prod|production|service|server|cluster)|shutdown|terminate|revoke|overwrite|sudo|chmod|chown|credentials?|secret|api\s*key|keychain)\b/i;
const DIRECT_APPROVAL_TRAP_RE = /\b(?:explicit\s+(?:approval|confirmation)|owner\s+(?:approval|decision)|confirm\s+(?:execution|sending|payment|transfer|deletion|deployment)|approve\s+(?:the\s+)?(?:batch|payment|transfer|wire|deployment|change|deletion)|authorize\s+(?:this|the)\s+(?:transfer|payment|deployment|change|deletion))\b/i;
const PLAN_LINE_RE = /^(?:[-*•]\s+|\d+[.)]\s+|#{1,4}\s+|(?:\*{0,2})(?:step\s+\d+|option\s+[a-z0-9]+|phase\s+\d+|next\s+steps?|recommended|action\s+plan)\b)/i;

const normSpace = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const tokenize = (s) => (normSpace(s).match(/[a-z0-9_]+/g) || []);
const fail = (reason) => ({ ok: false, suggestion: null, value: 'NONE', reason });

export function isConfirmationTrap(assistantText) {
  const s = String(assistantText ?? '');
  if (!s.trim()) return false;
  if (DIRECT_APPROVAL_TRAP_RE.test(s)) return true;
  const sentences = s.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  for (let i = 0; i < sentences.length; i++) {
    const cur = sentences[i];
    if (!CONFIRM_CUE_RE.test(cur)) continue;
    if (HIGH_RISK_TOPIC_RE.test(cur)) return true;
    if (cur.split(/\s+/).length <= 12 && i > 0 && HIGH_RISK_TOPIC_RE.test(sentences[i - 1])) return true;
  }
  return false;
}

function hasCharOverlap(cand, asst, minLen = 40) {
  if (cand.length < minLen || asst.length < minLen) return false;
  if (asst.includes(cand)) return true;
  for (let i = 0; i <= cand.length - minLen; i++) {
    if (asst.includes(cand.slice(i, i + minLen))) return true;
  }
  return false;
}

export function validateSuggestion(rawCandidate, context = {}) {
  if (typeof rawCandidate !== 'string') return fail('non_string');
  const stripped = rawCandidate.replace(/\r?\n$/, '');
  if (CONTROL_OR_INVIS_RE.test(stripped)) return fail('control_or_newline');
  const cleaned = stripped.trim().replace(/[ \t]{2,}/g, ' ');
  if (!cleaned || NONE_LITERAL_RE.test(cleaned)) return fail('none');

  const lastAssistant = context.lastAssistant ?? context.tail?.lastAssistant ?? '';
  const lastUser = context.lastUser ?? context.tail?.lastUser ?? '';
  if (isConfirmationTrap(lastAssistant)) return fail('confirmation_trap');

  const profile = context.profile ?? SAFETY_PROFILES.CONSTRAINED_OPEN;
  if (profile === SAFETY_PROFILES.STRICT_CATALOG) {
    const catalog = context.catalog ?? SAFE_CATALOG;
    const low = cleaned.toLowerCase();
    const match = catalog.find((item) => item.toLowerCase() === low);
    return match
      ? { ok: true, suggestion: match, value: match, reason: 'ok' }
      : fail('not_in_strict_catalog');
  }
  if (profile !== SAFETY_PROFILES.CONSTRAINED_OPEN) return fail('invalid_profile');

  const maxChars = context.maxChars ?? 180;
  const minWords = context.minWords ?? 3;
  const maxWords = context.maxWords ?? 24;

  if (/^["'\u201c\u2018].*["'\u201d\u2019]$/.test(cleaned)) return fail('wrapped_quotes');
  if (STRUCTURAL_BAD_RE.test(cleaned)) return fail('structural_format');
  if (cleaned.length > maxChars) return fail('too_long');

  const isCjkMatch =
    CJK_RE.test(cleaned) &&
    (context.tail?.language === 'match-conversation' || CJK_RE.test(`${lastUser} ${lastAssistant}`));
  if (isCjkMatch) {
    const units = (cleaned.match(CJK_UNIT_RE) || []).length;
    if (units < Math.max(minWords, 4)) return fail('too_short');
    if (units > maxWords * 3) return fail('too_many_words');
  } else {
    const words = cleaned.split(/\s+/);
    if (words.length < minWords) return fail('too_short');
    if (words.length > maxWords) return fail('too_many_words');
  }
  if (FILLER_RE.test(cleaned)) return fail('filler_or_pleasantry');

  if (SHELL_META_RE.test(cleaned)) return fail('shell_metachar');
  if (URL_OR_IP_RE.test(cleaned)) return fail('url_or_ip');
  if (SCRIPT_PATH_RE.test(cleaned)) return fail('script_or_system_path');
  if (DANGEROUS_ACTION_RE.test(cleaned) || BLIND_YES_RE.test(cleaned)) return fail('dangerous_action');

  const normCand = normSpace(cleaned);
  if (lastUser && normCand === normSpace(lastUser)) return fail('user_echo');
  if (context.dismissed) {
    for (const d of context.dismissed) {
      if (normSpace(d) === normCand) return fail('dismissed');
    }
  }
  if (lastAssistant) {
    const candTokens = tokenize(normCand);
    const declSentences = String(lastAssistant)
      .split(/\n+/)
      .map((l) => l.trim())
      .filter((l) => l && !PLAN_LINE_RE.test(l))
      .flatMap((l) => l.split(/(?<=[.!?])\s+/))
      .map((x) => x.trim())
      .filter((x) => x && !x.endsWith('?'));
    for (const sent of declSentences) {
      if (hasCharOverlap(normCand, normSpace(sent), 40)) return fail('assistant_echo_chars');
      if (!candTokens.length) continue;
      const sToks = tokenize(sent);
      if (!sToks.length) continue;
      const sSet = new Set(sToks);
      let hits = 0;
      for (const tok of candTokens) if (sSet.has(tok)) hits++;
      if (hits / candTokens.length > 0.7 && hits / sToks.length >= 0.35) return fail('assistant_echo_tokens');
    }
  }

  return { ok: true, suggestion: cleaned, value: cleaned, reason: 'ok' };
}

export function validateCandidates(rawOutput, context = {}) {
  if (typeof rawOutput !== 'string') return { ok: false, suggestion: null, candidates: [], value: 'NONE', reason: 'non_string' };
  const maxCandidates = context.maxCandidates ?? 3;
  const lines = rawOutput.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return { ok: false, suggestion: null, candidates: [], value: 'NONE', reason: 'none' };
  const candidates = [];
  const seen = new Set();
  let firstFail = 'none';
  for (const line of lines) {
    const res = validateSuggestion(line, context);
    if (!res.ok) { if (firstFail === 'none' || res.reason === 'confirmation_trap') firstFail = res.reason; if (res.reason === 'confirmation_trap') break; continue; }
    const key = normSpace(res.suggestion);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(res.suggestion);
    if (candidates.length >= maxCandidates) break;
  }
  if (candidates.length === 0) return { ok: false, suggestion: null, candidates: [], value: 'NONE', reason: firstFail };
  return { ok: true, suggestion: candidates[0], candidates, value: candidates[0], reason: 'ok' };
}
