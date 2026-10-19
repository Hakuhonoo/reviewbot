# ReviewBot: notes for contributors and AI agents

ReviewBot reviews pull requests (including its own), so its rules are written down here.

## Rules

- **Never weaken the merge gate.** A pull request merges only when every enabled stage reports `success`, the head and the base are unchanged since the check, and there is no `do-not-merge` label. An AI review that did not read every line is `not_reviewed` and never merges: an API model proves coverage by returning every checkpoint token placed through the diff of its batch (the values appear only on their own lines, never in the instructions); a provider with its own tools proves it from its tool results. Any change to `src/core/decisions.ts`, `src/core/scheduler.ts`, `src/core/executor.ts`, `src/stages/review/` or `src/ai/` needs tests that pin the behavior.
- **Secrets stay in the bot process.** `GH_TOKEN`, the webhook secret, the AI credentials in the container's environment and the AI provider keys are never passed to stage commands, never logged, and are scrubbed from anything posted to GitHub or shown (`redactSecrets`, which includes the stored keys). The container's secrets are never written to `/data`. The one exception is the AI provider keys entered in the settings: they live only in `/data/ai-keys.json` (0600, never in `config.json`), are write-only (the API and MCP show only whether a key is set and its last four characters), and reach only their own provider (a tool provider's key goes to its own process only): changing a provider's kind or address deletes its stored key (`Admin.dropMovedKeys`).
- **AI providers are self-contained folders** of `src/ai/providers/` (`src/ai/provider.ts` describes one; `src/ai/registry.ts` finds them). Code outside a provider's folder never names a provider kind: it asks the registry. A provider's tests live in its folder, so removing the folder removes them, and the rest of the tests use the fake providers of `tests/setup.ts`. The project must typecheck and pass its tests with any provider folder removed.
- **Pull request code is untrusted.** It runs as `runner` with the allowlisted env from `commandEnv`; AI providers with their own tools run as `reviewer` with read-only tools; API models get only the diff and the repository's guidance files, and their answers are parsed as data. Forks never run.
- **The Docker socket stays in the updater container** (`reviewbot updater`, `src/updater/`), never in the container that runs pull request code. The bot reaches the updater only through the files in the shared volume (`src/updater/protocol.ts`), and each side parses what the other wrote as data. The updater reads the bot container's configuration (its secrets included) only to copy it, and never logs, posts or writes it. Its registry login stays in its own volume. Changes to `src/updater/` need tests that pin the behavior.
- **Config changes are validated as a whole** (`parseConfig`); partial updates keep the fields that were not sent.
- **The UI sets untrusted text** (PR titles, logs) with `textContent`, never as HTML.


## Workflow

```sh
npm ci
npm run typecheck
npm test
```

Releases are built locally (`scripts/release.ps1`); there is no CI. The image build runs the typecheck and the tests and fails when they fail.
