// SPDX-License-Identifier: Apache-2.0
/**
 * Clean-room, pure-English inline ghost-text runtime for Antigravity Desktop v2.43.1
 * Lexical composer (executes inside Page.createIsolatedWorld).
 *
 * Guarantees: dimmed inline ghost + `→` badge; bare ArrowRight/Tab populates editable
 * draft (never auto-sends); monotonic change-epoch lease revalidated before beforeinput
 * and before any 1-frame paste fallback; multi-pane isolation (Main, Split View, Side
 * Question /btw, Subagent); per-pane @ / popup detection; IME guard (isComposing +
 * keyCode 229 + 1-frame settle); automatic yield to native suggested-input-tab-badge;
 * single narrow CDP binding (`__agyGhostRequest`).
 */
(function initAgyGhostRuntime(globalScope) {
  'use strict';

  const OVERLAY_CLASS = 'agy-ghost-overlay';
  const ACTIVE_ATTR = 'data-agy-ghost-active';
  const INSTANCE_ATTR = 'data-agy-ghost-instance';
  const TAKEOVER_EVENT = 'agy-ghost-takeover';
  const LEXICAL_SEL = '[data-lexical-editor="true"]';
  const CONV_VIEW_SEL = '[data-testid="conversation-view"]';
  const SIDE_BOX_SEL = '[data-testid="side-question-tab-content"]';
  const SIDE_COMP_SEL = '[data-testid="side-question-tab-composer"]';
  const SIDE_CONV_SEL = '[data-testid="side-question-tab-conversation"]';
  const SIDE_EMPTY_SEL = '[data-testid="side-question-tab-empty"]';
  const SUB_BOX_SEL = '[data-media-drop-scope="subpane"]';
  const SUB_COMP_SEL = '[data-testid="subagent-tab-composer"]';
  const SUB_CONV_SEL = '[data-testid="subagent-tab-conversation"]';
  const INPUT_BOX_SEL = '[id="antigravity.agentSidePanelInputBox"]';
  const CANCEL_SEL = '[data-testid="input-cancel-button"], [data-tooltip-id="input-send-button-cancel-tooltip"], [aria-label^="Cancel ("]';
  const USER_MSG_SEL = '[data-testid="user-message-content"], .agy-user-bubble';
  const NATIVE_BADGE_SEL = '[data-testid="suggested-input-tab-badge"]';
  const POPUP_SEL = '[role="listbox"], [role="menu"], .agy-fastpick';
  const HOME_SEL = '[data-testid="home-greeting"], [data-testid="home-splash-content"]';
  const NON_MAIN_SEL = `${SIDE_BOX_SEL}, ${SIDE_COMP_SEL}, ${SUB_COMP_SEL}, ${SUB_CONV_SEL}, ${SUB_BOX_SEL}`;
  const VALID_CID_RE = /^[A-Za-z0-9_-]{8,128}$/;
  const PLACEHOLDER_CID_RE = /^(?:conversation|new|draft|empty|none|null|undefined|unknown|placeholder|default|pending)$/i;
  const MAX_PAYLOAD_BYTES = 24 * 1024;

  const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
  const utf8ByteLength = (str) => {
    if (utf8Encoder) return utf8Encoder.encode(str).length;
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code <= 0x7f) bytes += 1;
      else if (code <= 0x7ff) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; }
        else bytes += 3;
      } else bytes += 3;
    }
    return bytes;
  };
  const safeHead = (str, maxUnits) => {
    if (maxUnits <= 0 || !str) return '';
    if (str.length <= maxUnits) return str;
    let end = maxUnits;
    const c = str.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end--;
    return str.slice(0, end);
  };
  const safeTail = (str, maxUnits) => {
    if (maxUnits <= 0 || !str) return '';
    if (str.length <= maxUnits) return str;
    let start = str.length - maxUnits;
    const c = str.charCodeAt(start);
    if (c >= 0xdc00 && c <= 0xdfff) start++;
    return str.slice(start);
  };
  const clipMiddleSafe = (str, maxUnits) => {
    if (str.length <= maxUnits) return str;
    if (maxUnits < 16) return safeTail(str, maxUnits);
    const headLen = Math.min(1200, Math.floor((maxUnits - 5) * 0.22));
    const tailLen = Math.max(1, maxUnits - headLen - 5);
    return `${safeHead(str, headLen)}\n...\n${safeTail(str, tailLen)}`;
  };
  const fitPredictPayload = (payload, maxBytes = MAX_PAYLOAD_BYTES) => {
    const p = {
      ...payload,
      turns: Array.isArray(payload.turns) ? payload.turns.map((t) => ({ role: t.role, text: String(t.text || '') })) : [],
    };
    const check = () => {
      const s = JSON.stringify(p);
      return utf8ByteLength(s) <= maxBytes ? s : null;
    };
    let fitted = check();
    if (fitted) return fitted;
    if (p.openingGoal) {
      p.openingGoal = '';
      fitted = check();
      if (fitted) return fitted;
    }
    while (p.turns.length > 2) {
      p.turns.shift();
      fitted = check();
      if (fitted) return fitted;
    }
    if (p.turns.length === 2 && p.turns[0].text.length > 300) {
      p.turns[0].text = safeTail(p.turns[0].text, 300);
      fitted = check();
      if (fitted) return fitted;
    }
    if (p.turns.length > 0) {
      const lastIdx = p.turns.length - 1;
      const origLast = p.turns[lastIdx].text;
      let lo = 0, hi = origLast.length, best = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        p.turns[lastIdx].text = clipMiddleSafe(origLast, mid);
        const s = check();
        if (s) { best = s; lo = mid + 1; }
        else { hi = mid - 1; }
      }
      if (best) return best;
      p.turns[lastIdx].text = '';
    }
    if (p.projectName) {
      p.projectName = '';
      fitted = check();
      if (fitted) return fitted;
    }
    if (p.turns.length === 2) {
      const origUser = p.turns[0].text;
      let lo = 0, hi = origUser.length, best = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        p.turns[0].text = safeTail(origUser, mid);
        const s = check();
        if (s) { best = s; lo = mid + 1; }
        else { hi = mid - 1; }
      }
      if (best) return best;
    }
    return null;
  };

  const hashText = (str) => {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
    return (h >>> 0).toString(36);
  };
  const isValidCid = (raw) => { const v = String(raw || '').trim(); return Boolean(v && !PLACEHOLDER_CID_RE.test(v) && VALID_CID_RE.test(v)); };

  function mountComposerGhost(env = {}) {
    const win = env.window || globalScope;
    const doc = env.document || win.document;
    if (!doc) return null;
    if (typeof win.__agyGhostCleanup === 'function') try { win.__agyGhostCleanup(); } catch {}

    const requestBinding = typeof env.requestFn === 'function' ? env.requestFn
      : (p) => { if (typeof win.__agyGhostRequest === 'function') win.__agyGhostRequest(p); };
    const raf = typeof env.rafFn === 'function' ? env.rafFn
      : typeof win.requestAnimationFrame === 'function' ? (cb) => win.requestAnimationFrame(cb) : (cb) => setTimeout(cb, 0);
    const cancelRaf = typeof env.cancelRafFn === 'function' ? env.cancelRafFn
      : typeof win.cancelAnimationFrame === 'function' ? (id) => win.cancelAnimationFrame(id) : (id) => clearTimeout(id);
    const now = typeof env.nowFn === 'function' ? env.nowFn : () => Date.now();

    let disposed = false, globalEpoch = 0, reqSeq = 0, insertingEditor = null, scanTimer = null, loadingTimer = null, lastPrewarmAt = 0, emaLatencyMs = 3800;
    const instanceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const rootEl = doc.documentElement || doc.body || null;
    if (rootEl && rootEl.setAttribute) rootEl.setAttribute(INSTANCE_ATTR, instanceId);
    try {
      const Ev = win.Event || globalScope.Event;
      if (typeof Ev === 'function' && doc.dispatchEvent) doc.dispatchEvent(new Ev(TAKEOVER_EVENT));
    } catch {}
    if (doc.querySelectorAll) {
      for (const stale of Array.from(doc.querySelectorAll(`.${OVERLAY_CLASS}`))) {
        if (stale.remove) stale.remove();
        else if (stale.parentElement && stale.parentElement.removeChild) stale.parentElement.removeChild(stale);
      }
      for (const host of Array.from(doc.querySelectorAll(`[${ACTIVE_ATTR}]`))) {
        if (host.removeAttribute) host.removeAttribute(ACTIVE_ATTR);
        if (host.style && host.__agyMinH) { host.style.minHeight = ''; host.__agyMinH = false; }
      }
    }
    const isSuperseded = () => Boolean(rootEl && rootEl.getAttribute && rootEl.getAttribute(INSTANCE_ATTR) && rootEl.getAttribute(INSTANCE_ATTR) !== instanceId);
    const paneStates = new Map(), composingEditors = new Set(), imeSettleTimers = new Map(), dwellTimers = new Map();
    const dismissedFingerprints = new Set(), noneFingerprints = new Set(), suggestionCache = new Map(), inflightByReqId = new Map(), bgInflightByReqId = new Map();
    const createdOverlays = new Set(), pendingRafs = new Set();
    const idleDwellMs = typeof env.idleDwellMs === 'number' ? env.idleDwellMs : 250;
    const loadingDelayMs = typeof env.loadingDelayMs === 'number' ? env.loadingDelayMs : 120;
    const inflightTimeoutMs = typeof env.inflightTimeoutMs === 'number' ? env.inflightTimeoutMs : 38000;
    const noticeDurationMs = typeof env.noticeDurationMs === 'number' ? env.noticeDurationMs : 8000;
    let lastPrewarmKey = '';
    let noticeTimer = null;
    const rememberCache = (map, k, v, max = 128) => { map.delete(k); map.set(k, v); if (map.size > max) map.delete(map.keys().next().value); };
    const rememberSet = (set, k, max = 128) => { set.delete(k); set.add(k); if (set.size > max) set.delete(set.values().next().value); };
    const clearDwell = (ed) => { const d = dwellTimers.get(ed); if (d) { clearTimeout(d.timer); dwellTimers.delete(ed); } };
    const computeProgressPct = (startedAt) => {
      const dt = Math.max(0, now() - startedAt);
      return Math.min(96, Math.max(5, Math.round(96 * (1 - Math.exp(-2.1 * (dt / Math.max(1500, emaLatencyMs)))))));
    };
    const clearPaneNotice = (st) => {
      if (!st) return;
      st.noticeText = ''; st.noticeFingerprint = ''; st.noticeUntil = 0;
    };
    const scheduleNoticeExpiry = () => {
      if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
      if (disposed) return;
      const ts = now();
      let soonest = Infinity;
      for (const st of paneStates.values()) {
        if (st.noticeText && st.noticeUntil > ts) soonest = Math.min(soonest, st.noticeUntil - ts);
      }
      if (!Number.isFinite(soonest)) return;
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        if (disposed) return;
        const t = now();
        for (const st of paneStates.values()) {
          if (st.noticeText && st.noticeUntil <= t) clearPaneNotice(st);
        }
        syncOverlays();
        scheduleNoticeExpiry();
      }, Math.max(50, Math.min(soonest + 25, 10000)));
    };
    const ensureLoadingTimer = () => {
      if (disposed || loadingTimer) return;
      loadingTimer = setInterval(() => {
        if (disposed || isSuperseded()) { if (!disposed) cleanup(); else { clearInterval(loadingTimer); loadingTimer = null; } return; }
        let anyLoading = false;
        const ts = now();
        for (const st of paneStates.values()) {
          if (st.inflightReqId && st.loadingStartedAt) {
            if (ts - st.loadingStartedAt >= inflightTimeoutMs) {
              inflightByReqId.delete(st.inflightReqId);
              if (st.inflightFingerprint) st.lastErrorFingerprint = st.inflightFingerprint;
              st.inflightReqId = ''; st.inflightFingerprint = ''; st.loadingStartedAt = 0;
            } else {
              anyLoading = true;
            }
          }
        }
        if (!anyLoading) { clearInterval(loadingTimer); loadingTimer = null; }
        syncOverlays();
      }, 100);
    };

    const nextEpoch = () => ++globalEpoch;
    const bumpEditorEpoch = (ed) => { const ep = nextEpoch(); const st = paneStates.get(ed); if (st) st.epoch = ep; return ep; };
    const bumpAllEpochs = () => { const ep = nextEpoch(); for (const st of paneStates.values()) st.epoch = ep; return ep; };
    const getText = (el) => String((el && (el.innerText ?? el.textContent)) || '').trim();
    const isEditorComposing = (ed) => Boolean(ed && (composingEditors.has(ed) || imeSettleTimers.has(ed)));
    const isEditorFocused = (ed) => Boolean(ed && doc.activeElement && (doc.activeElement === ed || (ed.contains && ed.contains(doc.activeElement))));
    const readCidAttr = (el) => {
      const v = el && el.getAttribute ? String(el.getAttribute('data-cascade-id') || el.getAttribute('data-quotable-pane-cascade-id') || '').trim() : '';
      return isValidCid(v) ? v : '';
    };
    const isHidden = (el) => {
      if (!el || el.hidden) return true;
      try {
        if (el.closest && el.closest('[hidden]')) return true;
        const cs = typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
        return Boolean(cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0'));
      } catch { return false; }
    };
    const isVisible = (el) => {
      if (!el || isHidden(el)) return false;
      try { const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 }; return r.width > 0 && r.height > 0; }
      catch { return false; }
    };
    const isEditorEmpty = (ed) => {
      if (!ed) return false;
      const cleaned = String(ed.textContent ?? ed.innerText ?? '').replace(/[\u200B-\u200D\uFEFF\u00A0\n\r]/g, '').trim();
      return cleaned.length === 0 && !(ed.querySelector && ed.querySelector('[data-lexical-decorator="true"], [data-mention-chip], img, attachment'));
    };
    const extractRouteCid = () => {
      try {
        const m = String((win.location && win.location.pathname) || '').match(/\/c\/([^/?#]+)/i);
        if (m && isValidCid(m[1])) return m[1].trim();
        const home = doc.querySelector && doc.querySelector(HOME_SEL);
        if (!home || isHidden(home)) return readCidAttr(doc.querySelector && doc.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]'));
      } catch {}
      return '';
    };

    function discoverPanes() {
      const editors = Array.from(doc.querySelectorAll ? doc.querySelectorAll(LEXICAL_SEL) : []).filter(isVisible);
      const buckets = { main: [], side: [], subagent: [] };
      for (const editor of editors) {
        const cl = (s) => (editor.closest ? editor.closest(s) : null);
        const sideBox = cl(SIDE_BOX_SEL), sideComp = cl(SIDE_COMP_SEL);
        const subComp = !sideBox && !sideComp ? cl(SUB_COMP_SEL) : null;
        const inputBox = cl(INPUT_BOX_SEL) || sideComp || subComp || editor.parentElement || null;
        if (sideBox || sideComp) {
          const container = sideBox || (sideComp && sideComp.parentElement) || null;
          if (!container || !isHidden(container)) buckets.side.push({ editor, container, inputBox, sideBox });
        } else if (subComp) {
          const container = (subComp.closest && subComp.closest(SUB_BOX_SEL)) || subComp.parentElement || null;
          if (!container || !isHidden(container)) buckets.subagent.push({ editor, container, inputBox });
        } else {
          const convView = cl(CONV_VIEW_SEL);
          const cidHolder = !convView ? cl('[data-cascade-id], [data-quotable-pane-cascade-id]') : null;
          const container = convView || cidHolder || null;
          if (!container || !isHidden(container)) buckets.main.push({ editor, container, inputBox, convView, cidHolder });
        }
      }
      const panes = [], allowRoute = buckets.main.length === 1;
      buckets.main.forEach((e, i) => {
        const cid = readCidAttr(e.convView) || readCidAttr(e.cidHolder) || readCidAttr(e.editor.closest && e.editor.closest('[data-cascade-id], [data-quotable-pane-cascade-id]')) || (allowRoute ? extractRouteCid() : '');
        panes.push({ kind: 'main', editor: e.editor, inputBox: e.inputBox, container: e.container || (allowRoute ? doc : e.inputBox), conversationId: cid, paneKey: cid ? `main|${cid}` : `main|idx:${i}` });
      });
      buckets.side.forEach((e, i) => {
        const cid = readCidAttr(e.sideBox && e.sideBox.querySelector && e.sideBox.querySelector(SIDE_CONV_SEL)) || readCidAttr(e.sideBox) || readCidAttr(e.editor.closest && e.editor.closest('[data-cascade-id]'));
        panes.push({ kind: 'side', editor: e.editor, container: e.container, inputBox: e.inputBox, conversationId: cid, paneKey: cid ? `side|${cid}` : `side|idx:${i}` });
      });
      buckets.subagent.forEach((e, i) => {
        const cid = readCidAttr(e.container && e.container.querySelector && e.container.querySelector(SUB_CONV_SEL)) || readCidAttr(e.container);
        panes.push({ kind: 'subagent', editor: e.editor, container: e.container, inputBox: e.inputBox, conversationId: cid, paneKey: cid ? `subagent|${cid}` : `subagent|idx:${i}` });
      });
      return panes;
    }

    function belongsToPane(el, pane) {
      if (!el || !pane || !pane.container) return false;
      const cl = (s) => (el.closest ? el.closest(s) : null);
      if (pane.kind === 'side') return !cl(`${SUB_COMP_SEL}, ${SUB_CONV_SEL}`) && (!cl(SIDE_BOX_SEL) || pane.container === doc || cl(SIDE_BOX_SEL) === pane.container);
      if (pane.kind === 'subagent') {
        const c = cl(SUB_BOX_SEL);
        return !cl(`${SIDE_BOX_SEL}, ${SIDE_COMP_SEL}`) && (!c || pane.container === doc || c === pane.container) && (pane.container === doc || !pane.container.contains || pane.container.contains(el));
      }
      if (cl(NON_MAIN_SEL)) return false;
      if (pane.container !== doc) {
        const cv = cl(CONV_VIEW_SEL);
        if ((cv && cv !== pane.container) || (pane.container.contains && !pane.container.contains(el))) return false;
      }
      return true;
    }

    function hasNativeSuggestedBadge(pane) {
      if (!pane || !pane.editor) return false;
      for (const root of [pane.editor.parentElement, pane.inputBox]) {
        const badge = root && root.querySelector && root.querySelector(NATIVE_BADGE_SEL);
        if (badge && isVisible(badge)) return true;
      }
      return false;
    }

    function hasOpenPopupInPane(pane) {
      if (!pane || !pane.editor) return false;
      for (const root of [pane.inputBox, pane.container]) {
        if (!root || root === doc || !root.querySelectorAll) continue;
        for (const menu of root.querySelectorAll(POPUP_SEL)) if (belongsToPane(menu, pane) && isVisible(menu)) return true;
      }
      const ariaIds = new Set();
      for (const attr of ['aria-controls', 'aria-owns', 'aria-activedescendant']) {
        const val = pane.editor.getAttribute ? pane.editor.getAttribute(attr) : '';
        if (val) val.split(/\s+/).forEach((id) => id && ariaIds.add(id));
      }
      const boxRect = (pane.inputBox && pane.inputBox.getBoundingClientRect && pane.inputBox.getBoundingClientRect()) ||
        (pane.editor.getBoundingClientRect && pane.editor.getBoundingClientRect()) || null;
      for (const menu of doc.querySelectorAll ? doc.querySelectorAll(POPUP_SEL) : []) {
        if (!isVisible(menu)) continue;
        if (menu.id && ariaIds.has(menu.id)) return true;
        const mcl = (s) => (menu.closest ? menu.closest(s) : null);
        if (mcl(CONV_VIEW_SEL) || mcl(SIDE_BOX_SEL) || mcl(SUB_BOX_SEL)) continue;
        if (boxRect && menu.getBoundingClientRect) {
          const mr = menu.getBoundingClientRect();
          if (mr.right > boxRect.left && mr.left < boxRect.right && mr.bottom >= boxRect.top - 420 && mr.top <= boxRect.bottom + 420) return true;
        }
      }
      return false;
    }

    function isPaneGenerating(pane) {
      if (!pane || !pane.container || !pane.container.querySelectorAll) return false;
      if (pane.kind === 'side' && pane.container.querySelector && pane.container.querySelector(SIDE_EMPTY_SEL)) return false;
      for (const btn of pane.container.querySelectorAll(CANCEL_SEL)) if (belongsToPane(btn, pane) && !isHidden(btn)) return true;
      return false;
    }

    function extractProjectName() {
      try {
        const parts = String(doc.title || '').split(' - ').map((s) => s.trim()).filter(Boolean);
        if (parts.length >= 3 && /antigravity/i.test(parts[parts.length - 1])) return safeHead(parts[parts.length - 2], 100);
      } catch {}
      return '';
    }

    function extractLatestTurn(pane) {
      if (!pane || !pane.container || !pane.container.querySelectorAll) return null;
      const items = [];
      const combined = pane.container.querySelectorAll(`${USER_MSG_SEL}, [data-markdown-root]`);
      for (const el of combined) {
        if (!belongsToPane(el, pane) || !isVisible(el)) continue;
        const isUser = Boolean(
          (el.getAttribute && el.getAttribute('data-testid') === 'user-message-content') ||
          (el.className && String(el.className).split(/\s+/).includes('agy-user-bubble')),
        );
        if (isUser) {
          const text = getText(el);
          if (text) items.push({ role: 'user', el, text });
          continue;
        }
        if (el.closest && el.closest(`${USER_MSG_SEL}, ${LEXICAL_SEL}, [data-testid="markdown-code-block-preview"], [data-testid="worked-for-collapsible"]`)) continue;
        if (el.parentElement && el.parentElement.closest && el.parentElement.closest('[data-markdown-root]')) continue;
        const text = getText(el);
        if (text) items.push({ role: 'assistant', el, text });
      }
      if (items.length === 0) return null;
      const merged = [];
      for (const it of items) {
        if (it.role === 'assistant' && merged.length > 0 && merged[merged.length - 1].role === 'assistant') {
          if (merged[merged.length - 1].text !== it.text) merged[merged.length - 1].text += `\n\n${it.text}`;
        } else {
          merged.push({ role: it.role, text: it.text });
        }
      }
      const lastItem = merged[merged.length - 1];
      if (!lastItem || lastItem.role !== 'assistant') return null;

      let firstUser = null, userCount = 0;
      for (const it of merged) if (it.role === 'user') { if (!firstUser) firstUser = it; userCount++; }
      const recent = merged.slice(-6);
      const turns = recent.map((it, idx) => {
        const isLast = idx === recent.length - 1;
        if (it.role === 'user') return { role: 'user', text: safeTail(it.text, 600) };
        const maxLen = isLast ? 6000 : 800;
        const clipped = clipMiddleSafe(it.text, maxLen);
        return { role: 'assistant', text: clipped };
      });
      const lastUserText = [...turns].reverse().find((t) => t.role === 'user')?.text || '';
      const openingGoal = userCount <= 4 && firstUser && firstUser.text !== lastUserText ? safeHead(firstUser.text, 500) : '';
      const fullDigest = `${merged.length}||${turns.map((t) => `${t.role}:${t.text}`).join('\n---\n')}`;
      return {
        fingerprint: `${hashText(pane.paneKey)}_${hashText(fullDigest)}`,
        turns,
        openingGoal,
        projectName: extractProjectName(),
      };
    }

    const getOrCreateState = (pane) => {
      let st = paneStates.get(pane.editor);
      if (!st) {
        st = { paneKey: pane.paneKey, conversationId: pane.conversationId, epoch: nextEpoch(), wasGenerating: false, accepting: false, seenIdleFingerprint: '', armedFingerprint: '', lastErrorFingerprint: '', noticeText: '', noticeFingerprint: '', noticeUntil: 0, currentFingerprint: '', candidates: [], candidateIdx: 0, currentSuggestion: '', inflightReqId: '', inflightFingerprint: '', loadingStartedAt: 0 };
        paneStates.set(pane.editor, st);
      }
      return st;
    };
    const applyCandidates = (st, fp, list) => {
      const clean = Array.isArray(list) ? list.filter((s) => typeof s === 'string' && s.trim()) : [];
      st.currentFingerprint = clean.length > 0 ? fp : '';
      st.candidates = clean;
      st.candidateIdx = 0;
      st.currentSuggestion = clean[0] || '';
      st.armedFingerprint = '';
    };
    const sendBinding = (payload) => { if (!disposed) try { requestBinding(JSON.stringify(payload)); } catch {} };

    function cancelPaneInflight(pane, st) {
      if (!st || !st.inflightReqId) return;
      const requestId = st.inflightReqId;
      st.inflightReqId = ''; st.inflightFingerprint = ''; st.loadingStartedAt = 0;
      inflightByReqId.delete(requestId);
      sendBinding({ requestId, conversationId: st.conversationId || (pane && pane.conversationId) || '', paneKey: st.paneKey || (pane && pane.paneKey) || '', action: 'cancel', turns: [] });
    }
    function detachPaneInflightToBg(st) {
      if (!st || !st.inflightReqId) return;
      const requestId = st.inflightReqId;
      const meta = inflightByReqId.get(requestId);
      inflightByReqId.delete(requestId);
      st.inflightReqId = ''; st.inflightFingerprint = ''; st.loadingStartedAt = 0;
      if (meta) rememberCache(bgInflightByReqId, requestId, meta, 32);
    }
    function maybePrewarm(pane) {
      const ts = now();
      const key = pane.conversationId || pane.paneKey;
      if (key === lastPrewarmKey && ts - lastPrewarmAt < 4000) return;
      lastPrewarmAt = ts;
      lastPrewarmKey = key;
      sendBinding({ requestId: `prewarm-${ts}-${++reqSeq}`, conversationId: pane.conversationId || '', paneKey: pane.paneKey, action: 'prewarm', turns: [] });
    }
    function requestPrediction(pane, st, turn) {
      if (!turn || dismissedFingerprints.has(turn.fingerprint) || st.currentFingerprint === turn.fingerprint || st.inflightFingerprint === turn.fingerprint) return;
      if (suggestionCache.has(turn.fingerprint)) { clearPaneNotice(st); applyCandidates(st, turn.fingerprint, suggestionCache.get(turn.fingerprint)); return; }
      const ts = now();
      const requestId = `pred-${ts}-${++reqSeq}`;
      const wireJson = fitPredictPayload({
        requestId,
        conversationId: pane.conversationId || '',
        paneKey: pane.paneKey,
        action: 'predict',
        turns: turn.turns,
        openingGoal: turn.openingGoal || '',
        projectName: turn.projectName || '',
      });
      if (!wireJson) {
        st.lastErrorFingerprint = turn.fingerprint;
        st.noticeText = 'Ghost context too large';
        st.noticeFingerprint = turn.fingerprint;
        st.noticeUntil = ts + noticeDurationMs;
        scheduleNoticeExpiry();
        syncOverlays();
        return;
      }
      cancelPaneInflight(pane, st);
      clearPaneNotice(st);
      st.inflightReqId = requestId; st.inflightFingerprint = turn.fingerprint; st.loadingStartedAt = ts;
      inflightByReqId.set(requestId, { editor: pane.editor, paneKey: pane.paneKey, conversationId: pane.conversationId, fingerprint: turn.fingerprint });
      ensureLoadingTimer();
      if (!disposed) try { requestBinding(wireJson); } catch {}
      syncOverlays();
    }
    function retryPrediction(editor) {
      const pane = discoverPanes().find((p) => p.editor === editor);
      const st = pane ? paneStates.get(editor) : null;
      if (!pane || !st || isPaneGenerating(pane) || !isEditorEmpty(editor)) return false;
      const turn = extractLatestTurn(pane);
      if (!turn) return false;
      st.lastErrorFingerprint = '';
      clearPaneNotice(st);
      requestPrediction(pane, st, turn);
      return true;
    }

    function cycleCandidate(editor, delta) {
      const st = paneStates.get(editor);
      if (!st || !Array.isArray(st.candidates) || st.candidates.length <= 1) return false;
      st.candidateIdx = (st.candidateIdx + delta + st.candidates.length) % st.candidates.length;
      st.currentSuggestion = st.candidates[st.candidateIdx] || '';
      syncOverlays();
      return true;
    }

    function syncOverlays(existingPanes) {
      if (disposed) return;
      if (isSuperseded()) { cleanup(); return; }
      const panes = Array.isArray(existingPanes) ? existingPanes : discoverPanes();
      const activeOverlays = new Set();
      for (const pane of panes) {
        const host = pane.editor.parentElement;
        if (!host) continue;
        const st = paneStates.get(pane.editor);
        let ov = host.querySelector ? host.querySelector(`.${OVERLAY_CLASS}`) : null;
        const baseEligible = Boolean(st && !st.accepting && isEditorEmpty(pane.editor) && !isEditorComposing(pane.editor) && !hasNativeSuggestedBadge(pane) && !hasOpenPopupInPane(pane) && !isPaneGenerating(pane));
        const showSuggestion = Boolean(baseEligible && st.currentSuggestion && st.currentFingerprint && !dismissedFingerprints.has(st.currentFingerprint));
        const showLoading = Boolean(!showSuggestion && baseEligible && st.inflightReqId && st.loadingStartedAt && (now() - st.loadingStartedAt) >= loadingDelayMs);
        const showNotice = Boolean(!showSuggestion && !showLoading && baseEligible && st.noticeText && st.noticeUntil > now() && (!st.noticeFingerprint || st.noticeFingerprint === st.seenIdleFingerprint));
        if (!showSuggestion && !showLoading && !showNotice) {
          if (ov) ov.hidden = true;
          if (host.removeAttribute) host.removeAttribute(ACTIVE_ATTR);
          if (host.style && host.__agyMinH) { host.style.minHeight = ''; host.__agyMinH = false; }
          continue;
        }
        if (!ov) {
          try {
            if (win.getComputedStyle && win.getComputedStyle(host).position === 'static') {
              if (!host.__agyPosSaved) {
                host.__agyPrevPos = host.style.position || '';
                host.__agyPosSaved = true;
              }
              host.style.position = 'relative';
            }
          } catch {}
          ov = doc.createElement('div');
          ov.className = OVERLAY_CLASS;
          ov.setAttribute('aria-hidden', 'true');
          const textEl = doc.createElement('span'); textEl.className = 'agy-ghost-text';
          const controls = doc.createElement('span'); controls.className = 'agy-ghost-controls';
          const cycleBtn = doc.createElement('kbd'); cycleBtn.className = 'agy-ghost-badge agy-ghost-cycle'; cycleBtn.title = 'Press ↓ (or Option+←/→) to cycle angles';
          cycleBtn.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); cycleCandidate(pane.editor, 1); });
          const retryBtn = doc.createElement('kbd'); retryBtn.className = 'agy-ghost-badge agy-ghost-retry'; retryBtn.textContent = '↻'; retryBtn.title = 'Retry ghost prediction'; retryBtn.hidden = true;
          retryBtn.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); retryPrediction(pane.editor); });
          const badge = doc.createElement('kbd'); badge.className = 'agy-ghost-badge agy-ghost-accept'; badge.textContent = '→'; badge.title = 'Press → or Tab to populate draft';
          badge.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); acceptSuggestion(pane.editor); });
          controls.appendChild(cycleBtn); controls.appendChild(retryBtn); controls.appendChild(badge);
          ov.appendChild(textEl); ov.appendChild(controls); host.appendChild(ov); createdOverlays.add(ov);
        }
        try {
          const cs = win.getComputedStyle && win.getComputedStyle(pane.editor);
          if (cs) {
            const sig = `${cs.paddingTop}|${cs.paddingLeft}|${cs.paddingRight}|${cs.fontSize}|${cs.lineHeight}`;
            if (ov.__agySig !== sig) { ov.__agySig = sig; Object.assign(ov.style, { paddingTop: cs.paddingTop, paddingLeft: cs.paddingLeft, paddingRight: cs.paddingRight, fontSize: cs.fontSize, lineHeight: cs.lineHeight }); }
          }
        } catch {}
        const textEl = ov.querySelector('.agy-ghost-text');
        const controlsEl = ov.querySelector('.agy-ghost-controls');
        const cycleBtn = ov.querySelector('.agy-ghost-cycle');
        const retryBtn = ov.querySelector('.agy-ghost-retry');
        const acceptBtn = ov.querySelector('.agy-ghost-accept');
        if (showLoading) {
          ov.className = `${OVERLAY_CLASS} agy-ghost-loading`;
          const pct = computeProgressPct(st.loadingStartedAt);
          const loadText = `Loading ghost prediction… ${pct}%`;
          if (textEl && textEl.textContent !== loadText) textEl.textContent = loadText;
          if (controlsEl) controlsEl.hidden = true;
        } else if (showNotice) {
          ov.className = `${OVERLAY_CLASS} agy-ghost-notice`;
          if (textEl && textEl.textContent !== st.noticeText) textEl.textContent = st.noticeText;
          if (controlsEl) controlsEl.hidden = false;
          if (cycleBtn) { cycleBtn.textContent = ''; cycleBtn.hidden = true; }
          if (acceptBtn) acceptBtn.hidden = true;
          if (retryBtn) retryBtn.hidden = false;
        } else {
          ov.className = OVERLAY_CLASS;
          if (textEl && textEl.textContent !== st.currentSuggestion) textEl.textContent = st.currentSuggestion;
          if (controlsEl) controlsEl.hidden = false;
          if (retryBtn) retryBtn.hidden = true;
          if (acceptBtn) acceptBtn.hidden = false;
          if (cycleBtn) {
            const total = Array.isArray(st.candidates) ? st.candidates.length : 1;
            if (total > 1) { cycleBtn.textContent = `↓ ${st.candidateIdx + 1}/${total}`; cycleBtn.hidden = false; }
            else { cycleBtn.textContent = ''; cycleBtn.hidden = true; }
          }
        }
        ov.hidden = false; host.setAttribute(ACTIVE_ATTR, 'true'); activeOverlays.add(ov);
        try {
          const needed = ov.scrollHeight || 0;
          const edH = pane.editor.clientHeight || 0;
          if (needed > edH && needed <= 72 && host.style) { host.style.minHeight = `${needed}px`; host.__agyMinH = true; }
          else if (host.style && host.__agyMinH) { host.style.minHeight = ''; host.__agyMinH = false; }
        } catch {}
      }
      for (const ov of Array.from(createdOverlays)) {
        if (!activeOverlays.has(ov)) {
          ov.hidden = true;
          if (ov.parentElement && ov.parentElement.removeAttribute) ov.parentElement.removeAttribute(ACTIVE_ATTR);
          if (ov.parentElement && ov.parentElement.style && ov.parentElement.__agyMinH) { ov.parentElement.style.minHeight = ''; ov.parentElement.__agyMinH = false; }
          if (ov.isConnected === false) createdOverlays.delete(ov);
        }
      }
    }

    function validateLease(lease) {
      if (disposed || !lease || !lease.editor) return false;
      const st = paneStates.get(lease.editor);
      if (!st || st.epoch !== lease.epoch || st.currentFingerprint !== lease.fingerprint || !isEditorFocused(lease.editor) || !isEditorEmpty(lease.editor) || isEditorComposing(lease.editor)) return false;
      const livePane = discoverPanes().find((p) => p.editor === lease.editor);
      if (!livePane || livePane.paneKey !== lease.paneKey || livePane.conversationId !== lease.conversationId ||
        isPaneGenerating(livePane) || hasNativeSuggestedBadge(livePane) || hasOpenPopupInPane(livePane)) return false;
      const liveTurn = extractLatestTurn(livePane);
      const isPushOnlyLease = typeof lease.fingerprint === 'string' && lease.fingerprint.endsWith(':push');
      return isPushOnlyLease ? !liveTurn : Boolean(liveTurn && liveTurn.fingerprint === lease.fingerprint);
    }

    function acceptSuggestion(editor) {
      if (disposed || !editor) return false;
      const pane = discoverPanes().find((p) => p.editor === editor);
      const st = pane ? paneStates.get(editor) : null;
      if (!pane || !st || !st.currentSuggestion || !st.currentFingerprint || dismissedFingerprints.has(st.currentFingerprint)) return false;
      if (st.paneKey !== pane.paneKey || st.conversationId !== pane.conversationId) {
        st.currentSuggestion = '';
        st.currentFingerprint = '';
        syncOverlays();
        return false;
      }
      if (!isEditorFocused(editor) && editor.focus) try { editor.focus(); } catch {}
      const lease = { epoch: st.epoch, paneKey: pane.paneKey, conversationId: pane.conversationId, fingerprint: st.currentFingerprint, editor };
      if (!validateLease(lease)) { syncOverlays(); return false; }

      const text = st.currentSuggestion;
      st.accepting = true;
      syncOverlays();
      try {
        const sel = win.getSelection && win.getSelection();
        if (sel && doc.createRange) {
          const r = doc.createRange(); r.selectNodeContents((editor.querySelector && editor.querySelector('p')) || editor);
          r.collapse(false); sel.removeAllRanges(); sel.addRange(r);
        }
      } catch {}

      insertingEditor = editor;
      try {
        const InputEv = win.InputEvent || globalScope.InputEvent;
        if (typeof InputEv === 'function') editor.dispatchEvent(new InputEv('beforeinput', { inputType: 'insertText', data: text, bubbles: true, cancelable: true }));
      } finally { insertingEditor = null; }

      let frameId;
      frameId = raf(() => {
        pendingRafs.delete(frameId);
        st.accepting = false;
        if (!isEditorEmpty(editor)) { syncOverlays(); return; }
        if (!validateLease(lease)) { syncOverlays(); return; }
        insertingEditor = editor;
        try {
          const DT = win.DataTransfer || globalScope.DataTransfer, ClipEv = win.ClipboardEvent || globalScope.ClipboardEvent;
          if (typeof DT === 'function' && typeof ClipEv === 'function') {
            const dt = new DT(); dt.setData('text/plain', text);
            editor.dispatchEvent(new ClipEv('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
          }
        } finally { insertingEditor = null; }
        syncOverlays();
      });
      pendingRafs.add(frameId);
      return true;
    }

    function reconcile() {
      if (disposed) return;
      if (isSuperseded()) { cleanup(); return; }
      const panes = discoverPanes(), active = new Set(panes.map((p) => p.editor));
      for (const ed of Array.from(paneStates.keys())) {
        if (!active.has(ed)) {
          clearDwell(ed);
          cancelPaneInflight(null, paneStates.get(ed));
          paneStates.delete(ed);
        }
      }
      for (const pane of panes) {
        const st = getOrCreateState(pane);
        if (st.paneKey !== pane.paneKey || st.conversationId !== pane.conversationId) {
          clearDwell(pane.editor);
          detachPaneInflightToBg(st);
          Object.assign(st, { paneKey: pane.paneKey, conversationId: pane.conversationId, epoch: nextEpoch(), wasGenerating: false, accepting: false, seenIdleFingerprint: '', armedFingerprint: '', lastErrorFingerprint: '', noticeText: '', noticeFingerprint: '', noticeUntil: 0, currentFingerprint: '', candidates: [], candidateIdx: 0, currentSuggestion: '' });
        }
        if (isPaneGenerating(pane)) {
          clearDwell(pane.editor);
          if (!st.wasGenerating) maybePrewarm(pane);
          Object.assign(st, { wasGenerating: true, lastErrorFingerprint: '', noticeText: '', noticeFingerprint: '', noticeUntil: 0, currentSuggestion: '', candidates: [], candidateIdx: 0, currentFingerprint: '', armedFingerprint: '' });
          cancelPaneInflight(pane, st); continue;
        }
        const justFinished = st.wasGenerating; st.wasGenerating = false;
        const turn = extractLatestTurn(pane);
        if (!turn) { clearDwell(pane.editor); st.currentSuggestion = ''; st.candidates = []; st.candidateIdx = 0; st.currentFingerprint = ''; continue; }
        const prevFp = st.seenIdleFingerprint; st.seenIdleFingerprint = turn.fingerprint;
        if (st.currentFingerprint && st.currentFingerprint !== turn.fingerprint) { st.currentFingerprint = ''; st.currentSuggestion = ''; st.candidates = []; st.candidateIdx = 0; st.epoch = nextEpoch(); }
        if (dismissedFingerprints.has(turn.fingerprint)) { clearDwell(pane.editor); continue; }
        if (suggestionCache.has(turn.fingerprint)) {
          clearDwell(pane.editor);
          if (st.currentFingerprint !== turn.fingerprint) applyCandidates(st, turn.fingerprint, suggestionCache.get(turn.fingerprint));
          continue;
        }
        if (noneFingerprints.has(turn.fingerprint)) { clearDwell(pane.editor); continue; }
        if (st.lastErrorFingerprint === turn.fingerprint) { clearDwell(pane.editor); continue; }
        if (justFinished && turn.fingerprint !== prevFp) {
          clearDwell(pane.editor);
          st.armedFingerprint = turn.fingerprint; st.epoch = nextEpoch();
          requestPrediction(pane, st, turn);
          continue;
        }
        if (st.armedFingerprint === turn.fingerprint) { clearDwell(pane.editor); requestPrediction(pane, st, turn); continue; }
        if (st.inflightFingerprint === turn.fingerprint || !isEditorEmpty(pane.editor)) continue;
        const pendingDwell = dwellTimers.get(pane.editor);
        if (!pendingDwell || pendingDwell.fingerprint !== turn.fingerprint) {
          clearDwell(pane.editor);
          const fp = turn.fingerprint;
          const timer = setTimeout(() => {
            dwellTimers.delete(pane.editor);
            if (disposed) return;
            const livePane = discoverPanes().find((p) => p.editor === pane.editor);
            const liveSt = livePane ? paneStates.get(pane.editor) : null;
            if (!livePane || !liveSt || isPaneGenerating(livePane) || !isEditorEmpty(livePane.editor)) return;
            const liveTurn = extractLatestTurn(livePane);
            if (!liveTurn || liveTurn.fingerprint !== fp || dismissedFingerprints.has(fp) || noneFingerprints.has(fp)) return;
            requestPrediction(livePane, liveSt, liveTurn);
          }, idleDwellMs);
          dwellTimers.set(pane.editor, { fingerprint: fp, timer });
        }
      }
      syncOverlays(panes);
    }

    const scheduleReconcile = (ms = 30) => { if (!disposed) { if (scanTimer) clearTimeout(scanTimer); scanTimer = setTimeout(() => { scanTimer = null; reconcile(); }, ms); } };
    const scheduleImeSettle = (ed) => { if (!ed) return; const prev = imeSettleTimers.get(ed); if (prev !== undefined) cancelRaf(prev); imeSettleTimers.set(ed, raf(() => { imeSettleTimers.delete(ed); syncOverlays(); })); };
    const resolveEventEditor = (ev) => {
      const t = ev && ev.target, el = t && t.closest ? t : t && t.parentElement;
      return (el && el.closest && el.closest(LEXICAL_SEL)) || (doc.activeElement && doc.activeElement.closest && doc.activeElement.closest(LEXICAL_SEL)) || null;
    };

    function onKeyDown(ev) {
      if (disposed) return;
      if (isSuperseded()) { cleanup(); return; }
      const ed = resolveEventEditor(ev);
      if (ev.isComposing || ev.keyCode === 229) { if (ed) { bumpEditorEpoch(ed); scheduleImeSettle(ed); } syncOverlays(); return; }
      if (!ed || isEditorComposing(ed)) return;
      const bare = !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey;
      if (!isEditorEmpty(ed)) {
        if (ev.key === 'Enter' && bare) { const pane = discoverPanes().find((p) => p.editor === ed); if (pane && !hasOpenPopupInPane(pane)) { maybePrewarm(pane); scheduleReconcile(30); } }
        return;
      }
      const st = paneStates.get(ed);
      if (st && st.noticeText && ev.key === 'Escape') { clearPaneNotice(st); syncOverlays(); return; }
      if (!st || !st.currentSuggestion || !st.currentFingerprint || dismissedFingerprints.has(st.currentFingerprint)) return;
      if (ev.key === 'Escape') { dismissedFingerprints.add(st.currentFingerprint); st.currentSuggestion = ''; st.candidates = []; st.candidateIdx = 0; bumpEditorEpoch(ed); syncOverlays(); return; }
      if (st.candidates && st.candidates.length > 1) {
        const isCycleNext = (ev.key === 'ArrowDown' && bare) || (ev.key === 'ArrowRight' && ev.altKey && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey);
        const isCyclePrev = ev.key === 'ArrowLeft' && ev.altKey && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey;
        if (isCycleNext || isCyclePrev) {
          const pane = discoverPanes().find((p) => p.editor === ed);
          if (!pane || hasNativeSuggestedBadge(pane) || hasOpenPopupInPane(pane) || isPaneGenerating(pane)) { syncOverlays(); return; }
          ev.preventDefault(); ev.stopPropagation();
          cycleCandidate(ed, isCyclePrev ? -1 : 1);
          return;
        }
      }
      if ((ev.key === 'ArrowRight' || ev.key === 'Tab') && bare) {
        const pane = discoverPanes().find((p) => p.editor === ed);
        if (!pane || hasNativeSuggestedBadge(pane) || hasOpenPopupInPane(pane) || isPaneGenerating(pane)) { syncOverlays(); return; }
        ev.preventDefault(); ev.stopPropagation(); acceptSuggestion(ed); return;
      }
      if (!['Shift', 'Control', 'Meta', 'Alt'].includes(ev.key)) { bumpEditorEpoch(ed); syncOverlays(); }
    }

    const onCompStart = (ev) => { const ed = resolveEventEditor(ev); if (ed) { composingEditors.add(ed); bumpEditorEpoch(ed); syncOverlays(); } };
    const onCompEnd = (ev) => { const ed = resolveEventEditor(ev); if (ed) { composingEditors.delete(ed); bumpEditorEpoch(ed); scheduleImeSettle(ed); syncOverlays(); } };
    const onInputMut = (ev) => { const ed = resolveEventEditor(ev); if (ed && ed === insertingEditor) return; if (ed) { clearPaneNotice(paneStates.get(ed)); bumpEditorEpoch(ed); } syncOverlays(); };
    const onFocusMut = (ev) => { const ed = resolveEventEditor(ev); if (ed) bumpEditorEpoch(ed); else bumpAllEpochs(); syncOverlays(); };
    const onNav = () => { bumpAllEpochs(); scheduleReconcile(20); };
    const onTakeover = () => { if (!disposed && isSuperseded()) cleanup(); };

    function deliverSuggestion(rawJson) {
      if (disposed) return;
      let resp; try { resp = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson; } catch { return; }
      if (!resp || typeof resp !== 'object') return;
      const hasReqId = typeof resp.requestId === 'string' && resp.requestId.length > 0;
      const meta = hasReqId ? inflightByReqId.get(resp.requestId) : null;
      const bgMeta = hasReqId && !meta ? bgInflightByReqId.get(resp.requestId) : null;
      if (hasReqId && !meta && !bgMeta) return; // Drop late/canceled request responses immediately.
      if (meta) inflightByReqId.delete(resp.requestId);
      if (Number.isFinite(resp.latencyMs) && resp.latencyMs >= 400 && !resp.cached) {
        emaLatencyMs = Math.round(Math.min(16000, Math.max(1500, emaLatencyMs * 0.65 + resp.latencyMs * 0.35)));
      }
      const text = resp.ok && typeof resp.suggestion === 'string' ? resp.suggestion.trim() : '';
      const rawList = resp.ok && Array.isArray(resp.candidates) ? resp.candidates.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 3) : [];
      const candList = rawList.length > 0 ? rawList : text ? [text] : [];
      if (bgMeta) {
        bgInflightByReqId.delete(resp.requestId);
        if (candList.length > 0 && !dismissedFingerprints.has(bgMeta.fingerprint)) {
          noneFingerprints.delete(bgMeta.fingerprint);
          rememberCache(suggestionCache, bgMeta.fingerprint, candList);
        }
        return;
      }
      const panes = discoverPanes();
      for (const pane of panes) {
        const match = hasReqId
          ? Boolean(meta && pane.editor === meta.editor && pane.paneKey === meta.paneKey)
          : resp.paneKey
            ? pane.paneKey === resp.paneKey
            : Boolean(resp.conversationId && pane.conversationId === resp.conversationId);
        if (!match) continue;
        const st = getOrCreateState(pane);
        if (meta && st.inflightReqId === resp.requestId) { st.inflightReqId = ''; st.inflightFingerprint = ''; st.loadingStartedAt = 0; }
        const liveTurn = extractLatestTurn(pane);
        const liveFp = (liveTurn && liveTurn.fingerprint) || '';
        let fp = '';
        let isFresh = false;
        if (hasReqId) {
          fp = meta.fingerprint;
          isFresh = Boolean(liveFp && fp === liveFp);
        } else if (liveFp) {
          // Requestless Stop-hook pushes carry no originating turn fingerprint: drop if DOM
          // moved ahead of reconciled state so stale Turn A pushes never bind to Turn B.
          if (st.seenIdleFingerprint && liveFp !== st.seenIdleFingerprint) continue;
          fp = liveFp;
          isFresh = true;
        } else {
          // If a previously observed turn disappeared from the DOM, drop stale pushes.
          if (st.seenIdleFingerprint) continue;
          fp = `${pane.paneKey}:push`;
          isFresh = true;
        }
        if (dismissedFingerprints.has(fp)) continue;
        if (candList.length > 0) {
          noneFingerprints.delete(fp);
          if (st.lastErrorFingerprint === fp) st.lastErrorFingerprint = '';
          if (hasReqId) rememberCache(suggestionCache, fp, candList);
          if (!isFresh) continue;
          clearPaneNotice(st);
        } else {
          const isTransient = resp.status === 'error' || resp.status === 'canceled' || /\b(?:canceled|aborted|error|timed?\s*out|timeout)\b/i.test(String(resp.reason || ''));
          if (isTransient) {
            if (isFresh && (resp.status === 'error' || /\b(?:error|timed?\s*out|timeout)\b/i.test(String(resp.reason || '')))) {
              st.lastErrorFingerprint = fp;
              st.noticeText = /\btimed?\s*out|timeout\b/i.test(String(resp.reason || '')) ? 'Ghost prediction timed out' : 'Ghost prediction unavailable';
              st.noticeFingerprint = fp;
              st.noticeUntil = now() + noticeDurationMs;
              scheduleNoticeExpiry();
            }
          } else if (hasReqId) {
            rememberSet(noneFingerprints, fp);
          }
          if (!isFresh) continue;
        }
        applyCandidates(st, fp, candList);
      }
      syncOverlays(panes);
    }

    const observer = typeof win.MutationObserver === 'function' && doc.body
      ? new win.MutationObserver((records) => {
          if (disposed) return;
          if (isSuperseded()) { cleanup(); return; }
          for (const rec of records) {
            const el = rec.target && rec.target.nodeType === 1 ? rec.target : rec.target && rec.target.parentElement;
            if (el && el.closest && el.closest(`.${OVERLAY_CLASS}`)) continue;
            const ed = el && el.closest && el.closest(LEXICAL_SEL);
            if (ed && ed !== insertingEditor) bumpEditorEpoch(ed);
            scheduleReconcile(20); break;
          }
        })
      : null;
    if (observer && doc.body) observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-cascade-id', 'data-quotable-pane-cascade-id', 'data-testid', 'hidden'] });

    const docEvents = [['keydown', onKeyDown], ['compositionstart', onCompStart], ['compositionend', onCompEnd], ['beforeinput', onInputMut], ['input', onInputMut], ['focusin', onFocusMut], ['focusout', onFocusMut], [TAKEOVER_EVENT, onTakeover]];
    for (const [evName, fn] of docEvents) doc.addEventListener(evName, fn, true);
    if (win.addEventListener) { win.addEventListener('popstate', onNav); win.addEventListener('hashchange', onNav); }

    function cleanup() {
      disposed = true;
      if (rootEl && rootEl.getAttribute && rootEl.getAttribute(INSTANCE_ATTR) === instanceId && rootEl.removeAttribute) {
        rootEl.removeAttribute(INSTANCE_ATTR);
      }
      if (scanTimer) clearTimeout(scanTimer); scanTimer = null;
      if (loadingTimer) clearInterval(loadingTimer); loadingTimer = null;
      if (noticeTimer) clearTimeout(noticeTimer); noticeTimer = null;
      for (const d of dwellTimers.values()) clearTimeout(d.timer); dwellTimers.clear();
      for (const id of pendingRafs) cancelRaf(id); pendingRafs.clear();
      for (const id of imeSettleTimers.values()) cancelRaf(id); imeSettleTimers.clear();
      composingEditors.clear();
      if (observer) observer.disconnect();
      for (const [evName, fn] of docEvents) doc.removeEventListener(evName, fn, true);
      if (win.removeEventListener) { win.removeEventListener('popstate', onNav); win.removeEventListener('hashchange', onNav); }
      for (const ov of createdOverlays) {
        const host = ov.parentElement;
        if (host) {
          if (host.removeAttribute) host.removeAttribute(ACTIVE_ATTR);
          if (host.style && host.__agyMinH) { host.style.minHeight = ''; host.__agyMinH = false; }
          if (host.style && host.__agyPosSaved) { host.style.position = host.__agyPrevPos || ''; host.__agyPosSaved = false; delete host.__agyPrevPos; }
        }
        if (ov.remove) ov.remove();
      }
      createdOverlays.clear(); paneStates.clear(); inflightByReqId.clear(); bgInflightByReqId.clear();
      try { delete win.__agyGhostDeliver; delete win.__agyGhostCleanup; } catch {}
    }

    win.__agyGhostDeliver = deliverSuggestion;
    win.__agyGhostCleanup = cleanup;
    reconcile();
    return { reconcile, deliverSuggestion, acceptSuggestion, syncOverlays, cleanup, getPaneState: (ed) => paneStates.get(ed) || null, bumpEditorEpoch, hasOpenPopupInPane, hasNativeSuggestedBadge, validateLease, discoverPanes };
  }

  globalScope.__agyGhostMount = mountComposerGhost;
  if (globalScope.__AGY_GHOST_AUTO_MOUNT !== false && typeof globalScope.document !== 'undefined') {
    mountComposerGhost({ window: globalScope, document: globalScope.document });
  }
})(typeof window !== 'undefined' ? window : globalThis);
