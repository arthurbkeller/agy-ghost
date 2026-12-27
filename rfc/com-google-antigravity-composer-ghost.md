<!-- SPDX-License-Identifier: Apache-2.0 -->
# RFC: `com.google.antigravity/composer-ghost` v1 Host API

- **Status:** Proposal (Independent Clean-Room Upstream RFC)
- **Target Host:** Google Antigravity Desktop App (`v2.43+`) & Antigravity Web/Hub
- **Related Upstream Issues:** [`google-antigravity/antigravity-cli#1280`](https://github.com/google-antigravity/antigravity-cli/issues/1280), [`#2367`](https://github.com/google-antigravity/antigravity-cli/issues/2367)
- **Extension Namespace:** `com.google.antigravity/composer-ghost` (aligns with `com.google.antigravity/ui` and SEP-1865 MCP Apps)
- **Authors:** `agy-ghost` Contributors

## 1. Motivation

Developers using coding agents frequently type predictable next steps after an assistant finishes a turn (for example, `"Run the auth refresh unit tests"` or `"Update the migration rollback script"`). Antigravity `v2.42+` already includes internal native suggestion plumbing (`[data-testid="suggested-input-tab-badge"]`), yet third-party plugins today face an undesirable trilemma:

1. **MCP App Side Pane (`aux_pane`)** is zero-CDP, but cannot render inline dimmed ghost text inside the native Lexical composer or populate an unsent editable draft (`ui/message` sends immediately; `ui/update-model-context` attaches a context pill only).
2. **Electron localhost CDP (`--remote-debugging-port=0`)** delivers inline ghost UX today, but exposes the Electron renderer to same-UID local processes and depends on internal DOM selectors.
3. **macOS Accessibility (`AXUIElement` + `CGEventTap` + `NSPanel`)** is structurally fragile against Electron/Lexical and requires OS-wide TCC privileges across every application on the workstation (including password managers and banking browsers).

This RFC specifies a minimal, host-initiated, zero-DOM, zero-keystroke-snooping JSON-RPC extension, **`com.google.antigravity/composer-ghost` v1**, that allows explicitly authorized plugins to supply **draft-only** inline ghost suggestions rendered natively by Antigravity.

## 2. Design Principles & Security Invariants

1. **Host-Initiated Opaque Tickets:** The plugin never queries focus, window layout, pane structure, keystrokes, or DOM state. The host initiates each request only when a composer is idle, focused, empty, and eligible, issuing a single-use unguessable `ticket` (>=128 bits CSPRNG entropy) bound privately by the host to `(plugin, account, workspace, window, pane, conversation, editorInstance, turnRevision, draftRevision, focusEpoch)`.
2. **Draft-Only Acceptance (Zero Auto-Send):** Accepting a ghost suggestion populates plain text into the editable Lexical composer in a single undoable transaction and places the caret at the end. There is no `send`, `submit`, or `execute` field in the protocol. Pressing `Enter` remains strictly an independent user action.
3. **Host-Exclusive UI & First-Party Precedence:** Antigravity exclusively owns inline ghost rendering, font/theme/zoom alignment, placeholder suppression, IME composition checks, `@`/`/` popup suppression, attachment/chip emptiness checks, and `ArrowRight`/`Tab`/`Escape` handling. Whenever Antigravity's native first-party suggestion (`suggested-input-tab-badge`) is available, the host immediately gives first-party UI precedence and cancels any external ticket.
4. **Prose-Only Bounded Context:** The host supplies only a bounded prose-only projection (`tail`) of the last completed user message and final assistant visible prose, omitting thinking blocks, raw tool stdout/stderr, file dumps, and credentials before data leaves the host.
5. **Conservative v1 Wire Envelope:** Version 1 intentionally caps responses at `maxCandidates: 1`, `<=120` Unicode scalar values, and `<=20` words so single-line inline host rendering stays predictable and low-risk. Standalone adapters (such as `agy-ghost`'s opt-in CDP adapter) may support multi-candidate cycling (`3` candidates, `<=180` chars) outside this host contract; multi-candidate negotiation is deferred to a potential v2 extension.
6. **Explicit Runtime Consent:** Because local config edits can bypass initial review dialogs, `composer-ghost` MUST be gated behind a dedicated, default-off **Composer Prediction** consent toggle enforced at runtime on every request, scoped to explicitly permitted workspaces and instantaneously revocable.

## 3. Capability Negotiation & Discovery

During MCP `initialize`, a supporting host advertises the extension alongside `com.google.antigravity/ui`:

```json
{
  "capabilities": {
    "extensions": {
      "com.google.antigravity/composer-ghost": {
        "versions": [1],
        "modes": ["draft"],
        "maxCandidates": 1,
        "maxChars": 120,
        "maxBytes": 480,
        "defaultExpiresInMs": 5000,
        "maxLifetimeMs": 15000,
        "acceptKeys": ["ArrowRight", "Tab"]
      }
    }
  }
}
```

### Fallback Discovery RPC (`com.google.antigravity/composer-ghost/status`)

Because some MCP SDK clients strip unknown capability extension keys, hosts MUST also expose a read-only discovery method that reveals zero conversation, focus, or draft state:

- **Request:**
  ```json
  {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "com.google.antigravity/composer-ghost/status",
    "params": {}
  }
  ```
- **Response (supported):**
  ```json
  {
    "jsonrpc": "2.0",
    "id": 1,
    "result": {
      "version": 1,
      "enabled": true,
      "mode": "draft"
    }
  }
  ```
- **Unsupported host:** Standard JSON-RPC `-32601` (Method not found).

## 4. Wire Protocol (JSON-RPC 2.0)

### 4.1 Host -> Provider: `com.google.antigravity/composer-ghost/predict`

Issued by the host after an assistant turn completes cleanly (`NO_TOOL_CALL`, `fullyIdle === true`, no active continuation) and the target composer is empty, non-composing, and lacks a native suggestion.

```json
{
  "jsonrpc": "2.0",
  "id": 17,
  "method": "com.google.antigravity/composer-ghost/predict",
  "params": {
    "version": 1,
    "ticket": "ag-ghost-9f3a7d1e8c4b2a107c5e2b4d8a0f1c3e",
    "turnRef": "turn-opaque-42",
    "expiresInMs": 5000,
    "locale": "en",
    "tail": {
      "lastUser": "Add unit tests for the token refresh middleware.",
      "lastAssistant": "Added refresh middleware unit tests in tests/auth.test.mjs covering expiry and clock skew."
    }
  }
}
```

**Field constraints & deadline semantics:**
- `ticket` (string): Single-use opaque token containing at least 128 bits of CSPRNG entropy (32 lowercase hex characters after the prefix in the example above).
- `turnRef` (string): Opaque turn identifier (never raw filesystem paths or internal database keys).
- `expiresInMs` (integer): Maximum host wait budget in milliseconds (recommended default `5000` ms, configurable up to `15000` ms). Providers backed by cold-start CLI harnesses (`3.3s - 6.3s` uncached) SHOULD prewarm on `PreInvocation(invocationNum === 0)` or keep a 0-turn standby worker so predictions complete within the deadline; if a deadline elapses, the host sends `cancel` and drops any late response without surfacing an error toast.
- `tail.lastUser` (string, `<= 600` chars): Bounded visible user prose.
- `tail.lastAssistant` (string, `<= 1400` chars): Bounded visible assistant prose with tool outputs, code dumps, and thinking blocks excluded.

### 4.2 Provider -> Host Response (Strict Schema, `additionalProperties: false`)

- **Suggest:**
  ```json
  {
    "jsonrpc": "2.0",
    "id": 17,
    "result": {
      "ticket": "ag-ghost-9f3a7d1e8c4b2a107c5e2b4d8a0f1c3e",
      "text": "Run the full test suite to check for regressions"
    }
  }
  ```
- **Abstain (`NONE`):**
  ```json
  {
    "jsonrpc": "2.0",
    "id": 17,
    "result": {
      "ticket": "ag-ghost-9f3a7d1e8c4b2a107c5e2b4d8a0f1c3e",
      "text": null
    }
  }
  ```

**Forbidden fields:** Any response containing unrecognized keys, HTML/CSS styling, keybinding overrides, cursor ranges, or send/execute directives MUST be rejected by the host.

### 4.3 Host -> Provider Notification: `com.google.antigravity/composer-ghost/cancel`

Sent immediately whenever the user types, switches panes/conversations, opens an `@`/`/` menu, begins IME composition, triggers generation, the `expiresInMs` deadline elapses, or a first-party suggestion appears:

```json
{
  "jsonrpc": "2.0",
  "method": "com.google.antigravity/composer-ghost/cancel",
  "params": {
    "ticket": "ag-ghost-9f3a7d1e8c4b2a107c5e2b4d8a0f1c3e"
  }
}
```

Cancellation is final; any late response referencing a canceled or expired `ticket` MUST be silently dropped.

### 4.4 Conformance Scenarios

| Scenario | Wire Sequence | Required Host Outcome |
|---|---|---|
| **1. Valid suggestion** | Host sends `predict(ticket=T1)` -> Provider replies `{ticket: T1, text: "Run the unit tests"}` within `expiresInMs` while composer stays empty and focused. | Render dimmed ghost text + accept badge; bare `→`/`Tab` inserts plain text into editable draft without sending. |
| **2. Explicit abstention** | Host sends `predict(ticket=T2)` -> Provider replies `{ticket: T2, text: null}`. | Render nothing; do not re-query for the same `turnRef`. |
| **3. Mid-flight cancel** | Host sends `predict(ticket=T3)` -> User types a character -> Host sends `cancel(ticket=T3)`. | Provider aborts in-flight inference; composer stays untouched. |
| **4. Late response after cancel/timeout** | `cancel(ticket=T3)` already sent (or `expiresInMs` elapsed) -> Provider later returns `{ticket: T3, text: "Stale draft"}`. | Host silently drops response; never renders or mutates composer. |

## 5. Host Validation & Acceptance Lifecycle

Before displaying a returned `text` string, the host MUST enforce all of the following fail-closed checks:

1. **Ticket & Epoch Revalidation:** The `ticket` matches the currently active `(window, pane, conversation, editorInstance, turnRevision, draftRevision, focusEpoch)` and has not expired (`<= 15000` ms display lease).
2. **Encoding & Bounds:** Single plain-text line (`1..120` Unicode scalar values, `<= 480` UTF-8 bytes, `<= 20` words); zero ASCII control chars (`\r`, `\n`, `\t`, NUL); zero BiDi overrides (`U+202A-U+202E`, `U+2066-U+2069`) or zero-width joiners (`\u200B-\u200D`, `\uFEFF`); must not start with `/` (slash command) or `@` (mention trigger).
3. **Atomic Acceptance:** On bare `ArrowRight` (or host-configured `Tab` when no completion menu is open), the host synchronously revalidates the ticket, inserts `text` as plain text inside a single undoable Lexical `editor.update(...)` transaction, collapses selection to the end, and leaves the composer focused and unsent.
4. **Dismissal & Rate Limits:** Pressing `Escape` or typing any character dismisses the suggestion for `turnRef` without re-querying. At most 1 `predict` request per completed eligible turn; providers repeatedly returning malformed payloads or exceeding deadlines are automatically disabled for the session.

## 6. Optional Non-Breaking `Stop` Hook Field

For plugins using `hooks.json` alongside an MCP server or sidecar, the host MAY include an advisory read-only field in `Stop` hook stdin payloads:

```json
{
  "composerGhost": {
    "version": 1,
    "turnRef": "turn-opaque-42",
    "eligible": true
  }
}
```

The `Stop` hook stdout contract remains unchanged (strict protojson allow/continue), while actual ghost suggestions are delivered exclusively through the asynchronous `com.google.antigravity/composer-ghost/predict` RPC once continuations and background tasks settle.

## 7. Security & Privacy Considerations

- **Mitigating Trust-Boundary Laundering:** By keeping acceptance strictly draft-only, stripping untrusted tool outputs from `tail`, rejecting leading `/` commands, and exposing clear visual provenance (dimmed ghost styling + subtle `→` badge), the host ensures a single accidental keypress can never directly execute a command or send a message.
- **Zero Surface Escalation:** Eliminates every reason for third-party productivity plugins to request Electron CDP flags, patch `app.asar`, or ask macOS users for OS-wide Accessibility / Input Monitoring permissions.
- **Backward Compatibility:** Hosts that do not implement `com.google.antigravity/composer-ghost` omit the capability and answer `-32601` to `/status`; plugins degrade gracefully to the MCP App Side Pane (`aux_pane`).
