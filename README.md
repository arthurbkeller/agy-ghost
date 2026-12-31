<!-- SPDX-License-Identifier: Apache-2.0 -->
# agy-ghost

[![CI](https://github.com/arthurbkeller/agy-ghost/actions/workflows/ci.yml/badge.svg)](https://github.com/arthurbkeller/agy-ghost/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Node.js >=22.13](https://img.shields.io/badge/node-%3E%3D22.13-339933.svg)](./package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](./package.json)

![agy-ghost: Inline next-step ghost predictions for Google Antigravity](docs/assets/agy-ghost-hero-dark.png)

Independent, zero-runtime-dependency **Gemini Helium (`gemini-helium-low`)** inline composer predictor for **Google Antigravity Desktop**, paired with an experimental zero-CDP MCP App Side Pane and an upstream Host API RFC ([`com.google.antigravity/composer-ghost` v1](./rfc/com-google-antigravity-composer-ghost.md)) addressing [`google-antigravity/antigravity-cli#1280`](https://github.com/google-antigravity/antigravity-cli/issues/1280) and [`#2367`](https://github.com/google-antigravity/antigravity-cli/issues/2367).

- **Inline ghost text for Antigravity Desktop (macOS-verified, opt-in localhost CDP):** Dimmed 2-line ghost predictions inside Antigravity's native Lexical composer, an estimated `Loading ghost prediction… XX%` indicator (capped at `96%`, with a brief clickable `[↻]` timeout retry notice), and clickable `↓ 1/3` + `→` badges across chats with cached restore on chat switch (no extra prediction call) and persistent restore if you delete your draft back to empty. Press bare **`ArrowRight` (`→`)** or **`Tab`** to populate an editable draft (**never auto-sends**), bare **`↓`** (or **`Option+←/→`**) to cycle up to 3 ranked angles, `Enter` to send normally, or `Esc` to dismiss. Automatically yields whenever Antigravity's native `[data-testid="suggested-input-tab-badge"]` appears.
- **Experimental Zero-CDP MCP App Side Pane:** Independent plugin built on Antigravity's MCP Apps (`aux_pane`) interface with per-view prediction source binding, `PreInvocation`/`Stop` hooks, and an **Edit & Send** Quick Composer (`Send to Owning Chat` always targets the chat that owns the side pane). Not yet field-tested inside live Antigravity Desktop.
- **Zero External npm Dependencies:** Pure Node.js `>=22.13` built-ins (`WebSocket`, `fetch`, `crypto`, `node:test`), `<400 LOC` pure core (`packages/core/`), Apache-2.0 licensed.

The composer combines fragments of the latest assistant reply and keeps up to 6,000 characters. After four user turns it drops the opening goal. Predictions favor the next step in the current plan. Existing idle chats wait 250 ms before requesting a prediction.

## Live Runtime Demo

![agy-ghost inline composer demo: pulsing progress, 3-way angle cycling, editable draft](docs/assets/agy-ghost-demo.gif)

*Rendered directly from [`adapters/desktop-cdp/composer-ghost.js`](./adapters/desktop-cdp/composer-ghost.js) on a synthetic turn: pulsing `Loading ghost prediction… XX%` -> bare `↓` cycling through 3 ranked angles (`↓ 1/3`..`3/3`) -> bare `→` populating an editable draft without auto-sending.*

## Support & Verification Status (`v1.1.0`)

| Platform / Surface | Status in `v1.1.0` | Notes |
|---|---|---|
| **macOS (Apple Silicon) + Opt-In Inline CDP (`install-mac`)** | Previously verified on Antigravity `v2.43.1` | Silent `LaunchAgent`, Dock launcher app, live `agy` Helium E2E, cold quit/reopen, and `SIGKILL` recovery verified with agy-ghost v1.0.0 |
| **Zero-CDP MCP App Side Pane (`install-plugin`)** | Experimental (mock-host & unit tested) | Built on MCP Apps (`aux_pane`); `agy plugin validate --strict` passes with 0 warnings, but live Antigravity Desktop plugin loading is not yet field-tested |
| **Linux (`start --cdp` / MCP Side Pane)** | Experimental (CI unit-tested) | Uses `~/.config/Antigravity/DevToolsActivePort`; launch Antigravity manually with `--remote-debugging-port=0` |
| **Windows** | Unsupported in `v1.1.0` | POSIX process checks and file-mode hardening (`0600`/`0700`) are macOS/Linux only |

---

## Architecture

By default, each prediction engine has **six worker slots**. One slot can hold a standby worker. Workers rotate after eight turns and receive the full instructions on their first turn. If the UI dismisses a pending agy prediction, the worker can finish and cache the result in the background.

When both the macOS LaunchAgent CDP daemon and the plugin sidecar share a state directory, the headless sidecar defers cleanly instead of terminating the active CDP daemon, and `Stop` hooks skip duplicate inference when CDP is off.

```mermaid
flowchart LR
  subgraph Host["Google Antigravity Desktop"]
    Hook["PreInvocation / Stop Hooks\n(Desktop antigravity/ only)"]
    McpPane["MCP App Side Pane\n(Experimental, Zero-CDP aux_pane)"]
    Composer["Lexical Composer\n(Opt-In Isolated-World CDP)"]
  end

  subgraph Runtime["agy-ghost (Zero Runtime Deps)"]
    Core["packages/core (<400 LOC)\nTailV3 Prose Projection +\nDual Safety Profile"]
    Daemon["Loopback Daemon (127.0.0.1)\n0600 X-Agy-Ghost-Token +\nRedacted Logs"]
    McpSrv["MCP App Server (stdio)\nPer-View Binding +\n1 In-Flight Tool Cap"]
    Pool["packages/engine\nIsolated agy stream-json Pool\n(6 slots incl. 0-turn standby)"]
  end

  Helium["Google Gemini Helium\n(gemini-helium-low via agy CLI\nexisting subscription)"]

  Hook -- "best-effort 12ms POST" --> Daemon
  Composer <-->|"Single binding: __agyGhostRequest"| Daemon
  McpPane -- "JSON-RPC postMessage -> stdio" --> McpSrv
  Daemon --> Pool
  McpSrv --> Pool
  Pool --> Core
  Pool -- "stdin NDJSON + deny-all --settings" --> Helium
```

---

## Quickstart (macOS Inline Ghost Mode)

### Prerequisites
- **Node.js `>= 22.13`** (zero `npm install` needed; zero runtime dependencies)
- **Google Antigravity Desktop** (verified on `v2.43.1`)
- **Google Antigravity CLI (`agy`)** installed and signed in (`agy login --status`; shares sign-in via macOS Keychain). Alternatively, pass `--provider gemini-api` with `GEMINI_API_KEY` set for direct BYOK Gemini API inference (`gemini-helium`).

### 1. Clone and Install (Keep This Checkout in Place)

> The macOS `LaunchAgent` runs `bin/agy-ghost.mjs` directly from your cloned folder, so clone into a permanent location (do not delete or move the folder after installing).

```bash
git clone https://github.com/arthurbkeller/agy-ghost.git
cd agy-ghost

# Optional: expose `agy-ghost` globally on your PATH
# npm link

# Verify Node, agy CLI sign-in, state dir permissions, and Antigravity Desktop path
node bin/agy-ghost.mjs doctor
```

### 2. Enable Silent Background Daemon + Dock Launcher (Recommended on macOS)

1. Quit stock Antigravity Desktop if it is currently running (`Cmd+Q`).
2. Install the silent `LaunchAgent` and native `~/Applications/Antigravity Ghost.app` Dock launcher (uses ephemeral loopback `--remote-debugging-port=0` only, never passes `--remote-allow-origins=*`, and never modifies `/Applications/Antigravity.app`):
   ```bash
   node bin/agy-ghost.mjs install-mac
   # Optional flags: --effort medium | --safety strict-catalog | --no-dock | --antigravity-app <path>
   ```
3. Open **Antigravity Ghost** from your Dock or Spotlight.
4. Confirm live attachment (`Opt-in CDP target: ready` and `LaunchAgent: running`):
   ```bash
   node bin/agy-ghost.mjs doctor
   ```

**Clean uninstall anytime:**
```bash
node bin/agy-ghost.mjs uninstall-mac          # removes LaunchAgent, Dock app & icon; keeps voice.txt
node bin/agy-ghost.mjs uninstall-mac --purge  # also removes ~/.gemini/antigravity/agy-ghost
```

<details>
<summary>Manual Terminal mode (macOS / Linux), optional live smoke test, and private voice profile</summary>

```bash
# Manual run without LaunchAgent (macOS; on Linux launch Antigravity with --remote-debugging-port=0):
node bin/agy-ghost.mjs launch-desktop
node bin/agy-ghost.mjs start --cdp            # add --effort medium or --provider gemini-api if desired

# One-off macOS Terminal launcher (focuses existing Antigravity or opens with --remote-debugging-port=0):
./bin/Launch-Antigravity-Ghost.command        # Ctrl+C detaches and removes injected UI

# Optional live Gemini Helium smoke test (uses your agy CLI subscription):
node bin/agy-ghost.mjs test-helium
```

Optional private voice profile: create `~/.gemini/antigravity/agy-ghost/voice.txt` (`chmod 0600`, `<=600` chars) to steer tone and priorities. It reloads live without restarting the daemon and stays outside Git.

</details>

### 3. Experimental Zero-CDP Mode (MCP App Side Pane)

Because this surface has been verified with mock-host and unit tests but not yet field-tested in live Antigravity Desktop, install it locally for evaluation:

```bash
node bin/agy-ghost.mjs install-plugin
# Remove cleanly:
node bin/agy-ghost.mjs uninstall
```

Then open **Ghost Predictions** from Antigravity's Side Pane (`+`) menu. Pick a prediction source conversation, click **Predict Next**, review or edit in the Quick Composer, and click **Send to Owning Chat** or **Attach Context**.

---

## Dual Safety Profile (Trust-Boundary Laundering Defense)

Prompts default to English and match the conversation's language. Both profiles enforce prose-only `TailV3` projection (stripping tool stdout/stderr, thinking blocks, diffs, code fences, and hidden comments; exported as `projectTailV1` for backwards compatibility) and fail-closed validation:

| Profile | Flag | Behavior |
|---|---|---|
| **`constrained-open`** (Default) | `--safety constrained-open` | Up to 3 ranked follow-ups based on the latest reply (`<=24` words / 180 chars each, cycled with `↓` or `Option+←/→`) filtered by a fail-closed `NONE` validator rejecting shell metacharacters, URLs, script paths, destructive/financial/external-send/approval phrases, control/BiDi chars, and echoes of ordinary assistant prose. It suppresses closing confirmation turns to `NONE`. |
| **`strict-catalog`** (Opt-In) | `--safety strict-catalog` | Restricts output to a fixed 18-phrase developer follow-up allowlist (or `NONE`). Note: catalog entries such as `"Run the unit tests"` or `"Run the linter and typecheck"` still invoke project tooling if you choose to send them. |

Read [SECURITY.md](./SECURITY.md) for the full threat model and [rfc/com-google-antigravity-composer-ghost.md](./rfc/com-google-antigravity-composer-ghost.md) for the proposed native `com.google.antigravity/composer-ghost` v1 Host API.

---

## Observed Gemini Helium Benchmarks (Apple Silicon macOS)

Historical single-machine measurements on Apple Silicon macOS with `agy v1.6.4` (`darwin_arm64`), `--model gemini-helium-low --no-server --input-format stream-json --output-format stream-json --disable-slash-commands`, deny-all `--settings`, isolated empty `workdir/`, **0 tools executed**, and **0 leftover CLI sessions**:

| Scenario | Turn 1 Latency | Turn 2 Warm Latency | Turn 3 Warm Latency | Prompt-Cache Hit Rate |
|---|---:|---:|---:|---:|
| **Pre-booted 0-turn standby** (`--no-server` standby adopted on Turn 1; benchmark script) | **`1,905 ms`** (`init` pre-warmed) | **`2,292 ms`** (`2,678` uncached / `20,149` cached) | - | **88.3%** |
| **Pre-spawned worker** (2s boot head start; benchmark script) | `3,353 ms` (`22,488` uncached) | **`2,292 ms`** (`2,678` uncached / `20,149` cached) | - | **88.3%** |
| **Cold spawn** (from idle; `test-helium` / benchmark script) | `5,286 - 6,325 ms` (`t_init 1.7-2.0s`) | `2,934 ms` (`2,679` / `20,143`) | **`2,293 ms`** (`2,219` / `20,773`) | **88.3% - 90.3%** |

> *Run `node bin/agy-ghost.mjs test-helium` to exercise cold Turn 1, warm Turn 2 prompt-cache reuse, prompt-injection `NONE` suppression, and ownership-journal cleanup on your own machine.*

---

## Development & Tests

```bash
npm run check   # Zero-dep check + packages/core <400 LOC gate + syntax check across all JS/MJS files
npm test        # Full node:test suite (core, engine, adapters, mock-host Side Pane, macOS service, lifecycle, evals)
npm run eval    # Deterministic adversarial prompt-injection & quality eval runner (84 fixtures)
agy plugin validate --strict .   # Optional: validate plugin.json, hooks.json, mcp_config.json, and sidecar manifests
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for invariants and PR guidelines.

## License

Licensed under the [Apache License, Version 2.0](./LICENSE).
