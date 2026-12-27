// SPDX-License-Identifier: Apache-2.0
// Safe, bounded, read-only parser for Antigravity transcript.jsonl files.

import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { projectTailV1 } from '../core/index.mjs';

const DEFAULT_MAX_BYTES = 65536;
const SAFE_CID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/;

export function resolveDesktopTranscriptPath(conversationId, baseDir = join(homedir(), '.gemini', 'antigravity')) {
  const cid = String(conversationId ?? '').trim();
  if (!SAFE_CID_RE.test(cid)) {
    throw new Error('Invalid conversationId format');
  }
  const root = resolve(baseDir, 'brain');
  const target = resolve(root, cid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!target.startsWith(`${root}/`)) {
    throw new Error('Path traversal rejected');
  }
  return target;
}

export function parseTranscriptLines(rawText, opts = {}) {
  const lines = String(rawText ?? '').split(/\r?\n/);
  const turns = [];
  let inProgress = false;
  let lastStepIndex = -1;
  let recordCount = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;
    recordCount++;
    if (typeof rec.step_index === 'number' && rec.step_index > lastStepIndex) {
      lastStepIndex = rec.step_index;
    }

    // Antigravity transcript.jsonl native schema: ignore SYSTEM records before updating inProgress
    const source = String(rec.source ?? '').toUpperCase();
    const type = String(rec.type ?? '').toUpperCase();
    if (source === 'SYSTEM' || type === 'SYSTEM_MESSAGE') continue;

    const status = String(rec.status ?? 'DONE').toUpperCase();
    if (status === 'RUNNING' || status === 'ACTIVE' || status === 'PENDING') {
      inProgress = true;
      continue;
    }
    if (status !== 'DONE') continue;

    // Tool-call planner steps and tool output (GENERIC) steps do not settle an active turn
    if (rec.tool_calls || rec.toolCall || rec.tool_info || rec.subagent_info) {
      inProgress = true;
      continue;
    }
    if (type === 'GENERIC') continue;

    if ((source === 'USER_EXPLICIT' || source === 'USER') && (!type || type === 'USER_INPUT')) {
      inProgress = false;
      if (typeof rec.content === 'string' && rec.content.trim()) {
        turns.push({ role: 'user', text: rec.content, stepIndex: rec.step_index });
      }
      continue;
    }
    if ((source === 'MODEL' || source === 'ASSISTANT') && (type === 'PLANNER_RESPONSE' || type === 'AGENT_RESPONSE' || type === 'ASSISTANT_MESSAGE')) {
      inProgress = false;
      // Strictly prose-only: ignore rec.thinking and require visible rec.content
      if (typeof rec.content === 'string' && rec.content.trim()) {
        turns.push({ role: 'assistant', text: rec.content, stepIndex: rec.step_index });
      }
      continue;
    }

    // Generic JSONL fallback ({ role: 'user'|'assistant', text|content })
    const role = String(rec.role ?? '').toLowerCase();
    if (role === 'user' || role === 'assistant') {
      inProgress = false;
      const body = typeof rec.text === 'string' ? rec.text : typeof rec.content === 'string' ? rec.content : '';
      if (body.trim()) {
        turns.push({ role, text: body, stepIndex: rec.step_index });
      }
    }
  }

  const tail = projectTailV1(turns, opts);
  return { tail, inProgress, lastStepIndex, recordCount };
}

export async function readTranscriptTail(filePath, opts = {}) {
  const maxBytes = Math.max(1024, Math.min(opts.maxBytes ?? DEFAULT_MAX_BYTES, 262144));
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  const fh = await open(filePath, openFlags);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error('Transcript path is not a regular file');
    }
    const size = st.size;
    if (size === 0) {
      return {
        tail: projectTailV1([], opts),
        inProgress: false,
        lastStepIndex: -1,
        recordCount: 0,
        bytesRead: 0,
        truncatedFile: false,
        path: filePath,
      };
    }

    const readLen = Math.min(size, maxBytes);
    const offset = size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, offset);
    let chunk = buf.subarray(0, bytesRead).toString('utf8');
    const truncatedFile = offset > 0;
    if (truncatedFile) {
      const nl = chunk.indexOf('\n');
      chunk = nl >= 0 ? chunk.slice(nl + 1) : '';
    }
    const parsed = parseTranscriptLines(chunk, opts);
    return { ...parsed, bytesRead, truncatedFile, path: filePath };
  } finally {
    await fh.close();
  }
}
