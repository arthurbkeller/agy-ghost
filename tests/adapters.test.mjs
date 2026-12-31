// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_CDP_BINDINGS,
  CdpClient,
  CdpTargetSession,
  ISOLATED_WORLD_NAME,
  MAX_BINDING_PAYLOAD_BYTES,
  parseDevToolsActivePort,
  validateBindingName,
  validateBindingPayload,
  validateDevToolsPortFile,
  validateLoopbackWsUrl,
} from '../adapters/desktop-cdp/cdp-client.mjs';
import { HeliumPredictorEngine } from '../packages/engine/index.mjs';
import {
  AgyGhostDaemon,
  ensureStateDirAndToken,
  redactLogFields,
  verifyHookToken,
} from '../adapters/desktop-cdp/daemon.mjs';
import {
  APP_MIME,
  APP_URI,
  createMcpServer,
} from '../adapters/mcp-sidepane/mcp-server.mjs';
import {
  buildHookResponse,
  isDesktopTranscriptPath,
  shouldNotifyHook,
} from '../scripts/hook-notify.mjs';
import {
  DOCK_APP_BUNDLE_ID,
  LAUNCH_AGENT_LABEL,
  buildLaunchAgentPlist,
  findDockAppIndices,
  installMacService,
  resolveAntigravityAppPath,
  uninstallMacService,
} from '../adapters/macos/service.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const COMPOSER_GHOST_SRC = fs.readFileSync(
  path.join(REPO_ROOT, 'adapters/desktop-cdp/composer-ghost.js'),
  'utf8',
);

// ---------------------------------------------------------------------------
// Minimal deterministic DOM harness for testing real composer-ghost.js
// ---------------------------------------------------------------------------

function matchesSingleSelector(el, sel) {
  sel = sel.trim();
  if (!sel) return false;
  if (sel.startsWith('.')) {
    return el.className.split(/\s+/).includes(sel.slice(1));
  }
  const attrStarts = sel.match(/^\[([a-zA-Z0-9_-]+)\^="([^"]*)"\]$/);
  if (attrStarts) {
    const val = el.getAttribute(attrStarts[1]);
    return typeof val === 'string' && val.startsWith(attrStarts[2]);
  }
  const attrEq = sel.match(/^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/);
  if (attrEq) {
    return el.getAttribute(attrEq[1]) === attrEq[2];
  }
  const attrPresence = sel.match(/^\[([a-zA-Z0-9_-]+)\]$/);
  if (attrPresence) {
    return el.getAttribute(attrPresence[1]) !== null || (attrPresence[1] === 'hidden' && el.hidden);
  }
  if (/^[a-zA-Z0-9]+$/.test(sel)) {
    return el.tagName.toLowerCase() === sel.toLowerCase();
  }
  // Compound selector like [data-testid="x"][data-selected="true"]
  const parts = sel.match(/\[[^\]]+\]|\.[A-Za-z0-9_-]+/g);
  if (parts && parts.join('') === sel) {
    return parts.every((p) => matchesSingleSelector(el, p));
  }
  return false;
}

function matchesSelector(el, selectorList) {
  return String(selectorList)
    .split(',')
    .some((s) => matchesSingleSelector(el, s));
}

class MockElement {
  constructor(tagName = 'div', attrs = {}, rect = { left: 0, top: 0, right: 400, bottom: 40, width: 400, height: 40 }) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.children = [];
    this.parentElement = null;
    this.style = { position: 'static', display: '', visibility: '', opacity: '' };
    this.hidden = false;
    this.isConnected = true;
    this._text = '';
    this._rect = { ...rect };
    this._listeners = new Map();
    this.doc = null;
    for (const [k, v] of Object.entries(attrs)) {
      this.setAttribute(k, v);
    }
  }

  get id() {
    return this.getAttribute('id') || '';
  }
  set id(v) {
    this.setAttribute('id', v);
  }
  get className() {
    return this.getAttribute('class') || '';
  }
  set className(v) {
    this.setAttribute('class', v);
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._text = String(v ?? '');
    this.children = [];
  }
  get innerText() {
    return this.textContent;
  }

  setAttribute(k, v) {
    if (k === 'hidden') this.hidden = true;
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  removeAttribute(k) {
    if (k === 'hidden') this.hidden = false;
    this.attributes.delete(k);
  }

  appendChild(child) {
    child.parentElement = this;
    child.doc = this.doc;
    this.children.push(child);
    return child;
  }

  remove() {
    if (this.parentElement) {
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    this.isConnected = false;
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  closest(sel) {
    let cur = this;
    while (cur) {
      if (matchesSelector(cur, sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, sel)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }

  getBoundingClientRect() {
    return this._rect;
  }

  focus() {
    if (this.doc) {
      const prev = this.doc.activeElement;
      if (prev && prev !== this) {
        this.doc.dispatchEvent({ type: 'focusout', target: prev });
      }
      this.doc.activeElement = this;
      this.doc.dispatchEvent({ type: 'focusin', target: this });
    }
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev) {
    ev.target = ev.target || this;
    if (this.doc) this.doc.dispatchCapture(ev);
    const fns = this._listeners.get(ev.type);
    if (fns) {
      for (const fn of Array.from(fns)) fn(ev);
    }
    return !ev.defaultPrevented;
  }
}

class MockDocument {
  constructor() {
    this.body = new MockElement('body');
    this.body.doc = this;
    this.activeElement = null;
    this._listeners = new Map();
  }
  createElement(tag) {
    const el = new MockElement(tag);
    el.doc = this;
    return el;
  }
  querySelectorAll(sel) {
    return this.body.querySelectorAll(sel);
  }
  querySelector(sel) {
    return this.body.querySelector(sel);
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  dispatchCapture(ev) {
    const fns = this._listeners.get(ev.type);
    if (fns) {
      for (const fn of Array.from(fns)) fn(ev);
    }
  }
  dispatchEvent(ev) {
    this.dispatchCapture(ev);
  }
}

function createGhostHarness() {
  const doc = new MockDocument();
  const rafQueue = new Map();
  let rafSeq = 1;
  const requests = [];

  class MockInputEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.inputType = init.inputType || '';
      this.data = init.data || '';
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() {}
  }

  class MockDataTransfer {
    constructor() { this._data = new Map(); }
    setData(k, v) { this._data.set(k, String(v)); }
    getData(k) { return this._data.get(k) || ''; }
  }

  class MockClipboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.clipboardData = init.clipboardData || new MockDataTransfer();
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() {}
  }

  const win = {
    document: doc,
    location: { pathname: '/' },
    Event: class MockEvent { constructor(type) { this.type = type; } },
    InputEvent: MockInputEvent,
    DataTransfer: MockDataTransfer,
    ClipboardEvent: MockClipboardEvent,
    getComputedStyle: (el) => ({
      display: el.style.display || 'block',
      visibility: el.style.visibility || 'visible',
      opacity: el.style.opacity || '1',
      position: el.style.position || 'static',
      paddingTop: '4px',
      paddingLeft: '8px',
      paddingRight: '8px',
      fontSize: '14px',
      lineHeight: '20px',
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    __AGY_GHOST_AUTO_MOUNT: false,
  };

  const sandbox = {
    window: win,
    globalThis: win,
    document: doc,
    Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    InputEvent: MockInputEvent,
    DataTransfer: MockDataTransfer,
    ClipboardEvent: MockClipboardEvent,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(COMPOSER_GHOST_SRC, sandbox);

  const mount = (extra = {}) =>
    win.__agyGhostMount({
      window: win,
      document: doc,
      requestFn: (raw) => requests.push(JSON.parse(raw)),
      rafFn: (cb) => {
        const id = rafSeq++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelRafFn: (id) => rafQueue.delete(id),
      ...extra,
    });

  const flushRaf = () => {
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of entries) cb();
  };

  function makePane({ kind = 'main', cid = 'conv-12345678', left = 0, right = 500 } = {}) {
    const rect = { left, top: 200, right, bottom: 240, width: right - left, height: 40 };
    let container;
    let inputBox;
    if (kind === 'side') {
      container = doc.createElement('div');
      container.setAttribute('data-testid', 'side-question-tab-content');
      container.setAttribute('data-cascade-id', cid);
      inputBox = doc.createElement('div');
      inputBox.setAttribute('data-testid', 'side-question-tab-composer');
      inputBox._rect = rect;
    } else if (kind === 'subagent') {
      container = doc.createElement('div');
      container.setAttribute('data-media-drop-scope', 'subpane');
      container.setAttribute('data-cascade-id', cid);
      inputBox = doc.createElement('div');
      inputBox.setAttribute('data-testid', 'subagent-tab-composer');
      inputBox._rect = rect;
    } else {
      container = doc.createElement('div');
      container.setAttribute('data-testid', 'conversation-view');
      container.setAttribute('data-cascade-id', cid);
      inputBox = doc.createElement('div');
      inputBox.setAttribute('id', 'antigravity.agentSidePanelInputBox');
      inputBox._rect = rect;
    }

    const userMsg = doc.createElement('div');
    userMsg.setAttribute('data-testid', 'user-message-content');
    userMsg.textContent = 'Update the token validation logic.';
    const assistantMsg = doc.createElement('div');
    assistantMsg.setAttribute('data-markdown-root', 'true');
    assistantMsg.textContent = 'Updated token validation in src/auth.mjs. Ready to run the tests.';

    const host = doc.createElement('div');
    host._rect = rect;
    const editor = doc.createElement('div');
    editor.setAttribute('data-lexical-editor', 'true');
    editor._rect = rect;

    host.appendChild(editor);
    inputBox.appendChild(host);
    container.appendChild(userMsg);
    container.appendChild(assistantMsg);
    container.appendChild(inputBox);
    doc.body.appendChild(container);
    return { container, inputBox, host, editor, userMsg, assistantMsg };
  }

  function makeKeyEvent(key, opts = {}) {
    return {
      type: 'keydown',
      key,
      keyCode: opts.keyCode ?? 0,
      shiftKey: Boolean(opts.shiftKey),
      ctrlKey: Boolean(opts.ctrlKey),
      metaKey: Boolean(opts.metaKey),
      altKey: Boolean(opts.altKey),
      isComposing: Boolean(opts.isComposing),
      target: opts.target,
      defaultPrevented: false,
      stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
    };
  }

  return { doc, win, mount, flushRaf, requests, makePane, makeKeyEvent };
}

// ---------------------------------------------------------------------------
// 1. Composer Ghost UX, ArrowRight/Tab, Monotonic Epoch Lease, Native Yield, Popups, IME
// ---------------------------------------------------------------------------

test('ArrowRight & Tab populate editable draft (never auto-sends) and Escape dismisses', () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-alpha-1234' });
  const insertedEvents = [];
  let enterSent = false;

  pane.editor.addEventListener('beforeinput', (ev) => {
    insertedEvents.push({ type: ev.type, data: ev.data });
    pane.editor.textContent = ev.data;
  });
  pane.editor.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') enterSent = true;
  });

  const rt = h.mount();
  pane.editor.focus();
  rt.deliverSuggestion({
    paneKey: 'main|conv-alpha-1234',
    conversationId: 'conv-alpha-1234',
    ok: true,
    suggestion: 'Run the auth unit tests',
  });

  // Modified ArrowRight must NOT accept
  const shiftRight = h.makeKeyEvent('ArrowRight', { shiftKey: true, target: pane.editor });
  h.doc.dispatchEvent(shiftRight);
  assert.equal(shiftRight.defaultPrevented, false);
  assert.equal(pane.editor.textContent, '');

  // Bare ArrowRight populates editable draft via beforeinput, never auto-sends
  const bareRight = h.makeKeyEvent('ArrowRight', { target: pane.editor });
  h.doc.dispatchEvent(bareRight);
  assert.equal(bareRight.defaultPrevented, true);
  assert.equal(pane.editor.textContent, 'Run the auth unit tests');
  assert.equal(insertedEvents.length, 1);
  assert.equal(enterSent, false);

  h.flushRaf();
  assert.equal(insertedEvents.length, 1);

  // Test bare Tab on a second pane & Escape dismissal on a third
  const pane2 = h.makePane({ cid: 'conv-beta-5678' });
  pane2.editor.addEventListener('beforeinput', (ev) => { pane2.editor.textContent = ev.data; });
  rt.reconcile();
  pane2.editor.focus();
  rt.deliverSuggestion({
    paneKey: 'main|conv-beta-5678',
    conversationId: 'conv-beta-5678',
    ok: true,
    suggestion: 'Show the git diff',
  });
  const bareTab = h.makeKeyEvent('Tab', { target: pane2.editor });
  h.doc.dispatchEvent(bareTab);
  assert.equal(bareTab.defaultPrevented, true);
  assert.equal(pane2.editor.textContent, 'Show the git diff');

  const pane3 = h.makePane({ cid: 'conv-gamma-9012' });
  rt.reconcile();
  pane3.editor.focus();
  rt.deliverSuggestion({
    paneKey: 'main|conv-gamma-9012',
    conversationId: 'conv-gamma-9012',
    ok: true,
    suggestion: 'Check git status',
  });
  assert.equal(pane3.host.getAttribute('data-agy-ghost-active'), 'true');
  h.doc.dispatchEvent(h.makeKeyEvent('Escape', { target: pane3.editor }));
  assert.equal(pane3.host.getAttribute('data-agy-ghost-active'), null);

  rt.cleanup();
});

test('Monotonic change-epoch lease aborts 1-frame paste fallback on focus/conversation change', () => {
  const h = createGhostHarness();
  const paneA = h.makePane({ cid: 'conv-lease-aaaa' });
  const paneB = h.makePane({ cid: 'conv-lease-bbbb', left: 520, right: 1000 });
  const pasteEvents = [];

  // Primary beforeinput intentionally does not mutate textContent to exercise 1-frame fallback.
  paneA.editor.addEventListener('paste', (ev) => {
    pasteEvents.push(ev.clipboardData.getData('text/plain'));
    paneA.editor.textContent = ev.clipboardData.getData('text/plain');
  });

  const rt = h.mount();
  paneA.editor.focus();
  rt.deliverSuggestion({
    paneKey: 'main|conv-lease-aaaa',
    conversationId: 'conv-lease-aaaa',
    ok: true,
    suggestion: 'Run the test suite',
  });

  // Trigger ArrowRight -> schedules 1-frame paste fallback
  const rightEv = h.makeKeyEvent('ArrowRight', { target: paneA.editor });
  h.doc.dispatchEvent(rightEv);
  assert.equal(rightEv.defaultPrevented, true);

  // User switches focus to Pane B before animation frame fires -> bumps epoch & invalidates lease!
  paneB.editor.focus();
  h.flushRaf();
  assert.equal(pasteEvents.length, 0, 'stale lease must abort fallback paste on focus switch');
  assert.equal(paneA.editor.textContent, '');

  // Now verify valid unchanged lease DOES allow 1-frame fallback paste cleanly
  paneA.editor.focus();
  paneA.assistantMsg.textContent = 'Second assistant reply ready for follow-up.';
  rt.reconcile();
  rt.deliverSuggestion({
    paneKey: 'main|conv-lease-aaaa',
    conversationId: 'conv-lease-aaaa',
    ok: true,
    suggestion: 'Explain the root cause',
  });
  h.doc.dispatchEvent(h.makeKeyEvent('ArrowRight', { target: paneA.editor }));
  h.flushRaf();
  assert.deepEqual(pasteEvents, ['Explain the root cause']);
  assert.equal(paneA.editor.textContent, 'Explain the root cause');

  rt.cleanup();
});

test('Automatic yield whenever native [data-testid="suggested-input-tab-badge"] is visible', () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-native-1234' });
  const nativeBadge = h.doc.createElement('span');
  nativeBadge.setAttribute('data-testid', 'suggested-input-tab-badge');
  nativeBadge.textContent = 'Tab';
  pane.host.appendChild(nativeBadge);

  const rt = h.mount();
  pane.editor.focus();
  rt.deliverSuggestion({
    paneKey: 'main|conv-native-1234',
    conversationId: 'conv-native-1234',
    ok: true,
    suggestion: 'Run the unit tests',
  });

  // Must yield while native badge is visible
  assert.equal(pane.host.getAttribute('data-agy-ghost-active'), null);
  const tabEv = h.makeKeyEvent('Tab', { target: pane.editor });
  h.doc.dispatchEvent(tabEv);
  assert.equal(tabEv.defaultPrevented, false);

  // Once native badge hides, ghost resumes seamlessly
  nativeBadge.hidden = true;
  rt.syncOverlays();
  assert.equal(pane.host.getAttribute('data-agy-ghost-active'), 'true');
  rt.cleanup();
});

test('Per-pane @ / popup isolation across Split View, Side Question (/btw), and Subagent', () => {
  const h = createGhostHarness();
  const splitA = h.makePane({ kind: 'main', cid: 'conv-split-aaaa', left: 0, right: 450 });
  const splitB = h.makePane({ kind: 'main', cid: 'conv-split-bbbb', left: 480, right: 930 });
  const sidePane = h.makePane({ kind: 'side', cid: 'conv-side-cccc', left: 950, right: 1250 });
  const subPane = h.makePane({ kind: 'subagent', cid: 'conv-sub-dddd', left: 1260, right: 1560 });

  // Open an @ mention listbox ONLY inside Split Pane A
  const popupA = h.doc.createElement('div');
  popupA.setAttribute('role', 'listbox');
  popupA._rect = { left: 20, top: 120, right: 240, bottom: 195, width: 220, height: 75 };
  splitA.inputBox.appendChild(popupA);

  const rt = h.mount();
  rt.deliverSuggestion({ paneKey: 'main|conv-split-aaaa', conversationId: 'conv-split-aaaa', ok: true, suggestion: 'Suggestion A' });
  rt.deliverSuggestion({ paneKey: 'main|conv-split-bbbb', conversationId: 'conv-split-bbbb', ok: true, suggestion: 'Suggestion B' });
  rt.deliverSuggestion({ paneKey: 'side|conv-side-cccc', conversationId: 'conv-side-cccc', ok: true, suggestion: 'Suggestion Side' });
  rt.deliverSuggestion({ paneKey: 'subagent|conv-sub-dddd', conversationId: 'conv-sub-dddd', ok: true, suggestion: 'Suggestion Sub' });

  // Split Pane A blocked by its own popup; ALL other panes remain active and independent!
  assert.equal(splitA.host.getAttribute('data-agy-ghost-active'), null);
  assert.equal(splitB.host.getAttribute('data-agy-ghost-active'), 'true');
  assert.equal(sidePane.host.getAttribute('data-agy-ghost-active'), 'true');
  assert.equal(subPane.host.getAttribute('data-agy-ghost-active'), 'true');

  // ArrowRight in Split Pane A does not intercept while popup is open
  splitA.editor.focus();
  const evA = h.makeKeyEvent('ArrowRight', { target: splitA.editor });
  h.doc.dispatchEvent(evA);
  assert.equal(evA.defaultPrevented, false);

  // ArrowRight in Split Pane B accepts cleanly
  splitB.editor.addEventListener('beforeinput', (ev) => { splitB.editor.textContent = ev.data; });
  splitB.editor.focus();
  const evB = h.makeKeyEvent('ArrowRight', { target: splitB.editor });
  h.doc.dispatchEvent(evB);
  assert.equal(evB.defaultPrevented, true);
  assert.equal(splitB.editor.textContent, 'Suggestion B');

  rt.cleanup();
});

test('IME guard blocks compositionstart, isComposing, keyCode 229, and settles 1 frame', () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-ime-123456' });
  const rt = h.mount();
  pane.editor.focus();
  rt.deliverSuggestion({
    paneKey: 'main|conv-ime-123456',
    conversationId: 'conv-ime-123456',
    ok: true,
    suggestion: 'Verify error handling paths',
  });
  assert.equal(pane.host.getAttribute('data-agy-ghost-active'), 'true');

  // keyCode 229 suppresses overlay until 1-frame settle completes
  h.doc.dispatchEvent(h.makeKeyEvent('Process', { keyCode: 229, target: pane.editor }));
  assert.equal(pane.host.getAttribute('data-agy-ghost-active'), null);
  const blockedRight = h.makeKeyEvent('ArrowRight', { target: pane.editor });
  h.doc.dispatchEvent(blockedRight);
  assert.equal(blockedRight.defaultPrevented, false);

  h.flushRaf();
  assert.equal(pane.host.getAttribute('data-agy-ghost-active'), 'true');

  // compositionstart -> compositionend -> still guarded until settle frame
  h.doc.dispatchEvent({ type: 'compositionstart', target: pane.editor });
  assert.equal(pane.host.getAttribute('data-agy-ghost-active'), null);
  h.doc.dispatchEvent({ type: 'compositionend', target: pane.editor });
  assert.equal(pane.host.getAttribute('data-agy-ghost-active'), null);
  h.flushRaf();
  assert.equal(pane.host.getAttribute('data-agy-ghost-active'), 'true');

  rt.cleanup();
});

// ---------------------------------------------------------------------------
// 2. Single CDP Binding Enforcement & DevToolsActivePort Security
// ---------------------------------------------------------------------------

test('CDP client enforces single narrow binding, loopback-only WS URL, and DevToolsActivePort owner/mode', async () => {
  assert.deepEqual(ALLOWED_CDP_BINDINGS, ['__agyGhostRequest']);
  assert.equal(validateBindingName('__agyGhostRequest'), '__agyGhostRequest');
  assert.throws(() => validateBindingName('__agApplyPluginUpdate'), /Disallowed CDP binding/);
  assert.throws(() => validateBindingName('__sshExec'), /Disallowed CDP binding/);

  // Loopback strictness
  assert.equal(
    validateLoopbackWsUrl('ws://127.0.0.1:51234/devtools/page/ABC123'),
    'ws://127.0.0.1:51234/devtools/page/ABC123',
  );
  assert.throws(() => validateLoopbackWsUrl('ws://0.0.0.0:51234/devtools/page/ABC'), /127\.0\.0\.1/);
  assert.throws(() => validateLoopbackWsUrl('ws://localhost:51234/devtools/page/ABC'), /127\.0\.0\.1/);
  assert.throws(() => validateLoopbackWsUrl('ws://evil.example:51234/devtools/page/ABC'), /127\.0\.0\.1/);

  // Payload schema enforcement
  const okPayload = validateBindingPayload(
    JSON.stringify({
      requestId: 'req-1',
      conversationId: 'conv-12345678',
      paneKey: 'main|conv-12345678',
      action: 'predict',
      turns: [{ role: 'assistant', text: 'Done.' }],
    }),
  );
  assert.equal(okPayload.action, 'predict');
  assert.throws(
    () => validateBindingPayload(JSON.stringify({ requestId: 'r1', paneKey: 'p1', action: 'exec' })),
    /Invalid binding action/,
  );
  assert.throws(
    () => validateBindingPayload(JSON.stringify({ requestId: 'r1', paneKey: 'p1', action: 'prewarm', extra: 1 })),
    /Disallowed binding payload field/,
  );

  // DevToolsActivePort validation (regular 0600 passes; symlink & 0666 rejected)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cdp-port-'));
  fs.chmodSync(tmpDir, 0o700);
  try {
    const portFile = path.join(tmpDir, 'DevToolsActivePort');
    fs.writeFileSync(portFile, '54321\n/devtools/browser/test-uuid\n', { mode: 0o600 });
    const parsed = validateDevToolsPortFile(portFile, { requireMode0600: true });
    assert.equal(parsed.port, 54321);
    assert.equal(parsed.httpBase, 'http://127.0.0.1:54321');
    assert.equal(parsed.strictMode0600, true);

    const parsedRaw = parseDevToolsActivePort('54321\n/devtools/browser/test-uuid\n');
    assert.equal(parsedRaw.wsUrl, 'ws://127.0.0.1:54321/devtools/browser/test-uuid');

    // Symlink must be rejected
    const symlinkPath = path.join(tmpDir, 'DevToolsLink');
    fs.symlinkSync(portFile, symlinkPath);
    assert.throws(() => validateDevToolsPortFile(symlinkPath), /non-symlink/);

    // World/group writable file must be rejected
    fs.chmodSync(portFile, 0o666);
    assert.throws(() => validateDevToolsPortFile(portFile), /group\/world writable/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Mock WebSocket session verifying Page.createIsolatedWorld + single Runtime.addBinding
  const sentMethods = [];
  class MockWebSocket {
    constructor() {
      this._listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    _emit(type, ev) {
      for (const fn of this._listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      sentMethods.push(msg);
      let result = {};
      if (msg.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'frame-top' } } };
      if (msg.method === 'Page.createIsolatedWorld') result = { executionContextId: 42 };
      queueMicrotask(() => this._emit('message', { data: JSON.stringify({ id: msg.id, result }) }));
    }
    close() {
      this._emit('close', {});
    }
  }

  const session = new CdpTargetSession({
    targetId: 'page-1',
    wsUrl: 'ws://127.0.0.1:54321/devtools/page/1',
    WebSocketImpl: MockWebSocket,
  });
  await session.connect();
  await session.attachIsolatedRuntime({ runtimeScript: 'void 0;', styleCss: '.x{}', onRequest: () => {} });

  const isolatedCall = sentMethods.find((m) => m.method === 'Page.createIsolatedWorld');
  assert.ok(isolatedCall, 'must attach via Page.createIsolatedWorld');
  assert.equal(isolatedCall.params.worldName, ISOLATED_WORLD_NAME);

  const bindingCalls = sentMethods.filter((m) => m.method === 'Runtime.addBinding');
  assert.equal(bindingCalls.length, 1);
  assert.equal(bindingCalls[0].params.name, '__agyGhostRequest');
  await assert.rejects(() => session.registerBinding('__unauthorizedHostBinding'), /Disallowed CDP binding/);
  await session.cleanupAndClose();
});

// ---------------------------------------------------------------------------
// 3. Hook Recursion Guard & Fast Fire-and-Forget
// ---------------------------------------------------------------------------

test('Hook recursion guard accepts Desktop antigravity/ and strictly blocks CLI/IDE workers', () => {
  assert.equal(
    isDesktopTranscriptPath('/Users/alice/.gemini/antigravity/brain/conv-1/.system_generated/logs/transcript.jsonl'),
    true,
  );
  assert.equal(
    isDesktopTranscriptPath('/Users/alice/.gemini/antigravity-cli/brain/conv-1/.system_generated/logs/transcript.jsonl'),
    false,
  );
  assert.equal(
    isDesktopTranscriptPath('/Users/alice/.gemini/antigravity-ide/brain/conv-1/.system_generated/logs/transcript.jsonl'),
    false,
  );

  const stopDesktop = {
    hookEventName: 'Stop',
    conversationId: 'conv-desktop-1',
    transcriptPath: '/Users/alice/.gemini/antigravity/brain/conv-desktop-1/.system_generated/logs/transcript.jsonl',
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false,
  };
  assert.equal(shouldNotifyHook(stopDesktop, {}), true);
  assert.equal(shouldNotifyHook(stopDesktop, { AGY_GHOST_WORKER: '1' }), false);
  assert.equal(
    shouldNotifyHook({
      ...stopDesktop,
      transcriptPath: '/Users/alice/.gemini/antigravity-cli/brain/conv-1/transcript.jsonl',
    }),
    false,
  );
  assert.equal(shouldNotifyHook({ ...stopDesktop, continuationActive: true }), false);
  assert.equal(shouldNotifyHook({ ...stopDesktop, terminationReason: 'USER_CANCELED' }), false);

  const preInv0 = {
    hookEventName: 'PreInvocation',
    invocationNum: 0,
    transcriptPath: '/Users/alice/.gemini/antigravity/brain/conv-desktop-1/transcript.jsonl',
  };
  assert.equal(shouldNotifyHook(preInv0, {}), true);
  assert.equal(shouldNotifyHook({ ...preInv0, invocationNum: 2 }, {}), false);

  assert.deepEqual(buildHookResponse({ hookEventName: 'Stop' }), { decision: 'allow' });
  assert.deepEqual(buildHookResponse({ hookEventName: 'PreInvocation' }), {});

  // Subprocess contract check (CLI path must exit 0 cleanly with valid protojson stdout)
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-test-'));
  try {
    const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/hook-notify.mjs')], {
      input: JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'conv-cli-9999',
        transcriptPath: '/Users/alice/.gemini/antigravity-cli/brain/conv-cli-9999/transcript.jsonl',
      }),
      env: { ...process.env, AGY_GHOST_STATE_DIR: tmpState },
      encoding: 'utf8',
      timeout: 3000,
    });
    assert.equal(res.status, 0);
    assert.deepEqual(JSON.parse(res.stdout.trim()), { decision: 'allow' });
    assert.equal(fs.existsSync(path.join(tmpState, 'sessions', 'conv-cli-9999.json')), false);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Daemon Loopback X-Agy-Ghost-Token (crypto.timingSafeEqual), 0700/0600, Redaction
// ---------------------------------------------------------------------------

test('Daemon enforces 0700 state dir, 0600 256-bit token, timingSafeEqual auth, and redacted logs', async () => {
  const secret = 'a'.repeat(64);
  assert.equal(verifyHookToken(secret, secret), true);
  assert.equal(verifyHookToken('b'.repeat(64), secret), false);
  assert.equal(verifyHookToken('short', secret), false);
  assert.equal(verifyHookToken('', secret), false);

  const redacted = redactLogFields({
    conversationId: 'conv-1234567890abcdef',
    suggestion: 'Secret next step',
    token: 'deadbeef',
    latencyMs: 42,
  });
  assert.equal(redacted.suggestion, '[REDACTED]');
  assert.equal(redacted.token, '[REDACTED]');
  assert.equal(redacted.conversationId, 'conv-123...');
  assert.equal(redacted.latencyMs, 42);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-daemon-test-'));
  const stateDir = path.join(tmpDir, 'state');
  const prewarmed = [];
  const fakeEngine = {
    async prewarm(scope) { prewarmed.push(scope); return { warmed: true }; },
    cancel() { return 0; },
    async predict() { return { ok: true, suggestion: 'Run the unit tests', status: 'ok', cached: false, latencyMs: 5 }; },
    async dispose() {},
  };

  const daemon = new AgyGhostDaemon({
    stateDir,
    cdpEnabled: false,
    engine: fakeEngine,
    logger: () => {},
  });

  try {
    const addr = await daemon.start();
    assert.equal(addr.host, '127.0.0.1');
    assert.ok(addr.port > 0);

    const dirMode = fs.statSync(stateDir).mode & 0o777;
    const tokenMode = fs.statSync(path.join(stateDir, 'hook-token')).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(tokenMode, 0o600);

    const { token } = ensureStateDirAndToken(stateDir);
    assert.match(token, /^[0-9a-f]{64}$/);

    const baseUrl = `http://127.0.0.1:${addr.port}/hook`;
    const noTokenRes = await fetch(baseUrl, { method: 'POST', body: '{}' });
    assert.equal(noTokenRes.status, 401);

    const badTokenRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agy-Ghost-Token': '0'.repeat(64) },
      body: '{}',
    });
    assert.equal(badTokenRes.status, 401);

    const okRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agy-Ghost-Token': token },
      body: JSON.stringify({ event: 'PreInvocation', conversationId: 'conv-hook-0001', invocationNum: 0 }),
    });
    assert.equal(okRes.status, 202);
    assert.equal(prewarmed.length, 1);
    assert.equal(prewarmed[0].conversationId, 'conv-hook-0001');
  } finally {
    await daemon.stop();
    assert.equal(fs.existsSync(path.join(stateDir, 'daemon.json')), false);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Official Zero-CDP MCP App Side Pane Protocol & Per-View Binding
// ---------------------------------------------------------------------------

test('MCP App server serves aux_pane HTML, enforces per-view conversationId, and uses engine directly', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-test-'));
  const baseDir = path.join(tmpRoot, 'antigravity');
  const cid = 'conv-mcp-123456';
  const logDir = path.join(baseDir, 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Fix auth bug' }),
      JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Fixed auth bug in src/auth.mjs.' }),
    ].join('\n') + '\n',
  );

  const predictCalls = [];
  const fakeEngine = {
    model: 'gemini-helium-low',
    cancel: () => 1,
    async predict(args) {
      predictCalls.push(args);
      return {
        ok: true,
        suggestion: 'Run the auth unit tests',
        status: 'ok',
        reason: '',
        model: 'gemini-helium-low',
        cached: false,
        latencyMs: 12,
      };
    },
    async dispose() {},
  };

  const server = createMcpServer({
    engine: fakeEngine,
    stateDir: path.join(tmpRoot, 'state'),
    antigravityBaseDir: baseDir,
  });

  try {
    const init = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });
    assert.equal(init.result.capabilities.resources !== undefined, true);
    assert.equal(init.result.capabilities.tools !== undefined, true);

    const resRead = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: APP_URI },
    });
    const html = resRead.result.contents[0].text;
    assert.equal(resRead.result.contents[0].mimeType, APP_MIME);
    assert.match(html, /applyDocumentTheme/);
    assert.match(html, /applyHostStyleVariables/);
    assert.match(html, /inflightToolCall/);
    assert.match(html, /event\.source !== window\.parent/);

    const toolList = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const openTool = toolList.result.tools.find((t) => t.name === 'open_ghost_pane');
    assert.equal(openTool._meta.ui.resourceUri, APP_URI);
    assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane');

    // Missing conversationId must NOT fall back to any global active-session.json
    const missingCid = await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'ghost_predict', arguments: { viewId: 'view-a' } },
    });
    assert.equal(missingCid.result.isError, true);

    // Explicit per-view conversationId + safetyProfile works cleanly
    const predicted = await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'ghost_predict',
        arguments: { viewId: 'view-a', conversationId: cid, safetyProfile: 'strict-catalog' },
      },
    });
    assert.equal(predicted.result.structuredContent.suggestion, 'Run the auth unit tests');
    assert.equal(predicted.result.structuredContent.safetyProfile, 'strict-catalog');
    assert.equal(predictCalls.length, 1);
    assert.equal(predictCalls[0].profile, 'strict-catalog');
  } finally {
    await server.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. CLI launcher, plugin installer/uninstaller (temp target only), and manifests
// ---------------------------------------------------------------------------

test('CLI launch-desktop --dry-run has zero --remote-allow-origins and install/uninstall work in temp dir', () => {
  const cliPath = path.join(REPO_ROOT, 'bin/agy-ghost.mjs');
  const dryLaunch = spawnSync(process.execPath, [cliPath, 'launch-desktop', '--dry-run'], {
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.equal(dryLaunch.status, 0);
  assert.match(dryLaunch.stdout, /--remote-debugging-port=0/);
  assert.doesNotMatch(dryLaunch.stdout, /--remote-allow-origins/);

  const tmpPluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plugin-install-'));
  const target = path.join(tmpPluginRoot, 'agy-ghost');
  try {
    const inst = spawnSync(process.execPath, [cliPath, 'install-plugin', '--target', target], {
      encoding: 'utf8',
      timeout: 3000,
    });
    assert.equal(inst.status, 0);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(target, 'plugin.json')), true);

    const uninst = spawnSync(process.execPath, [cliPath, 'uninstall', '--target', target], {
      encoding: 'utf8',
      timeout: 3000,
    });
    assert.equal(uninst.status, 0);
    assert.equal(fs.existsSync(target), false);
  } finally {
    fs.rmSync(tmpPluginRoot, { recursive: true, force: true });
  }

  // Manifest JSON hygiene check (must comply with official agy plugin validate --strict)
  const pluginManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  const hooksManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
  const mcpManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  const sidecarManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'sidecars/agy_ghost/sidecar.json'), 'utf8'));
  assert.equal(pluginManifest.name, 'agy-ghost');
  assert.equal(pluginManifest.displayName, 'Agy Ghost');
  assert.equal(pluginManifest.logo, 'assets/logo.svg');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, pluginManifest.logo)), true);
  assert.equal('license' in pluginManifest, false);
  assert.equal(Array.isArray(hooksManifest['agy-ghost'].Stop), true);
  assert.equal(Array.isArray(hooksManifest['agy-ghost'].PreInvocation), true);
  assert.equal(hooksManifest['agy-ghost'].PreInvocation[0].command, 'node ./scripts/hook-notify.mjs');
  assert.equal(hooksManifest['agy-ghost'].Stop[0].command, 'node ./scripts/hook-notify.mjs');
  assert.equal(mcpManifest.mcpServers['agy-ghost'].command, 'node');
  assert.equal(mcpManifest.mcpServers['agy-ghost'].env.AGY_GHOST_STATE_DIR, '${PLUGIN_DATA}');
  assert.equal(sidecarManifest.command, 'node');

  // Execute the actual hooks.json relative commands from plugin root (fail-open contract)
  for (const [evName, expectedOut] of [
    ['PreInvocation', '{}'],
    ['Stop', '{"decision":"allow"}'],
  ]) {
    const res = spawnSync('sh', ['-c', hooksManifest['agy-ghost'][evName][0].command], {
      cwd: REPO_ROOT,
      input: JSON.stringify({ hookEventName: evName, conversationId: 'conv-hook-run', transcriptPath: '' }),
      encoding: 'utf8',
      timeout: 4000,
    });
    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), expectedOut);
  }
});

// ---------------------------------------------------------------------------
// 7. Regression tests for QA/Security Audit (#35)
// ---------------------------------------------------------------------------

test('CLI install-plugin & uninstall refuse to delete arbitrary non-agy-ghost directories', () => {
  const cliPath = path.join(REPO_ROOT, 'bin/agy-ghost.mjs');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-'));
  const victimDir = path.join(tmpRoot, 'important-dir');
  const otherPluginDir = path.join(tmpRoot, 'other-plugin');
  const copiedDir = path.join(tmpRoot, 'agy-ghost-copy');
  fs.mkdirSync(victimDir, { recursive: true });
  fs.writeFileSync(path.join(victimDir, 'keep.txt'), 'precious');
  fs.mkdirSync(otherPluginDir, { recursive: true });
  fs.writeFileSync(path.join(otherPluginDir, 'plugin.json'), JSON.stringify({ name: 'other-plugin' }));

  try {
    for (const badTarget of [victimDir, otherPluginDir]) {
      const r1 = spawnSync(process.execPath, [cliPath, 'install-plugin', '--target', badTarget], { encoding: 'utf8' });
      assert.equal(r1.status, 1);
      const r2 = spawnSync(process.execPath, [cliPath, 'uninstall', '--target', badTarget], { encoding: 'utf8' });
      assert.equal(r2.status, 1);
      assert.equal(fs.existsSync(badTarget), true);
    }
    assert.equal(fs.readFileSync(path.join(victimDir, 'keep.txt'), 'utf8'), 'precious');

    // Legitimate --copy install + uninstall succeeds because plugin.json name === 'agy-ghost'
    const cpInst = spawnSync(process.execPath, [cliPath, 'install-plugin', '--copy', '--target', copiedDir], { encoding: 'utf8' });
    assert.equal(cpInst.status, 0);
    const cpUninst = spawnSync(process.execPath, [cliPath, 'uninstall', '--target', copiedDir], { encoding: 'utf8' });
    assert.equal(cpUninst.status, 0);
    assert.equal(fs.existsSync(copiedDir), false);

    // Ancestor symlink resolving to REPO_ROOT must be refused!
    const parentLink = path.join(tmpRoot, 'repo-parent-link');
    fs.symlinkSync(path.dirname(REPO_ROOT), parentLink, 'dir');
    const viaAncestor = path.join(parentLink, path.basename(REPO_ROOT));
    const ancRes = spawnSync(process.execPath, [cliPath, 'uninstall', '--target', viaAncestor], { encoding: 'utf8' });
    assert.equal(ancRes.status, 1);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'plugin.json')), true);

    // Case-variant APFS path resolving to REPO_ROOT inode must also be refused!
    const caseVariant = path.join(path.dirname(REPO_ROOT), path.basename(REPO_ROOT).toUpperCase());
    if (fs.existsSync(caseVariant)) {
      const caseRes = spawnSync(process.execPath, [cliPath, 'uninstall', '--target', caseVariant], { encoding: 'utf8' });
      assert.equal(caseRes.status, 1);
      assert.equal(fs.existsSync(path.join(REPO_ROOT, 'plugin.json')), true);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v2 hardenings: DOM-reused editor conversation switch & missing CDP executionContextId fail closed', async () => {
  // 1. DOM-reused editor whose data-cascade-id changes before reconcile() must NOT accept stale suggestion
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-reuse-1111' });
  let inserted = 0;
  pane.editor.addEventListener('beforeinput', () => { inserted += 1; });
  const rt = h.mount();
  pane.editor.focus();
  rt.deliverSuggestion({
    requestId: '',
    paneKey: 'main|conv-reuse-1111',
    conversationId: 'conv-reuse-1111',
    ok: true,
    suggestion: 'Stale conv-1111 suggestion',
  });
  // Mutate conversation attribute directly (simulating React DOM reuse before reconcile runs)
  pane.container.setAttribute('data-cascade-id', 'conv-reuse-2222');
  assert.equal(rt.acceptSuggestion(pane.editor), false);
  assert.equal(inserted, 0);
  rt.cleanup();

  // 2. CdpTargetSession rejects Runtime.bindingCalled when executionContextId is missing or mismatched
  let wsInstance = null;
  const received = [];
  class MockWs {
    constructor() {
      wsInstance = this;
      this._listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(t, fn) { if (!this._listeners.has(t)) this._listeners.set(t, new Set()); this._listeners.get(t).add(fn); }
    _emit(t, ev) { for (const fn of this._listeners.get(t) || []) fn(ev); }
    send(raw) {
      const m = JSON.parse(raw);
      let result = {};
      if (m.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'f1' } } };
      if (m.method === 'Page.createIsolatedWorld') result = { executionContextId: 99 };
      queueMicrotask(() => this._emit('message', { data: JSON.stringify({ id: m.id, result }) }));
    }
    close() { this._emit('close', {}); }
  }
  const session = new CdpTargetSession({
    targetId: 'p1',
    wsUrl: 'ws://127.0.0.1:54321/devtools/page/p1',
    WebSocketImpl: MockWs,
  });
  await session.connect();
  await session.attachIsolatedRuntime({
    runtimeScript: 'void 0;',
    onRequest: (req) => received.push(req),
  });
  const payload = JSON.stringify({ requestId: 'r1', conversationId: 'c1', paneKey: 'main|c1', action: 'prewarm', turns: [] });
  // Missing executionContextId -> dropped
  wsInstance._emit('message', { data: JSON.stringify({ method: 'Runtime.bindingCalled', params: { name: '__agyGhostRequest', payload } }) });
  // Wrong executionContextId (main world = 1) -> dropped
  wsInstance._emit('message', { data: JSON.stringify({ method: 'Runtime.bindingCalled', params: { name: '__agyGhostRequest', executionContextId: 1, payload } }) });
  // Exact isolatedContextId (99) -> accepted
  wsInstance._emit('message', { data: JSON.stringify({ method: 'Runtime.bindingCalled', params: { name: '__agyGhostRequest', executionContextId: 99, payload } }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(received.length, 1);
  assert.equal(received[0].requestId, 'r1');
  await session.cleanupAndClose();
});

test('Strict transcriptPath validation blocks spoofed paths across hook, daemon, and MCP server', async () => {
  // Hook: artifactDirectoryPath in Desktop antigravity/ must NOT whitelist arbitrary transcriptPath
  assert.equal(
    isDesktopTranscriptPath('/tmp/evil.jsonl', '/Users/alice/.gemini/antigravity/artifacts'),
    false,
  );
  assert.equal(
    isDesktopTranscriptPath('', '/Users/alice/.gemini/antigravity/artifacts'),
    true,
  );

  // Daemon: Stop hook with forged transcriptPath must be rejected without calling engine.predict
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tpath-'));
  const baseDir = path.join(tmpDir, 'antigravity');
  const stateDir = path.join(tmpDir, 'state');
  const predictCalls = [];
  const fakeEngine = {
    model: 'gemini-helium-low',
    prewarm: async () => ({ warmed: true }),
    cancel: () => 0,
    predict: async (args) => { predictCalls.push(args); return { ok: true, suggestion: 'Run the unit tests', status: 'ok', latencyMs: 1 }; },
    dispose: async () => {},
  };
  const daemon = new AgyGhostDaemon({ stateDir, antigravityBaseDir: baseDir, cdpEnabled: false, engine: fakeEngine, logger: () => {} });
  try {
    const rejected = await daemon.handleHookPayload({
      event: 'Stop',
      conversationId: 'conv-valid-1234',
      transcriptPath: '/etc/hosts',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
    });
    assert.equal(rejected, null);
    assert.equal(predictCalls.length, 0);

    // MCP: poisoned sessions/<cid>.json transcriptPath is ignored in favor of canonical Desktop path
    const cid = 'conv-valid-1234';
    const sessionsDir = path.join(stateDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, `${cid}.json`),
      JSON.stringify({ conversationId: cid, transcriptPath: '/etc/hosts', updatedAt: Date.now() }),
    );
    const server = createMcpServer({ engine: fakeEngine, stateDir, antigravityBaseDir: baseDir });
    const res = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ghost_predict', arguments: { viewId: 'v1', conversationId: cid } },
    });
    assert.equal(res.result.structuredContent.reason, 'transcript_not_found');
    assert.equal(predictCalls.length, 0);
    await server.dispose();
  } finally {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Late canceled CDP response with unknown requestId is dropped without overwriting pane state', () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-cancel-1234' });
  const rt = h.mount();
  pane.editor.focus();

  // Deliver valid live push first
  rt.deliverSuggestion({
    requestId: '',
    paneKey: 'main|conv-cancel-1234',
    conversationId: 'conv-cancel-1234',
    ok: true,
    suggestion: 'Fresh suggestion',
  });
  assert.equal(rt.getPaneState(pane.editor).currentSuggestion, 'Fresh suggestion');

  // Late response carrying a canceled/untracked requestId must be dropped!
  rt.deliverSuggestion({
    requestId: 'pred-canceled-999',
    paneKey: 'main|conv-cancel-1234',
    conversationId: 'conv-cancel-1234',
    ok: true,
    suggestion: 'Stale canceled suggestion',
  });
  assert.equal(rt.getPaneState(pane.editor).currentSuggestion, 'Fresh suggestion');
  rt.cleanup();
});

test('CDP client enforces redirect:error, port pinning, syncTargets serialization, and post-attach dispose guard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cdp-sync-'));
  fs.chmodSync(tmpDir, 0o700);
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  fs.writeFileSync(portFile, '54321\n/devtools/browser/test-uuid\n', { mode: 0o600 });

  let fetchCalls = 0;
  let seenRedirect = '';
  const fetchImpl = async (url, opts) => {
    fetchCalls += 1;
    seenRedirect = opts?.redirect || '';
    return {
      ok: true,
      async json() {
        return [
          { id: 'good', type: 'page', url: 'https://antigravity.local/c/1', webSocketDebuggerUrl: 'ws://127.0.0.1:54321/devtools/page/good' },
          { id: 'wrong-port', type: 'page', url: 'https://antigravity.local/c/2', webSocketDebuggerUrl: 'ws://127.0.0.1:59999/devtools/page/bad' },
        ];
      },
    };
  };

  class SlowMockWs {
    constructor() {
      this._listeners = new Map();
      setTimeout(() => this._emit('open', {}), 10);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    _emit(type, ev) { for (const fn of this._listeners.get(type) || []) fn(ev); }
    send(raw) {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'top' } } };
      if (msg.method === 'Page.createIsolatedWorld') result = { executionContextId: 7 };
      setTimeout(() => this._emit('message', { data: JSON.stringify({ id: msg.id, result }) }), 5);
    }
    close() { this._emit('close', {}); }
  }

  const client = new CdpClient({ portFile, fetchImpl, WebSocketImpl: SlowMockWs, pollIntervalMs: 0 });
  try {
    // Concurrent syncTargets() shares one in-flight run & pins port
    const [n1, n2] = await Promise.all([client.syncTargets(), client.syncTargets()]);
    assert.equal(seenRedirect, 'error');
    assert.equal(fetchCalls, 1);
    assert.equal(n1, 1);
    assert.equal(n2, 1);
    assert.equal(client.sessions.has('good'), true);
    assert.equal(client.sessions.has('wrong-port'), false);
    await client.dispose();

    // Dispose mid-attach must not leave leaked sessions stored
    const client2 = new CdpClient({ portFile, fetchImpl, WebSocketImpl: SlowMockWs, pollIntervalMs: 0 });
    const syncP = client2.syncTargets();
    await client2.dispose();
    await syncP;
    assert.equal(client2.sessions.size, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Daemon regenerates loose-mode hook-token and protects newer PID daemon.json on stop', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tok-pid-'));
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const leakedToken = 'a'.repeat(64);
  const tokenPath = path.join(stateDir, 'hook-token');
  fs.writeFileSync(tokenPath, `${leakedToken}\n`, { mode: 0o644 });
  fs.chmodSync(tokenPath, 0o644);

  try {
    const ensured = ensureStateDirAndToken(stateDir);
    assert.notEqual(ensured.token, leakedToken, 'loose 0644 token must be rotated');
    assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);

    const fakeEngine = { prewarm: async () => ({}), cancel: () => 0, predict: async () => ({ ok: false }), dispose: async () => {} };
    const daemon = new AgyGhostDaemon({ stateDir, cdpEnabled: false, engine: fakeEngine, logger: () => {} });
    await daemon.start();
    // Simulate a newer daemon overwriting daemon.json with a different PID
    fs.writeFileSync(path.join(stateDir, 'daemon.json'), JSON.stringify({ pid: process.pid + 99999, port: 44444 }));
    await daemon.stop();
    const remaining = JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'));
    assert.equal(remaining.pid, process.pid + 99999);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Auto-predicts on idle existing chats after dwell and restores cached ghost in 0ms on switch back', async () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-chat-aaaa' });
  const mdA = h.doc.createElement('div');
  mdA.setAttribute('data-markdown-root', 'true');
  mdA.textContent = 'Finished refactoring the parser module.';
  pane.container.appendChild(mdA);

  const api = h.mount({ idleDwellMs: 15 });
  try {
    // Wait past dwell for Chat A auto-predict
    await new Promise((r) => setTimeout(r, 40));
    const predA = h.requests.filter((r) => r.action === 'predict' && r.conversationId === 'conv-chat-aaaa');
    assert.equal(predA.length, 1);

    api.deliverSuggestion(JSON.stringify({
      requestId: predA[0].requestId,
      paneKey: predA[0].paneKey,
      conversationId: 'conv-chat-aaaa',
      ok: true,
      suggestion: 'Run the parser unit tests',
    }));
    assert.equal(pane.host.getAttribute('data-agy-ghost-active'), 'true');

    // Switch to existing idle Chat B
    pane.container.setAttribute('data-cascade-id', 'conv-chat-bbbb');
    mdA.textContent = 'Updated the database index migration.';
    api.reconcile();
    assert.equal(pane.host.getAttribute('data-agy-ghost-active'), null);
    await new Promise((r) => setTimeout(r, 40));
    const predB = h.requests.filter((r) => r.action === 'predict' && r.conversationId === 'conv-chat-bbbb');
    assert.equal(predB.length, 1);
    api.deliverSuggestion(JSON.stringify({
      requestId: predB[0].requestId,
      paneKey: predB[0].paneKey,
      conversationId: 'conv-chat-bbbb',
      ok: false,
      suggestion: '',
      reason: 'none',
    }));

    // Switch back to Chat A -> 0ms instant restore from cache, zero extra predict calls
    pane.container.setAttribute('data-cascade-id', 'conv-chat-aaaa');
    mdA.textContent = 'Finished refactoring the parser module.';
    api.reconcile();
    assert.equal(pane.host.getAttribute('data-agy-ghost-active'), 'true');
    assert.equal(api.getPaneState(pane.editor).currentSuggestion, 'Run the parser unit tests');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.requests.filter((r) => r.action === 'predict' && r.conversationId === 'conv-chat-aaaa').length, 1);

    // Switch back to Chat B (NONE cached) -> zero loop re-requests
    pane.container.setAttribute('data-cascade-id', 'conv-chat-bbbb');
    mdA.textContent = 'Updated the database index migration.';
    api.reconcile();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.requests.filter((r) => r.action === 'predict' && r.conversationId === 'conv-chat-bbbb').length, 1);
  } finally {
    api.cleanup();
  }
});

test('Ghost suggestion persists after accepting or typing and deleting back to empty; background switch caches in 0ms', async () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-persist-1111' });
  const md = h.doc.createElement('div');
  md.setAttribute('data-markdown-root', 'true');
  md.textContent = 'Implemented the retry handler.';
  pane.container.appendChild(md);
  pane.editor.addEventListener('beforeinput', (ev) => { pane.editor.textContent = ev.data; });

  const api = h.mount({ idleDwellMs: 10 });
  try {
    pane.editor.focus();
    await new Promise((r) => setTimeout(r, 30));
    const req1 = h.requests.find((r) => r.action === 'predict' && r.conversationId === 'conv-persist-1111');
    assert.ok(req1);

    // Switch away to Chat B BEFORE req1 returns!
    pane.container.setAttribute('data-cascade-id', 'conv-other-2222');
    md.textContent = 'Another thread reply.';
    api.reconcile();

    // req1 finishes in background -> must NOT overwrite Chat B, must save to cache
    api.deliverSuggestion(JSON.stringify({
      requestId: req1.requestId,
      paneKey: req1.paneKey,
      conversationId: 'conv-persist-1111',
      ok: true,
      suggestion: 'Run the retry unit tests',
    }));
    assert.equal(pane.host.getAttribute('data-agy-ghost-active'), null);

    // Switch back to Chat A -> 0ms instant restore!
    pane.container.setAttribute('data-cascade-id', 'conv-persist-1111');
    md.textContent = 'Implemented the retry handler.';
    api.reconcile();
    assert.equal(pane.host.getAttribute('data-agy-ghost-active'), 'true');

    // Press ArrowRight to accept into editable draft
    h.doc.dispatchEvent(h.makeKeyEvent('ArrowRight', { target: pane.editor }));
    assert.equal(pane.editor.textContent, 'Run the retry unit tests');
    h.flushRaf();
    assert.equal(pane.host.getAttribute('data-agy-ghost-active'), null);

    // Delete the accepted draft back to empty -> ghost suggestion MUST reappear persistently like Codex!
    pane.editor.textContent = '';
    h.doc.dispatchEvent({ type: 'input', target: pane.editor });
    assert.equal(pane.host.getAttribute('data-agy-ghost-active'), 'true');
    assert.equal(api.getPaneState(pane.editor).currentSuggestion, 'Run the retry unit tests');

    // Only explicit Escape dismisses it for the rest of the turn
    h.doc.dispatchEvent(h.makeKeyEvent('Escape', { target: pane.editor }));
    assert.equal(pane.host.getAttribute('data-agy-ghost-active'), null);
  } finally {
    api.cleanup();
  }
});

test('Bare ArrowDown and Option+ArrowLeft/Right cycle 3 ranked candidates without colliding with Option+Down chat switch', () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-cycle-3333' });
  pane.editor.addEventListener('beforeinput', (ev) => { pane.editor.textContent = ev.data; });

  const api = h.mount();
  try {
    pane.editor.focus();
    api.deliverSuggestion({
      paneKey: 'main|conv-cycle-3333',
      conversationId: 'conv-cycle-3333',
      ok: true,
      suggestion: 'Run the full test suite and check coverage',
      candidates: [
        'Run the full test suite and check coverage',
        'Challenge the caching assumption and inspect failure paths',
        'Review the diff for anything we can simplify before committing',
      ],
    });
    const ov = pane.host.querySelector('.agy-ghost-overlay');
    assert.equal(ov.querySelector('.agy-ghost-cycle').textContent, '↓ 1/3');
    assert.equal(api.getPaneState(pane.editor).currentSuggestion, 'Run the full test suite and check coverage');

    // Option+Down must NOT be intercepted (belongs to Antigravity sidebar chat switch)
    const optDown = h.makeKeyEvent('ArrowDown', { altKey: true, target: pane.editor });
    h.doc.dispatchEvent(optDown);
    assert.equal(optDown.defaultPrevented, false);
    assert.equal(ov.querySelector('.agy-ghost-cycle').textContent, '↓ 1/3');

    // Bare ArrowDown -> angle #2
    h.doc.dispatchEvent(h.makeKeyEvent('ArrowDown', { target: pane.editor }));
    assert.equal(ov.querySelector('.agy-ghost-cycle').textContent, '↓ 2/3');
    assert.equal(api.getPaneState(pane.editor).currentSuggestion, 'Challenge the caching assumption and inspect failure paths');

    // Option+Left -> back to angle #1, Option+Left again -> wraps to angle #3
    h.doc.dispatchEvent(h.makeKeyEvent('ArrowLeft', { altKey: true, target: pane.editor }));
    assert.equal(ov.querySelector('.agy-ghost-cycle').textContent, '↓ 1/3');
    h.doc.dispatchEvent(h.makeKeyEvent('ArrowLeft', { altKey: true, target: pane.editor }));
    assert.equal(ov.querySelector('.agy-ghost-cycle').textContent, '↓ 3/3');

    // Bare ArrowRight inserts angle #3 into editable draft
    h.doc.dispatchEvent(h.makeKeyEvent('ArrowRight', { target: pane.editor }));
    assert.equal(pane.editor.textContent, 'Review the diff for anything we can simplify before committing');
  } finally {
    api.cleanup();
  }
});

test('Shows live loading percentage while prediction is in flight and replaces cleanly on delivery', async () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-load-4444' });
  const md = h.doc.createElement('div');
  md.setAttribute('data-markdown-root', 'true');
  md.textContent = 'Finished analyzing the strategy memo.';
  pane.container.appendChild(md);

  let fakeNow = 1000;
  const api = h.mount({ idleDwellMs: 5, loadingDelayMs: 50, nowFn: () => fakeNow });
  try {
    await new Promise((r) => setTimeout(r, 20));
    const req = h.requests.find((r) => r.action === 'predict' && r.conversationId === 'conv-load-4444');
    assert.ok(req);
    fakeNow = 2500;
    api.syncOverlays();
    const ov = pane.host.querySelector('.agy-ghost-overlay');
    assert.equal(ov.hidden, false);
    assert.match(ov.querySelector('.agy-ghost-text').textContent, /^Loading ghost prediction… \d+%$/);
    assert.equal(ov.querySelector('.agy-ghost-controls').hidden, true);

    api.deliverSuggestion(JSON.stringify({
      requestId: req.requestId,
      paneKey: req.paneKey,
      conversationId: 'conv-load-4444',
      ok: true,
      suggestion: 'Challenge the main assumption in section two',
      candidates: ['Challenge the main assumption in section two', 'Check the supporting numbers'],
      latencyMs: 2200,
    }));
    assert.equal(ov.querySelector('.agy-ghost-text').textContent, 'Challenge the main assumption in section two');
    assert.equal(ov.querySelector('.agy-ghost-controls').hidden, false);
    assert.equal(ov.querySelector('.agy-ghost-cycle').textContent, '↓ 1/2');
  } finally {
    api.cleanup();
  }
});

test('macOS LaunchAgent & Dock app builder escapes XML, never uses --remote-allow-origins, and protects foreign files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ghost-mac-test-'));
  try {
    const plistXml = buildLaunchAgentPlist({
      nodeBin: '/opt/node & bin/node',
      cliPath: '/tmp/my <app>/bin/agy-ghost.mjs',
      stateDir: path.join(tmp, 'agy-ghost'),
      effort: 'medium',
      homeDir: tmp,
    });
    assert.match(plistXml, /<string>com\.agy-ghost\.daemon<\/string>/);
    assert.match(plistXml, /\/opt\/node &amp; bin\/node/);
    assert.match(plistXml, /\/tmp\/my &lt;app&gt;\/bin\/agy-ghost\.mjs/);
    assert.match(plistXml, /<string>--effort<\/string>\s*<string>medium<\/string>/);
    assert.match(plistXml, /<key>SuccessfulExit<\/key>\s*<false\/>/);
    assert.equal(plistXml.includes('--remote-allow-origins'), false);

    const plistPath = path.join(tmp, 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
    const appDir = path.join(tmp, 'Applications');
    const stateDir = path.join(tmp, 'agy-ghost');
    const installRes = installMacService({
      nodeBin: process.execPath,
      cliPath: path.join(REPO_ROOT, 'bin', 'agy-ghost.mjs'),
      stateDir,
      plistPath,
      appDir,
      homeDir: tmp,
      pinDock: false,
      loadLaunchd: false,
    });
    assert.equal(fs.existsSync(installRes.plistPath), true);
    assert.equal(fs.existsSync(installRes.appPath), true);
    assert.equal(fs.existsSync(path.join(installRes.appPath, 'Contents', 'Info.plist')), true);
    const execPath = path.join(installRes.appPath, 'Contents', 'MacOS', 'AntigravityGhost');
    const execScript = fs.readFileSync(execPath, 'utf8');
    assert.equal(execScript.includes('--remote-debugging-port=0'), true);
    assert.equal(execScript.includes('--remote-allow-origins'), false);
    assert.equal((fs.statSync(execPath).mode & 0o111) !== 0, true);
    assert.equal((fs.statSync(installRes.logPath).mode & 0o077), 0);

    // Keep voice.txt on standard uninstall
    const voicePath = path.join(stateDir, 'voice.txt');
    fs.writeFileSync(voicePath, 'Be direct.\n', { mode: 0o600 });
    const uninstallRes = uninstallMacService({
      plistPath,
      appDir,
      stateDir,
      homeDir: tmp,
      unpinDock: false,
      unloadLaunchd: false,
    });
    assert.equal(uninstallRes.plistRemoved, true);
    assert.equal(uninstallRes.appRemoved, true);
    assert.equal(fs.existsSync(plistPath), false);
    assert.equal(fs.existsSync(installRes.appPath), false);
    assert.equal(fs.existsSync(voicePath), true);

    // Refuse to delete foreign plist or foreign app bundle
    fs.writeFileSync(plistPath, '<plist><dict><key>Label</key><string>com.other.app</string></dict></plist>');
    assert.throws(
      () => uninstallMacService({ plistPath, appDir, stateDir, homeDir: tmp, unpinDock: false, unloadLaunchd: false }),
      /not owned by com\.agy-ghost\.daemon/,
    );
    fs.unlinkSync(plistPath);

    const foreignApp = path.join(appDir, 'Antigravity Ghost.app');
    fs.mkdirSync(path.join(foreignApp, 'Contents'), { recursive: true });
    fs.writeFileSync(
      path.join(foreignApp, 'Contents', 'Info.plist'),
      `<plist><dict><key>CFBundleIdentifier</key><string>com.other.launcher</string></dict></plist>`,
    );
    assert.throws(
      () => uninstallMacService({ plistPath, appDir, stateDir, homeDir: tmp, unpinDock: false, unloadLaunchd: false }),
      new RegExp(`not owned by ${DOCK_APP_BUNDLE_ID.replace(/\./g, '\\.')}`),
    );

    // Custom Antigravity.app path override works without assuming /Applications/Antigravity.app
    const customApp = path.join(tmp, 'Custom', 'Antigravity.app');
    assert.equal(resolveAntigravityAppPath(customApp, tmp), customApp);
    const homeApp = path.join(tmp, 'Applications', 'Antigravity.app');
    fs.mkdirSync(homeApp, { recursive: true });
    if (!fs.existsSync('/Applications/Antigravity.app')) {
      assert.equal(resolveAntigravityAppPath('', tmp), homeApp);
    }

    // Dock XML index matching works for both URL-encoded and raw paths
    const sampleDockXml = `<plist><dict><key>persistent-apps</key><array>
      <dict><key>tile-data</key><dict><key>file-label</key><string>Safari</string><key>file-data</key><dict><key>_CFURLString</key><string>file:///Applications/Safari.app/</string></dict></dict></dict>
      <dict><key>tile-data</key><dict><key>file-label</key><string>Antigravity Ghost</string><key>file-data</key><dict><key>_CFURLString</key><string>file://${tmp.split('/').map(encodeURIComponent).join('/')}/Applications/Antigravity%20Ghost.app/</string></dict></dict></dict>
    </array></dict></plist>`;
    assert.deepEqual(findDockAppIndices(sampleDockXml, path.join(appDir, 'Antigravity Ghost.app')), [1]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CdpClient deduplicates repeated poll errors when Antigravity is closed', async () => {
  const logs = [];
  const client = new CdpClient({
    portFile: path.join(os.tmpdir(), `nonexistent-devtools-${Date.now()}`),
    pollIntervalMs: 15,
    logger: (ev, fields) => logs.push({ ev, fields }),
  });
  await client.start();
  await new Promise((r) => setTimeout(r, 70));
  await client.dispose();
  assert.equal(logs.filter((l) => l.ev === 'cdp_initial_sync_deferred').length, 1);
  assert.equal(logs.filter((l) => l.ev === 'cdp_poll_waiting').length, 0);
});

test('Unclean re-mount across isolated worlds sweeps stale overlays and prevents duplicate keydown handlers', () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-takeover-99' });
  const md = h.doc.createElement('div');
  md.setAttribute('data-markdown-root', 'true');
  md.textContent = 'Finished step one.';
  pane.container.appendChild(md);

  // Mount instance A in isolated world #1 (simulating daemon before SIGKILL)
  const apiA = h.mount({ idleDwellMs: 5000 });
  apiA.deliverSuggestion(JSON.stringify({
    conversationId: 'conv-takeover-99',
    ok: true,
    suggestion: 'Stale suggestion from dead daemon',
  }));
  assert.equal(pane.host.querySelectorAll('.agy-ghost-overlay').length, 1);

  // Mount instance B in a SEPARATE isolated world sharing the same DOM without calling apiA.cleanup()!
  const winB = { ...h.win, __agyGhostCleanup: undefined };
  const sandboxB = {
    window: winB,
    globalThis: winB,
    document: h.doc,
    Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    Event: h.win.Event,
    InputEvent: h.win.InputEvent,
    DataTransfer: h.win.DataTransfer,
    ClipboardEvent: h.win.ClipboardEvent,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(COMPOSER_GHOST_SRC, sandboxB);
  const apiB = winB.__agyGhostMount({
    window: winB,
    document: h.doc,
    requestFn: () => {},
    rafFn: (cb) => setTimeout(cb, 0),
    cancelRafFn: (id) => clearTimeout(id),
    idleDwellMs: 5000,
  });

  try {
    // Stale overlay from A was swept immediately on B mount
    assert.equal(h.doc.querySelectorAll('.agy-ghost-overlay').length, 0);
    apiB.deliverSuggestion(JSON.stringify({
      conversationId: 'conv-takeover-99',
      ok: true,
      suggestion: 'Fresh suggestion from restarted daemon',
    }));
    assert.equal(h.doc.querySelectorAll('.agy-ghost-overlay').length, 1);

    // Pressing ArrowRight inserts text ONCE via B (A was atomically terminated by takeover event)
    let insertCount = 0;
    pane.editor.addEventListener('beforeinput', (ev) => {
      insertCount++;
      pane.editor.textContent += ev.data;
    });
    pane.editor.focus();
    h.doc.dispatchEvent(h.makeKeyEvent('ArrowRight', { target: pane.editor }));
    assert.equal(insertCount, 1);
    assert.equal(pane.editor.textContent, 'Fresh suggestion from restarted daemon');
  } finally {
    apiB.cleanup();
  }
});

test('Client loading watchdog clears stuck in-flight indicator after sleep or daemon crash', async () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-watchdog-77' });
  const md = h.doc.createElement('div');
  md.setAttribute('data-markdown-root', 'true');
  md.textContent = 'Ready for next check.';
  pane.container.appendChild(md);

  let fakeNow = 1000;
  const api = h.mount({ idleDwellMs: 5, loadingDelayMs: 50, inflightTimeoutMs: 500, nowFn: () => fakeNow });
  try {
    await new Promise((r) => setTimeout(r, 20));
    fakeNow = 1200;
    api.syncOverlays();
    const ov = pane.host.querySelector('.agy-ghost-overlay');
    assert.equal(ov.hidden, false);
    assert.match(ov.querySelector('.agy-ghost-text').textContent, /^Loading ghost prediction… \d+%$/);

    // Simulate sleep/daemon crash: clock jumps past inflightTimeoutMs with no response
    fakeNow = 2500;
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(ov.hidden, true);
    assert.equal(api.getPaneState(pane.editor).inflightReqId, '');
  } finally {
    api.cleanup();
  }
});

test('CdpClient recovers cleanly from sleep-wake zombie sockets and Antigravity restart onto a new port', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ghost-lifecycle-'));
  const portFile = path.join(tmp, 'DevToolsActivePort');
  let activePort = 41001;
  let freezeProbe = false;
  let wsConnectCount = 0;
  let wakeCalls = 0;
  const logs = [];
  let fakeNow = 10000;

  const writePort = (port) => {
    fs.writeFileSync(portFile, `${port}\n/devtools/browser/test\n`, { mode: 0o600 });
    fs.chmodSync(portFile, 0o600);
  };
  writePort(activePort);

  class LifecycleMockWs {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this._listeners = new Map();
      wsConnectCount++;
      setTimeout(() => this._emit('open', {}), 0);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    _emit(type, ev) {
      for (const fn of this._listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Page.getFrameTree') {
        setTimeout(() => this._emit('message', { data: JSON.stringify({ id: msg.id, result: { frameTree: { frame: { id: 'F1' } } } }) }), 0);
      } else if (msg.method === 'Page.createIsolatedWorld') {
        setTimeout(() => this._emit('message', { data: JSON.stringify({ id: msg.id, result: { executionContextId: 42 } }) }), 0);
      } else if (msg.method === 'Runtime.evaluate' && String(msg.params?.expression || '').includes('__agyGhostDeliver')) {
        if (freezeProbe) return; // Simulate half-open zombie socket after macOS sleep!
        setTimeout(() => this._emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: 1 } } }) }), 0);
      } else {
        setTimeout(() => this._emit('message', { data: JSON.stringify({ id: msg.id, result: {} }) }), 0);
      }
    }
    close() {
      this.readyState = 3;
      this._emit('close', {});
    }
  }

  const client = new CdpClient({
    portFile,
    runtimeScript: '// noop',
    WebSocketImpl: LifecycleMockWs,
    pollIntervalMs: 30,
    wakeThresholdMs: 5000,
    nowFn: () => fakeNow,
    onWake: () => { wakeCalls++; },
    fetchImpl: async (url) => {
      assert.ok(url.startsWith(`http://127.0.0.1:${activePort}/json/list`));
      return {
        ok: true,
        status: 200,
        json: async () => [{
          id: 'TARGET-MAIN',
          type: 'page',
          url: 'https://antigravity.local/',
          webSocketDebuggerUrl: `ws://127.0.0.1:${activePort}/devtools/page/TARGET-MAIN`,
        }],
      };
    },
    logger: (ev, fields) => logs.push({ ev, fields }),
  });

  try {
    await client.start();
    assert.equal(wsConnectCount, 1);
    assert.equal(client.sessions.get('TARGET-MAIN')?.wsUrl, 'ws://127.0.0.1:41001/devtools/page/TARGET-MAIN');

    const waitFor = async (fn, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!fn() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    // 1. Simulate macOS sleep-wake where existing socket goes zombie (unresponsive to probe)
    freezeProbe = true;
    // Patch probe timeout via fast override on existing session so test completes quickly
    const zombieSession = client.sessions.get('TARGET-MAIN');
    const origProbe = zombieSession.probe.bind(zombieSession);
    zombieSession.probe = () => origProbe(40);
    fakeNow += 60000; // 60s sleep jump
    await waitFor(() => wakeCalls >= 1 && logs.some((l) => l.ev === 'cdp_stale_session_evicted') && wsConnectCount >= 2 && client.sessions.has('TARGET-MAIN'));
    freezeProbe = false;
    assert.ok(wakeCalls >= 1);
    assert.ok(logs.some((l) => l.ev === 'cdp_sleep_wake_detected'));
    assert.ok(logs.some((l) => l.ev === 'cdp_stale_session_evicted'));
    assert.ok(wsConnectCount >= 2);

    // 2. Simulate Antigravity quit (port file removed) then restart onto a new ephemeral port
    fs.unlinkSync(portFile);
    const oldSession = client.sessions.get('TARGET-MAIN');
    oldSession.close?.();
    oldSession.ws.close();
    await waitFor(() => client.sessions.size === 0);
    assert.equal(client.sessions.size, 0);

    activePort = 42002;
    writePort(activePort);
    await waitFor(() => client.sessions.get('TARGET-MAIN')?.wsUrl === 'ws://127.0.0.1:42002/devtools/page/TARGET-MAIN');
    assert.equal(client.sessions.get('TARGET-MAIN')?.wsUrl, 'ws://127.0.0.1:42002/devtools/page/TARGET-MAIN');
  } finally {
    await client.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Transient timeout error does not poison noneFingerprints; switching away and back retries cleanly', async () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-timeout-11' });
  const md = h.doc.createElement('div');
  md.setAttribute('data-markdown-root', 'true');
  md.textContent = 'Finished checking the document.';
  pane.container.appendChild(md);

  const api = h.mount({ idleDwellMs: 5 });
  try {
    await new Promise((r) => setTimeout(r, 20));
    const req1 = h.requests.find((r) => r.action === 'predict' && r.conversationId === 'conv-timeout-11');
    assert.ok(req1);

    // Deliver transient timeout error (reason is human text, NOT literal "error")
    api.deliverSuggestion(JSON.stringify({
      requestId: req1.requestId,
      paneKey: req1.paneKey,
      conversationId: 'conv-timeout-11',
      ok: false,
      status: 'error',
      reason: 'agy turn timed out',
      suggestion: '',
      candidates: [],
    }));
    // Staying on the same chat does not loop-retry
    const countAfterErr = h.requests.filter((r) => r.action === 'predict' && r.conversationId === 'conv-timeout-11').length;
    api.reconcile();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.requests.filter((r) => r.action === 'predict' && r.conversationId === 'conv-timeout-11').length, countAfterErr);

    // Switch away to another chat, then back -> retries cleanly because noneFingerprints was NOT poisoned
    pane.container.setAttribute('data-cascade-id', 'conv-other-22');
    api.reconcile();
    pane.container.setAttribute('data-cascade-id', 'conv-timeout-11');
    api.reconcile();
    await new Promise((r) => setTimeout(r, 25));
    const reqs = h.requests.filter((r) => r.action === 'predict' && r.conversationId === 'conv-timeout-11');
    assert.equal(reqs.length, countAfterErr + 1);

    const req2 = reqs[reqs.length - 1];
    api.deliverSuggestion(JSON.stringify({
      requestId: req2.requestId,
      paneKey: req2.paneKey,
      conversationId: 'conv-timeout-11',
      ok: true,
      status: 'ok',
      suggestion: 'Review section three for missing edge cases',
      candidates: ['Review section three for missing edge cases'],
    }));
    const ov = pane.host.querySelector('.agy-ghost-overlay');
    assert.equal(ov.hidden, false);
    assert.equal(ov.querySelector('.agy-ghost-text').textContent, 'Review section three for missing edge cases');
  } finally {
    api.cleanup();
  }
});

test('Timeout shows a brief retryable notice with clickable retry button and new-chat cid change is not throttled from prewarm', async () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: '' }); // Brand-new chat without conversationId yet
  const md = h.doc.createElement('div');
  md.setAttribute('data-markdown-root', 'true');
  md.textContent = 'Initial reply complete.';
  pane.container.appendChild(md);

  let fakeNow = 1000;
  const api = h.mount({ idleDwellMs: 5, noticeDurationMs: 5000, nowFn: () => fakeNow });
  try {
    // 1. Pressing Enter on a brand-new chat prewarms main|idx:0; once real cid appears 200ms later, prewarm is NOT throttled
    pane.editor.textContent = 'Start new task';
    pane.editor.focus();
    h.doc.dispatchEvent(h.makeKeyEvent('Enter', { target: pane.editor }));
    assert.equal(h.requests.filter((r) => r.action === 'prewarm').length, 1);
    assert.equal(h.requests[0].conversationId, '');

    pane.editor.textContent = '';
    pane.container.setAttribute('data-cascade-id', 'conv-newchat-8888');
    const cancelBtn = h.doc.createElement('button');
    cancelBtn.setAttribute('data-tooltip-id', 'input-send-button-cancel-tooltip');
    pane.container.appendChild(cancelBtn);
    fakeNow = 1200;
    api.reconcile();
    const prewarms = h.requests.filter((r) => r.action === 'prewarm');
    assert.equal(prewarms.length, 2);
    assert.equal(prewarms[1].conversationId, 'conv-newchat-8888');

    // Finish generating -> triggers predict
    cancelBtn.hidden = true;
    fakeNow = 1500;
    api.reconcile();
    const req1 = h.requests.find((r) => r.action === 'predict' && r.conversationId === 'conv-newchat-8888');
    assert.ok(req1);

    // 2. Deliver timeout error -> shows brief notice + clickable retry button
    api.deliverSuggestion(JSON.stringify({
      requestId: req1.requestId,
      paneKey: req1.paneKey,
      conversationId: 'conv-newchat-8888',
      ok: false,
      status: 'error',
      reason: 'agy turn timed out',
      suggestion: '',
      candidates: [],
    }));
    const ov = pane.host.querySelector('.agy-ghost-overlay');
    assert.equal(ov.hidden, false);
    assert.equal(ov.querySelector('.agy-ghost-text').textContent, 'Ghost prediction timed out');
    const retryBtn = ov.querySelector('.agy-ghost-retry');
    assert.equal(retryBtn.hidden, false);

    // 3. Clicking retry button fires a fresh predict request immediately
    retryBtn.dispatchEvent({ type: 'mousedown', target: retryBtn, preventDefault() {}, stopPropagation() {} });
    const preds = h.requests.filter((r) => r.action === 'predict' && r.conversationId === 'conv-newchat-8888');
    assert.equal(preds.length, 2);
  } finally {
    api.cleanup();
  }
});

test('Symlinked CLI and hook entrypoints execute directly via realpathSync (npm link / install-plugin)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-symlink-entry-'));
  try {
    const cliLink = path.join(tmp, 'agy-ghost-link.mjs');
    const hookLink = path.join(tmp, 'hook-link.mjs');
    fs.symlinkSync(path.join(REPO_ROOT, 'bin/agy-ghost.mjs'), cliLink);
    fs.symlinkSync(path.join(REPO_ROOT, 'scripts/hook-notify.mjs'), hookLink);

    const cliRes = spawnSync(process.execPath, [cliLink, '--help'], { encoding: 'utf8', timeout: 4000 });
    assert.equal(cliRes.status, 0);
    assert.match(cliRes.stdout, /agy-ghost doctor/);

    const hookRes = spawnSync(process.execPath, [hookLink], {
      input: JSON.stringify({ hookEventName: 'Stop', conversationId: 'conv-sym-1', transcriptPath: '' }),
      encoding: 'utf8',
      timeout: 4000,
    });
    assert.equal(hookRes.status, 0);
    assert.equal(hookRes.stdout.trim(), '{"decision":"allow"}');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Repeated standardized assistant footer does not collide fingerprints, and cleanup restores host inline styles', () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-footer-5555' });
  const footer = ' '.repeat(0) + 'All checks passed cleanly. Let me know if you want to proceed with the next verification step in this repository. '.repeat(4);

  const cancelBtn = h.doc.createElement('button');
  cancelBtn.setAttribute('data-tooltip-id', 'input-send-button-cancel-tooltip');
  pane.container.appendChild(cancelBtn);

  const api = h.mount({ idleDwellMs: 5000 });
  try {
    // Turn 1 finishes generating
    const user1 = h.doc.createElement('div');
    user1.setAttribute('data-testid', 'user-message-content');
    user1.textContent = 'Run checks';
    const asst1 = h.doc.createElement('div');
    asst1.setAttribute('data-markdown-root', 'true');
    asst1.textContent = `Fixed parser bug in auth.mjs.\n\n${footer}`;
    pane.container.appendChild(user1);
    pane.container.appendChild(asst1);
    cancelBtn.hidden = true;
    api.reconcile();
    const req1 = h.requests.find((r) => r.action === 'predict');
    assert.ok(req1);
    api.deliverSuggestion(JSON.stringify({
      requestId: req1.requestId,
      paneKey: req1.paneKey,
      conversationId: 'conv-footer-5555',
      ok: true,
      suggestion: 'Audit auth.mjs edge cases',
    }));

    // Force host minHeight mutation via scrollHeight > clientHeight
    const ov = pane.host.querySelector('.agy-ghost-overlay');
    ov.scrollHeight = 48;
    pane.editor.clientHeight = 24;
    api.syncOverlays();
    assert.equal(pane.host.style.position, 'relative');
    assert.equal(pane.host.style.minHeight, '48px');

    // Now Turn 2 has the SAME user prompt + SAME >300-char trailing footer, but different assistant body!
    cancelBtn.hidden = false;
    api.reconcile();
    const user2 = h.doc.createElement('div');
    user2.setAttribute('data-testid', 'user-message-content');
    user2.textContent = 'Run checks';
    const asst2 = h.doc.createElement('div');
    asst2.setAttribute('data-markdown-root', 'true');
    asst2.textContent = `Updated database pool backoff in db.mjs.\n\n${footer}`;
    pane.container.appendChild(user2);
    pane.container.appendChild(asst2);
    cancelBtn.hidden = true;
    api.reconcile();

    const preds = h.requests.filter((r) => r.action === 'predict');
    assert.equal(preds.length, 2, 'New turn with identical trailing footer must NOT reuse Turn 1 fingerprint');
    assert.equal(api.getPaneState(pane.editor).currentSuggestion, '');
  } finally {
    api.cleanup();
  }
  // Host styles must be cleanly restored after cleanup
  assert.equal(pane.host.style.position, 'static');
  assert.equal(pane.host.style.minHeight, '');
  assert.equal(pane.host.querySelectorAll('.agy-ghost-overlay').length, 0);
});

test('extractLatestTurn coalesces multi-fragment assistant turns, preserves full 4500-char action plans, and drops stale openingGoal in long chats', () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-plan-8888' });
  pane.userMsg.remove();
  pane.assistantMsg.remove();

  // Build a 5-turn conversation (so Turn 1's openingGoal is stale) ending with a 2-fragment 4500-char Neon action plan
  for (let i = 1; i <= 5; i++) {
    const u = h.doc.createElement('div');
    u.setAttribute('data-testid', 'user-message-content');
    u.textContent = i === 1 ? 'Obsolete turn one topic from yesterday' : `Follow-up turn ${i} on current task`;
    pane.container.appendChild(u);

    const a1 = h.doc.createElement('div');
    a1.setAttribute('data-markdown-root', 'true');
    a1.textContent = i === 5
      ? 'Reviewed all five modules cleanly. ' + 'Detailed architecture finding. '.repeat(110)
      : `Completed step ${i}.`;
    pane.container.appendChild(a1);

    if (i === 5) {
      const a2 = h.doc.createElement('div');
      a2.setAttribute('data-markdown-root', 'true');
      a2.textContent = 'Action Plan:\n1. Raise the last assistant cap to 6000 chars.\n2. Run the live Helium benchmark.';
      pane.container.appendChild(a2);
    }
  }

  const cancelBtn = h.doc.createElement('button');
  cancelBtn.setAttribute('data-tooltip-id', 'input-send-button-cancel-tooltip');
  pane.container.appendChild(cancelBtn);

  const api = h.mount({ idleDwellMs: 5000 });
  try {
    cancelBtn.hidden = true;
    api.reconcile();
    const req = h.requests.find((r) => r.action === 'predict');
    assert.ok(req, 'Expected predict request');
    assert.equal(req.openingGoal, '', 'Stale openingGoal must be dropped once conversation exceeds 4 user turns');
    const lastTurn = req.turns[req.turns.length - 1];
    assert.equal(lastTurn.role, 'assistant');
    assert.ok(lastTurn.text.length > 3500 && lastTurn.text.length <= 6000, `Expected full coalesced plan, got len=${lastTurn.text.length}`);
    assert.ok(lastTurn.text.includes('Reviewed all five modules cleanly.'), 'First assistant fragment must be coalesced');
    assert.ok(lastTurn.text.includes('Raise the last assistant cap to 6000 chars.'), 'Closing action plan fragment must be preserved');
  } finally {
    api.cleanup();
  }
});

test('CdpTargetSession fails closed on Runtime.evaluate exceptionDetails during mount and deliver', async () => {
  let throwOnDeliver = false;
  class ExceptionMockWs {
    constructor() {
      this._listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    _emit(type, ev) {
      for (const fn of this._listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'F1' } } };
      else if (msg.method === 'Page.createIsolatedWorld') result = { executionContextId: 7 };
      else if (msg.method === 'Runtime.evaluate') {
        if (String(msg.params?.expression || '').includes('THROW_ON_MOUNT') || throwOnDeliver) {
          result = { exceptionDetails: { text: 'Uncaught SyntaxError' } };
        } else {
          result = { result: { value: true } };
        }
      }
      queueMicrotask(() => this._emit('message', { data: JSON.stringify({ id: msg.id, result }) }));
    }
    close() { this._emit('close', {}); }
  }

  const badSession = new CdpTargetSession({
    targetId: 'page-err',
    wsUrl: 'ws://127.0.0.1:54321/devtools/page/err',
    WebSocketImpl: ExceptionMockWs,
  });
  await badSession.connect();
  await assert.rejects(
    () => badSession.attachIsolatedRuntime({ runtimeScript: 'THROW_ON_MOUNT', styleCss: '', onRequest: () => {} }),
    /CDP runtime injection exception/,
  );
  await badSession.cleanupAndClose();

  const goodSession = new CdpTargetSession({
    targetId: 'page-ok',
    wsUrl: 'ws://127.0.0.1:54321/devtools/page/ok',
    WebSocketImpl: ExceptionMockWs,
  });
  await goodSession.connect();
  await goodSession.attachIsolatedRuntime({ runtimeScript: 'void 0;', styleCss: '', onRequest: () => {} });
  assert.equal(await goodSession.deliver({ ok: true, suggestion: 'Run tests' }), true);
  throwOnDeliver = true;
  assert.equal(await goodSession.deliver({ ok: true, suggestion: 'Run tests' }), false);
  await goodSession.cleanupAndClose();
});

test('Headless non-CDP daemon defers cleanly to an active CDP daemon and skips duplicate Stop-hook inference', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-coexist-'));
  fs.chmodSync(tmpState, 0o700);
  let predictCalls = 0;
  const fakeEngine = {
    async predict() { predictCalls++; return { ok: true, suggestion: 'Run tests', status: 'ok', latencyMs: 1, cached: false }; },
    async prewarm() { return { warmed: true }; },
    async dispose() {},
  };

  // 1. Non-CDP daemon skips Stop-hook inference when cdpEnabled is false
  const headless = new AgyGhostDaemon({ stateDir: tmpState, cdpEnabled: false, engine: fakeEngine });
  await headless.start();
  const stopRes = await headless.handleHookPayload({
    event: 'Stop',
    conversationId: 'conv-coexist-11',
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
  });
  assert.equal(stopRes, null);
  assert.equal(predictCalls, 0);
  await headless.stop();

  // 2. When a live CDP daemon is recorded in daemon.json, a non-CDP sidecar defers instead of sending SIGTERM
  const keeper = spawnSync ? null : null;
  const { spawn: spawnChild } = await import('node:child_process');
  const dummyCdpProc = spawnChild(process.execPath, ['-e', '/* agy-ghost */ setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  try {
    fs.writeFileSync(
      path.join(tmpState, 'daemon.json'),
      JSON.stringify({ pid: dummyCdpProc.pid, host: '127.0.0.1', port: 59999, cdpEnabled: true }),
      { mode: 0o600 },
    );
    const logs = [];
    const sidecarDaemon = new AgyGhostDaemon({
      stateDir: tmpState,
      cdpEnabled: false,
      engine: fakeEngine,
      logger: (ev, fields) => logs.push({ ev, fields }),
    });
    const res = await sidecarDaemon.start();
    assert.equal(res.deferred, true);
    assert.equal(res.pid, dummyCdpProc.pid);
    assert.ok(logs.some((l) => l.ev === 'daemon_deferred_to_cdp'));
    // Dummy CDP process must still be alive (no SIGTERM sent)
    assert.doesNotThrow(() => process.kill(dummyCdpProc.pid, 0));
  } finally {
    try { dummyCdpProc.kill('SIGKILL'); } catch {}
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('Mock-host execution of real MCP Side Pane app.html prevents draft overwrite, double-send, stale profile reset, and supports cancel', async () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'adapters/mcp-sidepane/ui/app.html'), 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'app.html must contain inline script');

  const makeCtrl = (id, tag = 'button') => {
    const el = new MockElement(tag);
    el.id = id;
    el.value = '';
    el.disabled = false;
    el.classList = {
      _set: new Set(id === 'cancel-btn' ? ['hidden'] : []),
      toggle(cls, force) {
        if (force === undefined) {
          if (this._set.has(cls)) this._set.delete(cls);
          else this._set.add(cls);
        } else if (force) this._set.add(cls);
        else this._set.delete(cls);
      },
      contains(cls) { return this._set.has(cls); },
    };
    Object.defineProperty(el, 'innerHTML', {
      get() { return ''; },
      set() { el.children = []; },
    });
    return el;
  };

  const els = new Map([
    ['status-pill', makeCtrl('status-pill', 'span')],
    ['conv-select', makeCtrl('conv-select', 'select')],
    ['refresh-convs-btn', makeCtrl('refresh-convs-btn')],
    ['prof-constrained', makeCtrl('prof-constrained')],
    ['prof-strict', makeCtrl('prof-strict')],
    ['cancel-btn', makeCtrl('cancel-btn')],
    ['predict-btn', makeCtrl('predict-btn')],
    ['draft-input', makeCtrl('draft-input', 'textarea')],
    ['prediction-meta', makeCtrl('prediction-meta', 'div')],
    ['send-btn', makeCtrl('send-btn')],
    ['context-btn', makeCtrl('context-btn')],
    ['copy-btn', makeCtrl('copy-btn')],
  ]);

  const posted = [];
  const winListeners = new Map();
  const mockParent = { postMessage(msg) { posted.push(msg); } };
  const mockWin = {
    parent: mockParent,
    __AGY_GHOST_RPC_TIMEOUT_MS: 5000,
    __AGY_GHOST_PREDICT_TIMEOUT_MS: 5000,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
  };
  const deliverFromHost = (data) => {
    for (const fn of winListeners.get('message') || []) fn({ source: mockParent, data });
  };
  const mockDoc = {
    documentElement: { dataset: {}, style: { setProperty() {} } },
    getElementById: (id) => els.get(id) || null,
    createElement: (tag) => makeCtrl('', tag),
  };

  vm.runInNewContext(scriptMatch[1], {
    window: mockWin,
    document: mockDoc,
    navigator: { clipboard: { writeText: async () => {} } },
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
  });

  // 1. Complete ui/initialize handshake
  const initReq = posted.find((m) => m.method === 'ui/initialize');
  assert.ok(initReq);
  deliverFromHost({
    jsonrpc: '2.0',
    id: initReq.id,
    result: {
      hostCapabilities: { message: true, updateModelContext: true },
      hostContext: { theme: 'dark', styles: { variables: { '--color-background-primary': '#111' } } },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(posted.some((m) => m.method === 'ui/notifications/initialized'));

  // Initial tool-result sets strict-catalog and conv-A/conv-B; subsequent list MUST NOT clobber strict-catalog!
  deliverFromHost({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        conversationId: 'conv-A',
        safetyProfile: 'strict-catalog',
        conversations: [{ conversationId: 'conv-A', label: 'Conv A' }, { conversationId: 'conv-B', label: 'Conv B' }],
      },
    },
  });
  const listReq = posted.find((m) => m.method === 'tools/call' && m.params?.name === 'ghost_list_conversations');
  if (listReq) {
    deliverFromHost({
      jsonrpc: '2.0',
      id: listReq.id,
      result: {
        structuredContent: {
          safetyProfile: 'constrained-open',
          conversations: [{ conversationId: 'conv-A', label: 'Conv A' }, { conversationId: 'conv-B', label: 'Conv B' }],
        },
      },
    });
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(els.get('prof-strict').getAttribute('aria-pressed'), 'true');
  assert.equal(els.get('conv-select').value, 'conv-A');

  // 2. Request prediction for conv-A, then switch to conv-B and edit draft -> late conv-A response MUST NOT overwrite draft!
  els.get('predict-btn').dispatchEvent({ type: 'click' });
  const predA = posted.find((m) => m.method === 'tools/call' && m.params?.name === 'ghost_predict');
  assert.ok(predA);
  assert.equal(els.get('cancel-btn').classList.contains('hidden'), false);

  els.get('conv-select').value = 'conv-B';
  els.get('conv-select').dispatchEvent({ type: 'change' });
  els.get('draft-input').value = 'User edited B draft';
  els.get('draft-input').dispatchEvent({ type: 'input' });

  deliverFromHost({
    jsonrpc: '2.0',
    id: predA.id,
    result: { structuredContent: { conversationId: 'conv-A', status: 'ok', suggestion: 'Stale suggestion for A' } },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(els.get('draft-input').value, 'User edited B draft');

  // 3. Send disables while pending and does NOT clear a newer edit typed before ack
  els.get('send-btn').dispatchEvent({ type: 'click' });
  const sendReq = posted.find((m) => m.method === 'ui/message');
  assert.ok(sendReq);
  assert.equal(els.get('send-btn').disabled, true);
  // Duplicate click while pending must be ignored
  els.get('send-btn').dispatchEvent({ type: 'click' });
  assert.equal(posted.filter((m) => m.method === 'ui/message').length, 1);

  // User types a brand-new draft before send ack returns -> ack must preserve newer edit
  els.get('draft-input').value = 'New unsent draft';
  els.get('draft-input').dispatchEvent({ type: 'input' });
  deliverFromHost({ jsonrpc: '2.0', id: sendReq.id, result: {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(els.get('draft-input').value, 'New unsent draft');

  // 4. Provider error displays Error (not NONE) and Cancel fires ghost_cancel
  els.get('predict-btn').dispatchEvent({ type: 'click' });
  const predB = [...posted].reverse().find((m) => m.method === 'tools/call' && m.params?.name === 'ghost_predict');
  assert.ok(predB);
  els.get('cancel-btn').dispatchEvent({ type: 'click' });
  const cancelCall = posted.find((m) => m.method === 'tools/call' && m.params?.name === 'ghost_cancel');
  assert.ok(cancelCall);
  deliverFromHost({ jsonrpc: '2.0', id: cancelCall.id, result: { structuredContent: { canceled: 1 } } });
  deliverFromHost({ jsonrpc: '2.0', id: predB.id, result: { structuredContent: { status: 'canceled', suggestion: '' } } });
  await new Promise((r) => setTimeout(r, 10));

  // Trigger a fresh prediction that returns provider error
  els.get('predict-btn').dispatchEvent({ type: 'click' });
  const predErr = [...posted].reverse().find((m) => m.method === 'tools/call' && m.params?.name === 'ghost_predict');
  deliverFromHost({ jsonrpc: '2.0', id: predErr.id, result: { structuredContent: { status: 'error', reason: 'timeout', suggestion: '' } } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(els.get('status-pill').textContent, 'Error');

  // 5. Removing selected conversation clears selection and disables Predict
  deliverFromHost({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: { structuredContent: { conversations: [{ conversationId: 'conv-A', label: 'Conv A' }] } },
  });
  assert.equal(els.get('conv-select').value, '');
  assert.equal(els.get('predict-btn').disabled, true);
});

test('Default composer idleDwellMs uses conservative 250ms baseline before predicting existing idle chats (P7)', async () => {
  const h = createGhostHarness();
  h.makePane({ cid: 'conv-baseline-dwell-1234' });
  const rt = h.mount();
  try {
    assert.equal(h.requests.filter((r) => r.action === 'predict').length, 0);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.requests.filter((r) => r.action === 'predict').length, 0, 'Must not trigger before 250ms baseline dwell');
    await new Promise((r) => setTimeout(r, 200));
    const predicts = h.requests.filter((r) => r.action === 'predict');
    assert.equal(predicts.length, 1);
    assert.equal(predicts[0].conversationId, 'conv-baseline-dwell-1234');
  } finally {
    rt.cleanup();
  }
});

test('Composer budgets 6-turn multilingual UTF-8 payloads within MAX_BINDING_PAYLOAD_BYTES without splitting surrogates (R3)', async () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-cjk-utf8-1234' });
  pane.userMsg.textContent = '文'.repeat(600);
  pane.assistantMsg.textContent = '語'.repeat(800);
  const seq = [
    { role: 'user', text: '測'.repeat(600) },
    { role: 'assistant', text: '試'.repeat(800) },
    { role: 'user', text: '問'.repeat(600) },
    { role: 'assistant', text: '😀'.repeat(200) + '漢'.repeat(5600) },
  ];
  for (const item of seq) {
    const el = h.doc.createElement('div');
    if (item.role === 'user') el.setAttribute('data-testid', 'user-message-content');
    else el.setAttribute('data-markdown-root', 'true');
    el.textContent = item.text;
    pane.container.appendChild(el);
  }
  const rawPayloads = [];
  const rt = h.mount({
    idleDwellMs: 1,
    requestFn: (raw) => {
      rawPayloads.push(raw);
    },
  });
  try {
    await new Promise((r) => setTimeout(r, 20));
    const predicts = rawPayloads.filter((raw) => JSON.parse(raw).action === 'predict');
    assert.equal(predicts.length, 1);
    const wireBytes = Buffer.byteLength(predicts[0], 'utf8');
    assert.ok(wireBytes <= MAX_BINDING_PAYLOAD_BYTES, `Expected <= ${MAX_BINDING_PAYLOAD_BYTES} bytes, got ${wireBytes}`);
    const validated = validateBindingPayload(predicts[0]);
    assert.equal(validated.action, 'predict');
    assert.ok(validated.turns.length >= 2);
    // Verify no lone surrogate code units were introduced by slicing
    for (const t of validated.turns) {
      assert.equal(t.text.isWellFormed ? t.text.isWellFormed() : true, true);
    }
  } finally {
    rt.cleanup();
  }
});

test('Composer ignores stale-fingerprint delivery and rejects stale acceptance leases (C7)', async () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-stale-fp-1234' });
  const rt = h.mount({ idleDwellMs: 5 });
  try {
    await new Promise((r) => setTimeout(r, 20));
    const req1 = h.requests.find((r) => r.action === 'predict');
    assert.ok(req1);

    // Assistant finishes a brand-new turn before req1 arrives
    pane.assistantMsg.textContent = 'A completely different reply now.';
    rt.reconcile();
    const stBefore = rt.getPaneState(pane.editor);
    const newFp = stBefore.seenIdleFingerprint;

    // Deliver late response for req1 -> must NOT display stale suggestion over the newer turn
    rt.deliverSuggestion({
      requestId: req1.requestId,
      paneKey: req1.paneKey,
      conversationId: req1.conversationId,
      ok: true,
      suggestion: 'Review the earlier stale turn',
    });
    const stAfter = rt.getPaneState(pane.editor);
    assert.notEqual(stAfter.currentSuggestion, 'Review the earlier stale turn');
    assert.equal(stAfter.seenIdleFingerprint, newFp);

    // Even if a fresh suggestion was shown, changing the DOM turn invalidates validateLease
    await new Promise((r) => setTimeout(r, 20));
    const req2 = h.requests.filter((r) => r.action === 'predict').at(-1);
    rt.deliverSuggestion({
      requestId: req2.requestId,
      paneKey: req2.paneKey,
      conversationId: req2.conversationId,
      ok: true,
      suggestion: 'Fresh suggestion for turn 2',
    });
    pane.editor.focus();
    const lease = {
      epoch: stAfter.epoch,
      paneKey: req2.paneKey,
      conversationId: req2.conversationId,
      fingerprint: stAfter.currentFingerprint,
      editor: pane.editor,
    };
    assert.equal(rt.validateLease(lease), true);
    pane.assistantMsg.textContent = 'Turn 3 arrived before paste fallback.';
    assert.equal(rt.validateLease(lease), false);
  } finally {
    rt.cleanup();
  }
});

test('Daemon request-scoped CDP cancel isolates views sharing conversationId and MCP isolates per-view and RPC cancels (C1, C2)', async () => {
  const deferred = Promise.withResolvers();
  let backendCalls = 0;
  const sharedEngine = new HeliumPredictorEngine({
    provider: 'agy',
    voiceProfile: '',
    backend: {
      async predict() {
        backendCalls++;
        return deferred.promise;
      },
      async dispose() {},
    },
  });
  const delivered = [];
  const mockSession = {
    targetId: 'tgt-1',
    mountGeneration: 1,
    async deliver(payload) {
      delivered.push(payload);
      return true;
    },
  };
  const daemon = new AgyGhostDaemon({ engine: sharedEngine, logger() {} });
  try {
    const reqBase = {
      action: 'predict',
      conversationId: 'shared-conv-1234',
      paneKey: 'main|shared-conv-1234',
      turns: [{ role: 'assistant', text: 'Parser ready.' }],
    };
    const pA = daemon.handleCdpRequest({ ...reqBase, requestId: 'req-a', paneKey: 'main|shared-conv-1234' }, mockSession);
    const pB = daemon.handleCdpRequest({ ...reqBase, requestId: 'req-b', paneKey: 'side|shared-conv-1234' }, mockSession);
    assert.equal(backendCalls, 1);

    await daemon.handleCdpRequest(
      { action: 'cancel', requestId: 'req-a', conversationId: 'shared-conv-1234', paneKey: 'main|shared-conv-1234', turns: [] },
      mockSession,
    );
    const resA = await pA;
    assert.equal(resA.status, 'canceled');

    deferred.resolve({ rawText: 'Run the unit tests', latencyMs: 8 });
    const resB = await pB;
    assert.equal(resB.status, 'ok');
    assert.equal(resB.suggestion, 'Run the unit tests');
    assert.equal(daemon.getOperationalStats().cdpDeliveredOk, 2);
  } finally {
    await daemon.stop();
  }

  // C2: MCP Side Pane isolates ghost_cancel per viewId and honors notifications/cancelled
  const mcpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ghost-mcp-c2-'));
  try {
    const cid = 'mcp-shared-1234';
    const tDir = path.join(mcpDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(tDir, { recursive: true });
    fs.writeFileSync(
      path.join(tDir, 'transcript.jsonl'),
      JSON.stringify({ role: 'user', text: 'Check tests' }) +
        '\n' +
        JSON.stringify({ role: 'assistant', text: 'All unit tests pass.' }) +
        '\n',
    );
    const mcpDeferred = Promise.withResolvers();
    const mcpEngine = new HeliumPredictorEngine({
      provider: 'agy',
      voiceProfile: '',
      backend: {
        async predict() {
          return mcpDeferred.promise;
        },
        async dispose() {},
      },
    });
    const server = createMcpServer({ engine: mcpEngine, stateDir: mcpDir, antigravityBaseDir: mcpDir });
    try {
      const callV1 = server.handleMessage({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'ghost_predict', arguments: { viewId: 'view-1', conversationId: cid } },
      });
      const callV2 = server.handleMessage({
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: { name: 'ghost_predict', arguments: { viewId: 'view-2', conversationId: cid } },
      });
      const callV3 = server.handleMessage({
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: { name: 'ghost_predict', arguments: { viewId: 'view-3', conversationId: cid } },
      });
      await new Promise((r) => setTimeout(r, 15));

      // Cancel view-1 via ghost_cancel -> must NOT cancel view-2 or view-3
      const cancelRes = await server.handleMessage({
        jsonrpc: '2.0',
        id: 104,
        method: 'tools/call',
        params: { name: 'ghost_cancel', arguments: { viewId: 'view-1', conversationId: cid } },
      });
      assert.equal(cancelRes.result.structuredContent.canceled, 1);
      assert.equal((await callV1).result.structuredContent.status, 'canceled');

      // Cancel RPC 103 via JSON-RPC notifications/cancelled -> must NOT cancel view-2
      await server.handleMessage({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 103, reason: 'User closed tab' },
      });
      assert.equal((await callV3).result.structuredContent.status, 'canceled');

      // Change view-2's profile mid-flight -> response metadata must reflect the snapshotted profile
      await server.handleMessage({
        jsonrpc: '2.0',
        id: 105,
        method: 'tools/call',
        params: { name: 'ghost_set_profile', arguments: { viewId: 'view-2', safetyProfile: 'strict-catalog' } },
      });

      mcpDeferred.resolve({ rawText: 'Run the unit tests', latencyMs: 7 });
      const resV2 = await callV2;
      assert.equal(resV2.result.structuredContent.status, 'ok');
      assert.equal(resV2.result.structuredContent.suggestion, 'Run the unit tests');
      assert.equal(resV2.result.structuredContent.safetyProfile, 'constrained-open');

      // C2-01 & C2-02: Distinct numeric vs string RPC IDs and cancel after failed rebind
      const jobs2 = [];
      const mcpEngine2 = new HeliumPredictorEngine({
        provider: 'agy',
        voiceProfile: '',
        backend: {
          predict(_s, _r, { signal }) {
            const d = Promise.withResolvers();
            jobs2.push({ d, signal });
            signal.addEventListener('abort', () => d.reject(signal.reason));
            return d.promise;
          },
          async dispose() {},
        },
      });
      const server2 = createMcpServer({ engine: mcpEngine2, stateDir: mcpDir, antigravityBaseDir: mcpDir });
      try {
        const callNum = server2.handleMessage({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'ghost_predict', arguments: { viewId: 'v-num', conversationId: cid } },
        });
        const callStr = server2.handleMessage({
          jsonrpc: '2.0',
          id: '7',
          method: 'tools/call',
          params: { name: 'ghost_predict', arguments: { viewId: 'v-str', conversationId: cid } },
        });
        await new Promise((r) => setTimeout(r, 15));
        await server2.handleMessage({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 7 },
        });
        assert.equal((await callNum).result.structuredContent.status, 'canceled');

        // Failed rebind to missing transcript must not strand v-str's active cancel
        const missingRebind = await server2.handleMessage({
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'ghost_predict', arguments: { viewId: 'v-str', conversationId: 'missing-conv-9999' } },
        });
        assert.equal(missingRebind.result.structuredContent.reason, 'transcript_not_found');
        const cancelAfterFail = await server2.handleMessage({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'ghost_cancel', arguments: { viewId: 'v-str' } },
        });
        assert.equal(cancelAfterFail.result.structuredContent.canceled, 1);
        assert.equal((await callStr).result.structuredContent.status, 'canceled');
      } finally {
        await server2.dispose();
        await mcpEngine2.dispose();
      }
    } finally {
      await server.dispose();
      await mcpEngine.dispose();
    }
  } finally {
    fs.rmSync(mcpDir, { recursive: true, force: true });
  }
});

test('Composer drops delayed requestless pushes after DOM turn change, rejects missing-turn leases, and preserves surrogate pairs in projectName (C7-01, C7-02, R3-01)', async () => {
  const h = createGhostHarness();
  const pane = h.makePane({ cid: 'conv-push-fresh-1234' });
  h.doc.title = `Chat - ${'x'.repeat(99)}😀 - Antigravity`;
  const rt = h.mount({ idleDwellMs: 1 });
  try {
    await new Promise((r) => setTimeout(r, 15));
    const req = h.requests.find((r) => r.action === 'predict');
    assert.ok(req);
    assert.equal(req.projectName.isWellFormed ? req.projectName.isWellFormed() : true, true);

    // C7-01: DOM advances from Turn A to Turn B before reconcile(); delayed requestless push from Turn A must be dropped
    pane.assistantMsg.textContent = 'Reply B (brand new turn)';
    rt.deliverSuggestion({
      requestId: '',
      paneKey: req.paneKey,
      conversationId: req.conversationId,
      ok: true,
      suggestion: 'Stale suggestion from Turn A',
    });
    rt.reconcile();
    let inserted = '';
    pane.editor.addEventListener('beforeinput', (ev) => { inserted = ev.data; });
    pane.editor.focus();
    assert.equal(rt.acceptSuggestion(pane.editor), false);
    assert.equal(inserted, '');

    // C7-02: Removing assistant turn invalidates fingerprinted lease
    await new Promise((r) => setTimeout(r, 15));
    const reqB = h.requests.filter((r) => r.action === 'predict').at(-1);
    rt.deliverSuggestion({
      requestId: reqB.requestId,
      paneKey: reqB.paneKey,
      conversationId: reqB.conversationId,
      ok: true,
      suggestion: 'Valid suggestion for Turn B',
    });
    const stB = rt.getPaneState(pane.editor);
    const leaseB = {
      epoch: stB.epoch,
      paneKey: reqB.paneKey,
      conversationId: reqB.conversationId,
      fingerprint: stB.currentFingerprint,
      editor: pane.editor,
    };
    assert.equal(rt.validateLease(leaseB), true);
    pane.assistantMsg.remove();
    assert.equal(rt.validateLease(leaseB), false);
  } finally {
    rt.cleanup();
  }
});

test('CdpTargetSession retries queued top-frame navigation after a failed remount and syncTargets evicts broken sessions (C1-01)', async () => {
  let worldsCreated = 0;
  class RemountMockWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this._listeners = new Map();
      queueMicrotask(() => {
        this.readyState = 1;
        this._emit('open', {});
      });
    }
    addEventListener(t, fn) {
      if (!this._listeners.has(t)) this._listeners.set(t, new Set());
      this._listeners.get(t).add(fn);
    }
    _emit(t, ev) {
      for (const fn of this._listeners.get(t) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      queueMicrotask(() => {
        if (msg.method === 'Page.getFrameTree') {
          this._emit('message', { data: JSON.stringify({ id: msg.id, result: { frameTree: { frame: { id: 'top-frame' } } } }) });
        } else if (msg.method === 'Page.createIsolatedWorld') {
          worldsCreated++;
          this._emit('message', { data: JSON.stringify({ id: msg.id, result: { executionContextId: worldsCreated } }) });
        } else {
          this._emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: 1 } } }) });
        }
      });
    }
    close() {
      this.readyState = 3;
      this._emit('close', {});
    }
  }

  const client = new CdpClient({ WebSocketImpl: RemountMockWS, runtimeScript: 'void 0', pollIntervalMs: 0 });
  client.discoverTargets = async () => [{ id: 'page-1', wsUrl: 'ws://127.0.0.1:54321/devtools/page/1' }];
  try {
    assert.equal(await client.syncTargets(), 1);
    const session = client.sessions.get('page-1');
    assert.equal(worldsCreated, 1);

    // First navigation fails mid-mount while a second navigation arrives -> second navigation MUST still mount!
    const nav = () =>
      session.ws._emit('message', {
        data: JSON.stringify({ method: 'Page.frameNavigated', params: { frame: { id: 'top-frame' } } }),
      });
    const origSend = session.send.bind(session);
    const failGate = Promise.withResolvers();
    session.send = () => failGate.promise;
    nav();
    session.send = origSend;
    nav();
    failGate.reject(new Error('frame navigated away'));
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(worldsCreated, 2, 'Queued navigation must be consumed after earlier remount fails');
    assert.equal(session._remountPending, false);
    assert.equal(session.isolatedContextId, 2);

    // If a standalone remount fails with no newer navigation, isolatedContextId clears and syncTargets recovers cleanly
    session.send = () => Promise.reject(new Error('frame broken'));
    nav();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(session.isolatedContextId, null);
    assert.equal(await client.syncTargets(), 1);
    assert.equal(worldsCreated, 3, 'syncTargets must evict session with null isolatedContextId and reattach cleanly');
  } finally {
    await client.dispose();
  }
});

