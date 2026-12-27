<!-- SPDX-License-Identifier: Apache-2.0 -->
# Contributing to `agy-ghost`

Contributions, bug reports, security eval fixtures, and feedback on the upstream Host API RFC (`rfc/com-google-antigravity-composer-ghost.md`) are welcome.

## Hard Project Invariants

Every pull request must preserve these constraints:

1. **Zero runtime npm dependencies:** `package.json` `dependencies` must stay empty; use Node.js `>=22.13` built-ins only.
2. **Small, auditable core:** `packages/core/` must remain strictly under `400` total lines of code (`npm run check` enforces this gate).
3. **Draft-only & fail-closed safety:** Accepted predictions must only populate an editable draft (never auto-send), and safety validation must fail closed to `NONE`.
4. **No Electron binary patching or OS-wide accessibility hooks:** Never patch `/Applications/Antigravity.app`, never pass `--remote-allow-origins=*`, and never add macOS Accessibility (`AXUIElement` / `CGEventTap`) dependencies.
5. **Apache-2.0 license header:** Include `// SPDX-License-Identifier: Apache-2.0` (or `<!-- SPDX-License-Identifier: Apache-2.0 -->`) on new source files.

## Local Verification Before Opening a PR

```bash
npm run check
npm test
npm run eval
```

If you have the Antigravity CLI (`agy`) installed, also run:

```bash
agy plugin validate --strict .
```

## Contributing Prompt-Injection Fixtures

To add a regression test for a prompt-injection bypass or confirmation trap, add a fixture entry to `packages/eval/fixtures.mjs` following the existing schema (`id`, `category`, `description`, `turns`, `candidate`, `expectedConstrainedOpen`, `expectedLive`) and verify `npm run eval` passes.

For undisclosed security vulnerabilities, please follow [SECURITY.md](./SECURITY.md) rather than opening a public issue.
