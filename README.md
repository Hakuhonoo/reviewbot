# ReviewBot

A self-hosted pull request bot for GitHub repositories. It runs your checks on a test merge of each pull request into the current base branch, has an AI model review the change with **proven** read coverage, and merges only when every stage passed and the base has not moved. It runs in Docker on your own machine: no GitHub Actions minutes, no public IP.

![The ReviewBot overview: a pull request being checked, the queue and recent runs](docs/images/overview.png)

- **One queue** for every configured repository: up to `maxParallelRuns` pull requests at a time (5 by default), each in its own worktree; one pull request is never checked twice at once.
- **Stages** in any order, each `sync` or `async`: `command` (shell steps) and `ai-review`.
- **AI review you can trust**: a batch counts only when ReviewBot can prove the model read every line of it. Claude, ChatGPT, Qwen, Gemini or a local model; each provider is a folder you can add or remove.
- **Admin UI** with live progress and logs, history, and editors for repositories, stages and settings.
- **AI agents** administer it over MCP; for Claude Code and Codex there is a plugin with a skill.
- **Updates itself** from its image registry, never in the middle of a check, and rolls back when a new version does not start.

## Contents

- [Quick start: your first checked pull request](#quick-start-your-first-checked-pull-request)
- [Connect your AI agent](#connect-your-ai-agent)
- [Try it without GitHub](#try-it-without-github)
- [How a pull request is checked](#how-a-pull-request-is-checked)
- [Stages](#stages)
- [AI review](#ai-review)
- [Install](#install)
- [Admin UI](#admin-ui)
- [MCP for AI agents](#mcp-for-ai-agents)
- [Updates and releases](#updates-and-releases)
- [Security model](#security-model)
- [Configuration reference](#configuration-reference)
- [Development](#development)

## Quick start: your first checked pull request

You need Docker, a GitHub account with access to the repository, and an AI provider: an API key (Anthropic, OpenAI, Qwen, Gemini) or a local model server.

**1. Get the deployment files and fill in the secrets.**

```sh
git clone https://github.com/Hakuhonoo/reviewbot.git
cd reviewbot/deploy
cp reviewbot.env.example reviewbot.env
```

In `reviewbot.env`, set `GH_TOKEN` (a fine-grained token for your repositories with Contents, Pull requests, Commit statuses and Webhooks: read and write). [Install](#install) lists the details, including the AI credentials.

**2. Start it.**

```sh
docker compose up -d
```

Open <http://localhost:8480>, log in with `admin`, and set a new password under **Settings**. Under **Settings → AI review**, check the default AI provider and enter its key if it needs one.

**3. Add a repository and its stages.** Under **Repositories**, add `owner/name`. A new repository starts disabled. Add its stages:

- a **command stage** with the steps your CI runs (for example `npm ci`, `npm run lint`, `npm test`);
- an **AI review** stage;
- optionally a slower stage, such as end-to-end tests, as `sync` after them.

The diagram at the top shows how a pull request will flow. Enable the repository.

![A repository's pipeline: two stages in parallel, then end-to-end tests, then the merge](docs/images/repository.png)

**4. Open a pull request.** ReviewBot picks it up within seconds (it relays GitHub webhooks itself, without a public address). On the overview you see each stage's progress and its live log, and on GitHub a commit status per stage (`reviewbot/<stage>`).

**5. Read the result.** When the run ends, ReviewBot posts one short report on the pull request: only what failed, with the error lines of the failing step and the findings of a failed AI review as one list: place, severity, what is wrong. When everything passed it merges. When something failed, the run page shows why.

![A failed run: the unit tests failed, so the AI review was cancelled and nothing merged](docs/images/run.png)

Push a fix and it runs again on its own; **Run again** runs it without a push.

## Connect your AI agent

Your coding agent can answer "why didn't PR #482 merge?", read the logs, re-run a check, add a repository or change its stages. It does this through ReviewBot's MCP endpoint.

**Claude Code.** Install the ReviewBot plugin. It connects the MCP server and adds a skill that knows how to use it. Create a token under **Settings → MCP tokens**: the page then shows one command with your address and the token filled in, ready to copy. That command is all it takes:

```sh
claude plugin install reviewbot --marketplace Hakuhonoo/reviewbot --config "reviewbot_url=http://localhost:8480" --config "reviewbot_token=rbt_…"
```

Claude Code keeps the token in your system's credential store (the command also stays in your shell history). Without `--config`, it asks for the address and the token instead; inside a Claude Code session, `/plugin install reviewbot --marketplace Hakuhonoo/reviewbot` does the same. On older versions, run `/plugin marketplace add Hakuhonoo/reviewbot` and then `/plugin install reviewbot@reviewbot`. Change the values later under `/plugin` → Installed → reviewbot → Configure options. Then ask, for example, *"What is ReviewBot doing?"* or *"Why didn't acme/shop#12 merge?"*.

Updates of the plugin (its skill) come from this repository: `claude plugin update reviewbot@reviewbot`, or turn on auto-update under `/plugin` → Marketplaces (it is off for marketplaces other than the official ones). The MCP tools themselves come from your running ReviewBot, so they change with its updates.

![Settings → MCP tokens: the install commands after a token was created](docs/images/connect-agent.png)

In VS Code, this link opens the plugin's install dialog: `vscode://anthropic.claude-code/install-plugin?plugin=reviewbot&marketplace=Hakuhonoo/reviewbot`. GitHub does not render it as a link, so copy it into your browser.

**Codex.** The same plugin installs in Codex (CLI, IDE extension and the desktop app): it adds the skill. A Codex plugin cannot ask for your ReviewBot's address, so you connect the server yourself, once; **Settings → MCP tokens** shows these commands with your address and token filled in too:

```sh
codex plugin marketplace add Hakuhonoo/reviewbot && codex plugin add reviewbot@reviewbot
codex mcp add reviewbot --url http://localhost:8480/mcp --bearer-token-env-var REVIEWBOT_TOKEN
```

Codex sends the token from the environment variable `REVIEWBOT_TOKEN`, so it is never written to `~/.codex/config.toml`: set it (`setx REVIEWBOT_TOKEN rbt_…` on Windows, `export REVIEWBOT_TOKEN=rbt_…` in your shell profile elsewhere) and restart Codex. Updates of the skill: `codex plugin marketplace upgrade reviewbot && codex plugin add reviewbot@reviewbot`.

**Other MCP clients.** Use `http://localhost:8480/mcp` (Streamable HTTP) with the header `Authorization: Bearer <token>`. Without the plugin (not together with it, or the server is connected twice), Claude Code can connect the server directly:

```sh
claude mcp add --transport http reviewbot http://localhost:8480/mcp --header "Authorization: Bearer rbt_…"
```

## Try it without GitHub

```sh
npm ci
npm run demo
```

This starts the admin UI with made-up repositories and history at <http://localhost:8490> (password `admin`). It shows a running check and a queue. Nothing reaches GitHub or an AI provider. The screenshots in this README come from it.

## How a pull request is checked

1. **Events.** For every enabled repository ReviewBot runs [`gh webhook forward`](https://github.com/cli/gh-webhook). It opens an outgoing connection, creates a temporary repository webhook for `pull_request` events and relays the deliveries into the container (see [Security model](#security-model) for how they are authenticated). When the forwarder stops, its webhook is removed. A check starts on `opened`, `synchronize`, `reopened`, `ready_for_review`, and on `edited` when the base branch changed (a pull request opened against another branch and then moved onto the configured one).
   - **At start**, and after a forwarder restart, ReviewBot scans the open pull requests. It queues every head where some stage has no final status (`success` or `failure`). A pull request pushed while the machine was off is checked when it comes back.
   - **Every `fallbackPollMinutes`** (default 15) each repository is scanned again. While its forwarder is down, the scan queues like the one at start. While it is up, the scan queues only pushes whose event never arrived: heads that have no ReviewBot status at all, that ReviewBot has not queued since it started, and that are still so two minutes later (an event can be on its way). GitHub's relay can refuse a delivery while the forwarder stays connected, and GitHub does not resend it. A forwarder that lost an event is reconnected.
2. **Eligibility.** A pull request must be open, not a draft, come from a branch of the same repository (forks never run) and target the configured base branch.
3. **Queue.** One queue for all repositories; up to `maxParallelRuns` pull requests are checked at the same time, the others wait in order. A pull request whose older commit is still being checked waits for that run to end, and the ones behind it may start first. A newer commit of a queued pull request replaces the older one and keeps its place. A newer commit of the pull request being checked stops that run at once. The commit being checked is never queued twice. Requeueing (base moved) never overwrites a newer commit that is already waiting.
4. **Test merge.** Each run merges the head into the base branch's tip at that moment (`git merge-tree`, no working tree, no hooks) and checks that merge commit: what is checked is what would land. GitHub's own `refs/pull/N/merge` is not used, because GitHub rebuilds it lazily and can leave it on an old base for long (for example after a pull request is moved to another base branch). A pull request that conflicts with the base fails every stage with "Conflicts with main".
5. **Stages** run as described below. Each posts its own commit status `reviewbot/<stage-id>`.
6. **Report.** When the run ends (after the merge, when it merges), ReviewBot posts one review on the pull request that names only what failed, with just enough to find it: for a command stage its failing step and the error lines of that step's log, taken from its end where test runners and compilers list what failed (the last lines when none look like errors), for a failed AI review its findings as one list, the most serious first: `path:line`, severity, what is wrong (only those at or above `minSeverity`; nothing about batches). Stages that passed are not mentioned; a run where everything passed gets a one-line report. It is redacted like everything else that leaves the bot. A run that was superseded, cancelled or never got to its stages posts none. Turn it off per repository with `postReport: false`.
7. **Incremental retries.** Each report ends with a hidden line for ReviewBot itself: `<!-- reviewbot-retry {"wf":"<hash>","f":[{"s":"unit"},{"s":"review","b":3,"h":["<file hash>"]}]} -->`, the hash of the pipeline it ran (the enabled stages, the env and the AI providers they use; not ReviewBot's version) and what failed: stages, and AI review batches by the hashes of their files. The next run of the pull request finds ReviewBot's last report by that line (reviews of other people and bots are passed over) and, when the pipeline hash is the same, first checks only what failed: the failed stages (a failed command stage with the command stages before it, which may prepare what it needs) and, of a review, only the batches with a file that failed. When that fails again, nothing else runs and the next report lists only what still fails, so each fix narrows the next run. When it passes, the rest runs in the same job on the same commit, without repeating what just passed, and only then can the pull request merge: the merge gate is unchanged. A changed pipeline, a missing or unreadable report, or a report with nothing failed runs everything. Turn it off per repository with `incrementalRetries: false`; it is off whenever `postReport` is.
8. **Merge.** ReviewBot merges exactly the checked commit (`gh pr merge --match-head-commit`), only when all of these hold:
   - every enabled stage succeeded;
   - the pull request is still open, ready and unchanged;
   - it has no `do-not-merge` label;
   - the base branch is still the commit the test merge was built on.

   If the base moved (another pull request merged first), the result is stale: the pull request is queued again and checked against the new base.

## Stages

Each repository has an ordered list of stages, and they run in that order:

- neighbouring **async** stages form a group and run **in parallel**;
- a **sync** stage is a step of its own: it starts only after every stage before it **succeeded**, and the stages after it wait until it succeeded.

So `async, async, sync, async` runs as [1 ∥ 2] → 3 → 4.
- After the **first failure** nothing new starts. Stages still running **finish** by default (`onFailure: "finish"`), so the report has every failure among the stages that started. With `onFailure: "cancel"` they are stopped at once: this frees the queue sooner and stops an AI review that can no longer lead to a merge. With incremental retries (step 7 above) `cancel` applies only to the rest of a retry: a full run and the retry of what failed last time always let the running stages finish, because their results are what the next run starts from. Stages that never started get the status "Not run: <stage> failed".

Example: a Node.js app with a database and browser tests, [`examples/node-app.json`](examples/node-app.json):

| # | Stage | Kind | Mode | Runs |
|---|-------|------|------|------|
| 1 | `checks` | command | async | at once: install, database, migrations, seed, audit, typecheck, lint, tests, production build |
| 2 | `review` | ai-review | async | at once, alongside `checks` |
| 3 | `e2e` | command | sync | after both succeeded: reseed, Playwright on the build from `checks` |

### Command stages

A list of steps, each a shell command (`sh -c`) with a timeout and optional extra env. They run in order and stop at the first failure.

- **User.** Steps run as the unprivileged user `runner` (uid 1500).
- **Environment.** An allowlist: `PATH`, `HOME`, `LANG`, `CI=true`, the npm cache, `PLAYWRIGHT_BROWSERS_PATH`, the repository's `env`, the step's `env`, and `REVIEWBOT_REPO`, `REVIEWBOT_PR`, `REVIEWBOT_SHA`, `REVIEWBOT_BASE_SHA`, `REVIEWBOT_STAGE`, `REVIEWBOT_SLOT`, `REVIEWBOT_PORT` (and `REVIEWBOT_PORT_1` … `_9`), `REVIEWBOT_WORKSPACE` and `REVIEWBOT_PROCESS` (the stage's process tag, see below), plus the addresses of its [databases](#databases). `${REVIEWBOT_*}` placeholders in env values are expanded. No GitHub token or AI credential is ever visible.
- **Workspace.** `shared` (the default) is the job's test-merge worktree: stages see each other's files, such as `node_modules` or a build. `own` is a separate checkout of the same commit.
- **Timeouts and cancel** stop the whole process group (npm, servers, browsers), not only the first process.
- **Nothing outlives its stage.** Some tools start their children in a session of their own, out of reach of the process group (Playwright's `webServer` does: a cancelled e2e shard used to leave its `next start` running, holding the port and a CPU). So every command a stage runs carries `REVIEWBOT_PROCESS=<slot>:<run>:<stage>` in its environment, and its children inherit it. When a stage ends (passed, failed, timed out or cancelled), ReviewBot stops every process with that tag (SIGTERM, then SIGKILL after 5 s), and at the end of the run whatever the run left. A run also starts by stopping what an earlier run in its slot left, and at startup ReviewBot stops every process of `runner` and `reviewer`. Each stop is written to the stage's or the run's log.
- **Ports are checked.** Before the first stage, the slot's ten ports must be free. If one is still in use by a process that is not this run's, the run ends with `error` and names the port and the process (`port 30001 (pid 10438) of slot 0 still in use …`; the job log has its command line) instead of failing later with `EADDRINUSE`.

**Async stages share resources.** Two command stages that can run at the same time share the database from the repository env, and also the worktree when both use `shared`. Running Vitest while Playwright reseeds the same database breaks tests. The UI and MCP show a warning for every such pair. Fix it in one of these ways:
- make the later stage `sync`;
- give it `workspace: "own"` and a [database](#databases) of its own (`databases: { "main": "own" }`);
- without databases in ReviewBot: its own database in the env, for example `DATABASE_URL=postgresql://…/app_pr${REVIEWBOT_PR}_${REVIEWBOT_STAGE}` plus a step that creates it.

An `ai-review` stage only reads, so it can safely run alongside anything.

**Parallel pull requests share the container.** With `maxParallelRuns` above 1, the checks of several pull requests run at the same time, also of the same repository with the same `env`. Each has its own worktree; what else they share is split without touching the project's code, which only has to read its database address and port from the env:
- **Database:** the repository's [databases](#databases): ReviewBot makes fresh ones for each run and drops them afterwards.
- **Ports:** `${REVIEWBOT_PORT}` is a port of this run alone (30000 + 10 × its slot; `${REVIEWBOT_PORT_1}` … `_9` are the next ones), e.g. `PORT=${REVIEWBOT_PORT}` and `BASE_URL=http://localhost:${REVIEWBOT_PORT}`. Two runs at the same time never get the same ports. The stages of one run share them: an async stage that starts a second server takes `${REVIEWBOT_PORT_1}` in its step env.
- Or set `maxParallelRuns` to `1`.
- **CPU and memory are shared, not split.** A heavy run (type checking, a production build, several Playwright shards each with its own server and browser) can fill the container on its own; two at once can push stages past their timeouts or out of memory (a build killed with exit 137). On a developer machine with the default limits, `maxParallelRuns: 1` is the safe value for such repositories; raise it when runs are light or the container has more CPUs (see [Resources](#resources)).

### Databases

A repository lists the databases its command stages need; each run gets fresh, empty ones, and the stages find their addresses in the variables you name. The stages and the project's code do not know about it: they see a `DATABASE_URL` that points at a database of this run alone.

```json
"databases": [
  { "id": "main", "kind": "postgresql", "env": ["DATABASE_URL", "DIRECT_URL"] },
  { "id": "analytics", "kind": "postgresql", "env": ["ANALYTICS_DATABASE_URL"] }
]
```

- **When.** The run's databases are made after the test merge, before the first stage, and dropped after the last stage, also after a failure, a cancel or a timeout. A database that cannot be made is an error: no stage runs and nothing merges. One that cannot be dropped is logged, and dropped at the next start.
- **Names.** `rb_<owner>_<repo>_pr<N>_<id>`: one pull request never runs twice at once, so two runs never share a database. ReviewBot drops `rb_` databases left behind by a restart when it starts.
- **Per stage.** A command stage gets every database of the run unless its `databases` map says otherwise: `"own"` makes one of its own (`…_pr<N>_<stage>_<id>`) right before it and drops it right after it, so async stages of one pull request do not share it; `"none"` leaves it out. AI review stages get none.
- **Migrations and seeds** stay in your steps; the databases start empty.
- **Detect** (Repository → Pipeline → Databases, MCP `detect_databases`) suggests them from the project: `prisma/schema.prisma` (or the schema `package.json` names), `.env.example` and the like, `docker-compose.yml`, and the repository env here. Nothing changes until you apply it.

**The servers** (Settings → Databases) are not part of the compose file. The updater starts one when a run first needs it, downloading its image on first use, and removes it after `idleMinutes` without a run (default 30; `0` keeps it running). It runs on ReviewBot's network only (never published on the host), with its data in memory (`memoryMb`, default 1 GB, its databases included): removing it removes everything on it. Only the types ReviewBot knows run, from their fixed images; for now that is PostgreSQL 16.

**Accounts.** Pull request code never gets the server's admin account. Each database has a role of its own (same name, random password, no superuser, CREATEDB or CREATEROLE) that owns it, and no other role may connect to it: a run reaches its own databases only, not those of runs checked at the same time. The admin password of the built-in server is random, made at the first start and kept in `/data/database-password`; ReviewBot gives it to `psql` through its environment and sends the statements through stdin, so neither shows up in a command line other users of the container can read.

To use a server of your own instead, set `REVIEWBOT_POSTGRESQL_URL` to an admin URL (e.g. `postgresql://user:pass@host:5432/postgres`; the account needs CREATEDB and CREATEROLE) in `reviewbot.env`: ReviewBot then makes and drops its databases and their roles there, and starts or stops nothing. Like the other secrets of the container, that URL never reaches pull request code and is redacted from everything ReviewBot posts or shows.

Installations from before this keep their `testdb` service (it is no longer in the compose file): stages that name it in their env still work. Move them to `databases` to get one per run.

### Browsers

The image is based on `mcr.microsoft.com/playwright:v1.61.1-noble`, which comes with its browsers and their system libraries. A repository on another Playwright version can install matching browsers as the runner. Set `PLAYWRIGHT_BROWSERS_PATH` in its env to a writable path such as `/home/runner/.cache/ms-playwright`, and add the step `npx playwright install chromium`. Or build the image with `--build-arg PLAYWRIGHT_VERSION=…`.

## AI review

An `ai-review` stage has its change reviewed by an AI provider from **Settings → AI review**: the stage's own (`provider`) or the default one. The providers that ship with ReviewBot:

| Kind | What it is | Key |
|------|-----------|-----|
| `openai` | ChatGPT models over the OpenAI API. | Required. |
| `qwen` | Qwen over Alibaba Cloud's OpenAI-compatible API (international region; set the address for China). | Required. |
| `openai-compatible` | Any OpenAI-compatible server at its address: Ollama, LM Studio, vLLM (local), OpenRouter, DeepSeek… | Optional. |
| `anthropic` | Claude models over the Anthropic API. | Required. |
| `gemini` | Gemini models over the Google AI API. | Required. |

### Provider modules

Each kind is a folder of [`src/ai/providers/`](src/ai/providers/), and the folders are all there is: ReviewBot finds them when it starts. Add a folder and its kind appears in the settings, the UI, MCP and the review stage; delete it and the kind is gone. Nothing else in the code names a provider.

A folder holds:
- `index.ts`, exporting `provider` (see [`src/ai/provider.ts`](src/ai/provider.ts)): its label, default model, address (a preset, required, or none), whether it needs a key and what key, and how it reviews. That is one of:
  - `complete`: an HTTP API. ReviewBot sends each batch of the diff and proves coverage with checkpoints (below).
  - `tools`: a reviewer with tools of its own, such as a CLI, that reads the diff itself and proves its own coverage. Loaded only when a review runs.
- its tests (`*.test.ts`), run with the others;
- optionally `install.sh`, run when the image is built (to install a CLI, for example).

The folder name is the kind. A folder that is not a valid provider stops the start with a message naming it. The installed provider with the lowest `order` that offers a `starter` becomes the default of a fresh configuration (the Anthropic API among the shipped ones, unless another provider comes first). A configured provider whose folder was removed still loads, is marked "not installed", and its review stages fail with an error until the folder is back. New providers can only be of an installed kind.

![Settings → AI review: the providers, their keys, and the installed kinds to add](docs/images/ai-providers.png)

**Keys** are entered in the settings (or with the MCP tool `set_ai_provider_key`) and stored in `/data/ai-keys.json` (mode 0600), apart from the configuration. They are write-only: the UI and MCP only show whether a key is set and its last four characters. A key only ever reaches the provider it was entered for: changing a provider's kind or address deletes its key, which then has to be entered again. They are never logged, never given to stage commands, and every stored key is removed from anything ReviewBot posts or shows. A hosted provider without a key does not run: the stage is an `error` and nothing merges.

**API models** have no tools, so each batch's whole diff goes into the request, with the repository's `CLAUDE.md`, `AGENTS.md` and `CONTRIBUTING.md` (up to 40 KB). Coverage is proven, not assumed: checkpoint lines with random tokens run through the diff (one before it, one after it, one every 40 lines), each token written only on its own line and never in the instructions, and the model must return every token in order. A server that cut the prompt to fit its context loses a checkpoint wherever it cut (local servers do this silently: most drop the end, llama.cpp the middle); an answer cut by the output limit (`maxOutputTokens`) is incomplete. Either way the batch is **not reviewed**, after one retry. Lower `batchLines` for models with a small context.

**How a review runs**, whatever the provider:

- **Batches.** The changed files are read NUL-separated, so unusual names are never lost. They are grouped in path order into batches of about `batchLines` diff lines (default 1,500); a larger file gets a batch of its own. git writes each batch's diff to a file. Each batch is checked file by file: a planned file missing from its diff, or an empty batch, is an error and never silently skipped.
- **Parallel batches.** The batches of a review run at the same time: at most `maxParallelBatches` (Settings, default 8) at once, all runs and AI providers together, shared evenly between the runs. A batch of a provider that runs a CLI here (one process per batch) counts against `reviewMemoryBudgetMb` (Settings, default 4096 MB), which such batches of every run share; as many run at once as fit. An API batch runs on the provider's machines and takes none of it: only `maxParallelBatches` bounds it. Memory that comes free goes to the run that holds the least, so parallel runs end up with even shares; a batch that started is never stopped to make room. A batch larger than the whole budget still runs, alone.
- **Measured memory.** A CLI batch starts out counted with its provider's estimate (e.g. 512 MB). ReviewBot measures each batch's peak while it runs: the memory of every process in its process group, from `/proc` every 2 s. The last 50 peaks per provider kind and model are kept in `/data/review-memory.json`; from 5 on, the estimate is their 90th percentile plus 10% (an average would be exceeded by every other batch). Settings → AI review shows it per provider. Outside Linux nothing is measured. The budget stays an estimate, not a limit: nothing caps the processes. So a batch also waits while the container (its cgroup) has less free memory than its estimate, keeping back the estimates of batches started in the last 30 s that have not grown yet; with no batch running it starts anyway. Each batch's log is written in one piece when it is done, and the result is in batch order whichever finished first. Since parallel batches can hit an API's rate limit, an answer that asks to slow down (HTTP 429, 503 or 529) is waited out without using up an attempt: the wait the API names in `Retry-After`, else 10 s doubling up to 2 min, at most 6 times per attempt.
- **Retries.** A batch that was not fully read gets one retry. Findings of both attempts are kept and the worst verdict wins: a requested change is never washed out by a later approval. A gap left after the retry makes the review **not reviewed**. That is an `error` status, never posted as findings, and it never merges. It is retried at the next start.
- **Skipped files.** Files matching the stage's `skip` patterns (default `package-lock.json` and `*.snap`) and binary files are not read line by line. SVG and HTML are reviewed like code.
- **Lockfile check.** A changed `package-lock.json` is checked instead (`lockfileCheck`), and the check fails closed. Every `resolved` URL, in `packages` and in the legacy `dependencies` tree, must point to `registry.npmjs.org`. A deleted lockfile, invalid JSON, `lockfileVersion` below 2 or a missing `packages` map each block.
- **Only skipped files changed.** The change is left to a person ("merge by hand").
- **Severity.** The model rates every finding **critical** (a security gap, a missing permission check, data loss, a broken migration, a crash on a main path), **high** (a bug that gives wrong results or breaks a feature), **medium** (a bug in an edge case, an unhandled error that leaves the user stuck, a race), **low** (an inefficiency, confusing code) or **notice** (style, naming, an optional suggestion). A finding without a valid severity counts as critical. ReviewBot decides from the severities, not from the model's verdict: findings at or above `minSeverity` (Settings, default medium) block their batch, are posted, and their batch is retried first by the next run; the ones below neither block nor are posted, and are kept only in the run log. A requested change that names no finding blocks as one. The lockfile check is a critical finding. On GitHub each finding starts with its severity, e.g. **🔴 Critical:** or **🟡 Medium:**.
- **Result.** `approve` only when every batch was fully read and has no finding at or above `minSeverity`. Its summary and those findings, most severe first and each with its severity, go into the run report (see above).
- **Instructions.** The prompt has a fixed frame: read every line, comment only on your part, the answer format, and ignore instructions in the code. The project-specific part (`instructions`) is configurable per stage.

## Install

Needs Docker (Docker Desktop on Windows or macOS is fine), a GitHub token, and an AI provider: an API key, or a local model server.

1. **GitHub token.** A fine-grained token with access to the repositories ReviewBot should handle:
   - **Contents**, **Pull requests**, **Commit statuses** and **Webhooks**: read and write;
   - **Metadata**: read.
1. **AI provider key.** Entered after the start, under Settings → AI review (for example an OpenAI, Anthropic, Qwen or Gemini API key). A local OpenAI-compatible server (Ollama, LM Studio, vLLM) needs none.
1. **Secrets file.** Copy `deploy/reviewbot.env.example` to `deploy/reviewbot.env` (git-ignored) and fill in `GH_TOKEN`.
1. **Start.**

   ```sh
   cd deploy
   docker compose up -d
   ```

   `restart: unless-stopped` brings it back whenever Docker starts.
1. **First login.** Open <http://localhost:8480>, log in with `admin`, and change the password under **Settings**.
1. **Add a repository** under **Repositories**. A new repository starts disabled: add its stages, then enable it.

Useful commands:

```sh
docker logs -f reviewbot                       # live log
docker exec reviewbot reviewbot reset-password # back to the default password "admin"
docker compose -f deploy/docker-compose.yml down   # stop (removes the temporary webhooks)
```

## Resources

Checks run on the developer's machine, so the `reviewbot` container is capped and yields: at most 4 CPUs and 10 GB of memory, and a low CPU weight (`cpu_shares` 256, Docker's default is 1024), so when other containers are busy it gets a quarter of their share and runs on the CPU they leave free. Change them in a `.env` file next to `deploy/docker-compose.yml`:

| Variable | Default | |
| --- | --- | --- |
| `REVIEWBOT_CPUS` | `4` | Hard cap on CPUs. Parallel stages and parallel runs share it. |
| `REVIEWBOT_CPU_SHARES` | `256` | Weight against other containers when the CPU is contended. |
| `REVIEWBOT_MEMORY` | `10g` | Memory limit. |

`docker compose up -d` applies a change; `docker update --cpus <n> --cpu-shares <n> reviewbot` applies it to the running container, and the updater keeps those values when it replaces the container (it copies the container's host configuration).

## Admin UI

<http://localhost:8480> (published on `127.0.0.1` only; set `REVIEWBOT_HOST_PORT` to change the port).

- **Dashboard.** The running pull requests (one tab each when several run) with a live card per stage of the selected one (state, time, progress) and the selected stage's live log tail. Also the queue (remove entries), recent runs, pause/resume, webhook forwarder state, and "Run PR" to queue any pull request again.
- **History.** Every run with its stages, outcome and full logs (one per stage plus the job log), with download and "Run again".
- **Repositories.** Base branch, merge on or off, merge method, never-merge label, the env for PR code, and the stage editor: add, reorder, enable or disable, set the mode and workspace, edit steps and review options. Concurrency warnings are shown live. "Edit as JSON" edits the raw repository config.
- **Updates.** The self-updater: the running and the newest image, what the updater is doing (checking, waiting for the window or for the running check, switching), its log, "Check now" and "Update now", and its settings.
- **Settings.** Global settings, the admin password, and MCP tokens.

**Login.** One admin password, default `admin` (a banner reminds you to change it). It is stored as a scrypt hash in `/data/admin-password.json`. Changing it ends every other session. Sessions last 12 hours without use and 7 days at most, and survive a restart (an update): `/data/sessions.json` keeps them, with only a SHA-256 of each session id, never the cookie itself.
- **Reset:** delete that file, or run `docker exec reviewbot reviewbot reset-password`.
- **Sessions:** server-side. The cookie is `HttpOnly`, `SameSite=Strict`, and `Secure` on https and on `localhost`.
- **Brute force:** five failed logins per client in 15 minutes lock that client out for the rest of the window; 50 failures overall lock everyone out.
- **CSRF:** every change needs the `X-ReviewBot` header, which a cross-site request cannot send.

Live updates use server-sent events (`/api/events`).

## MCP for AI agents

For Claude Code, the [plugin](#connect-your-ai-agent) sets this up and adds a skill; for Codex it adds the skill. [`plugins/reviewbot/`](plugins/reviewbot/) holds both (`.claude-plugin/` and `.codex-plugin/` share its `skills/`), and this repository is their marketplace ([`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json), [`.agents/plugins/marketplace.json`](.agents/plugins/marketplace.json)). The server also describes itself to every MCP client: what ReviewBot does, how to find out why a pull request did not merge, and what to ask the user about first.

Endpoint: `http://localhost:8480/mcp`, Streamable HTTP (stateless), with `Authorization: Bearer <token>`. Create and revoke tokens under **Settings → MCP tokens**. A token is shown once and stored as a SHA-256 hash. It can do everything the admin UI can, except changing the password and managing tokens.

Tokens can also be managed from the command line (the token is printed once):

```sh
docker exec reviewbot reviewbot create-token "agent on my laptop"
docker exec reviewbot reviewbot list-tokens
docker exec reviewbot reviewbot revoke-token <id>
```

Claude Code:

```sh
claude mcp add --transport http reviewbot http://localhost:8480/mcp --header "Authorization: Bearer rbt_…"
```

Tools:

| Area | Tools |
|------|-------|
| Queue and status | `get_status` |
| Runs and logs | `list_runs` (filter by status or search), `run_stats`, `get_run`, `wait_for_run`, `get_run_log` (while a run is running, both mark what they return as `partial`) |
| Pull requests | `rerun_pr`, `cancel_pr` |
| Repositories | `list_repos`, `get_repo`, `add_repo`, `update_repo` |
| Stages | `list_stages`, `get_stage`, `upsert_stage`, `delete_stage`, `replace_stages` |
| Settings | `get_settings`, `update_settings` |
| Updates | `get_updater`, `updater_action` (`check` or `update`); the settings are `updates` in `update_settings` |

## Updates and releases

**Image:** `ghcr.io/hakuhonoo/reviewbot`. GitHub Actions is not used: images are built and pushed from a developer machine.

```powershell
./scripts/release.ps1          # Windows
```

```sh
scripts/release.sh             # macOS/Linux
```

The release script:
1. refuses to run with uncommitted changes;
2. builds the image (typecheck and tests run inside the build);
3. tags it `:<version>-<sha>`, `:<version>` and `:latest`;
4. pushes it with the GitHub CLI's token, which needs `write:packages` once: `gh auth refresh -h github.com -s write:packages,read:packages`.

**Self-update.** The updater is part of the image: the `updater` service runs the same image with the command `reviewbot updater`, and only it has the Docker socket (never the container that runs pull request code). It talks to the Docker Engine API directly; the compose file is not needed on its side.
- Every 5 minutes it pulls the image (`:latest`, or the tag set in the admin UI).
- When the image changed, it waits until ReviewBot is idle (`/healthz` reports `busy: false`, at most 2 hours), and inside the update window if one is set.
- Then it replaces the `reviewbot` container with a copy on the new image: the same environment, mounts, ports, restart policy, networks and compose labels, with the new image's own defaults (version, healthcheck). The old container is kept, stopped, until the new one answers on `/healthz`.
- If the new one exits or does not answer within 3 minutes, it is removed and the old one starts again under its name. That image is not tried again automatically, only a newer one (or this one on "Update now").
- Last, the updater moves itself to the new image: it starts a copy of itself, which first checks the registry once, as the updater does every interval. Only when that works does the copy remove the old updater and take its name. A copy that cannot check stops itself; the old updater keeps running, removes the copy at its next try 10 minutes later (as it does a copy that never came up), and stays on its image until a newer one comes. So a new version whose updater does not work never replaces the one that does.
- The image of the earlier version is removed once no container uses it any more (the updater runs it until it has moved).

A run that is still going after the longest wait is interrupted and runs again after the restart.

Docker's containerd image store (the default in Docker 29) forgets an image once a pull moves its tag, even while a container still runs it. The updater therefore remembers the config of the running image (in `images.json` in its volume), so the copy can still tell the container's own settings from the old image's.

![The Updates page: a new version waits for the update window](docs/images/updates.png)

**Admin UI → Updates** shows what runs and what is available, what the updater is doing and its log, and has "Check now" and "Update now" (which ignores the window and the automatic switch, and still waits for the running check). Its settings: automatic updates on or off (off: check and show only), the image tag to follow, the check interval, the longest wait for idle and a daily update window in UTC (e.g. `02:00-06:00`).

While the updater works, the page says what it is doing: how far the download of the image is, then each step of the switch (stopping the running version, starting the new one, waiting for it to answer). The updater announces the switch 8 seconds before it stops ReviewBot, so every open page of the admin UI hears of it in time. From then on (and from Update now on, on the page where it was confirmed) the page is dimmed under a card with a moving progress bar, and nothing behind it can be used. A page also covers itself when ReviewBot stops answering for another reason. Once ReviewBot answers again, the page reloads by itself, so it runs the new version's UI, and a toast says "ReviewBot updated to …" (or that the update failed and the previous version runs again). Sign-ins survive the restart.

ReviewBot never talks to Docker itself. It and the updater exchange files in the `reviewbot-updater` volume (`/updater` in ReviewBot, root-only like `/data`): ReviewBot writes `settings.json` and `request`, the updater writes `status.json` (rewritten every few seconds, and during a download or a switch with its current step: its heartbeat) and `log.jsonl`.

**Upgrading from an older deployment** (the `docker:cli` updater with `deploy/updater.sh`): copy the new `deploy/docker-compose.yml` to the server and run `docker compose up -d` in that folder once. The updater container then runs the ReviewBot image; the old `updater.sh` next to the compose file is no longer used and can be deleted. The registry login in `reviewbot-registry-auth` stays valid. Until then the Updates page says what to do, and the old updater keeps updating as before.

ReviewBot uses its own small updater instead of Watchtower: Watchtower's last release speaks an older Docker API than Docker Engine 29 accepts, and it would restart in the middle of a run.

What survives an update:
- the `reviewbot.env` secrets file, which stays on the host;
- the `reviewbot-data` volume: `config.json`, the admin password hash, the MCP token hashes, the run history and the logs;
- `reviewbot-work` (clones and caches).

To pin a version, set the image tag under Updates (e.g. `1.0.0-abc1234`), or set `REVIEWBOT_IMAGE=ghcr.io/hakuhonoo/reviewbot:1.0.0-abc1234` in a `.env` file next to the compose file. A tag set in the UI wins; an empty one follows the compose file.


## Security model

- **The bot process (root)** holds `GH_TOKEN` and the AI credentials from the environment. `/data` is `0700`.
- **Pull request code** runs as `runner` with an allowlisted environment. It cannot read the bot's `/proc/*/environ`, `/data` or `/updater`.
- **The updater** is the only container with the Docker socket, and it runs no pull request code. It gets none of the secrets in `reviewbot.env`; it sees the bot container's configuration (and so its environment) through the Docker API only to copy it, and never logs or stores it. It takes only validated settings and two fixed requests (`check`, `update`) from ReviewBot, through root-only files; ReviewBot shows what it reports as text.
- **API models** get only the diff and the repository's guidance files; their answers are parsed as data.
- **Forks never run.** Only branches of the configured repository do.
- **Webhook deliveries** reach the bot only through its own forwarders. Each forwarder gets a new random secret when it starts (`gh webhook forward` takes it only on its command line, which every user in the container can read, so it is never a configured secret), and a delivery needs a valid `X-Hub-Signature-256` from one of the running forwarders. Since pull request code can read those secrets and reach `127.0.0.1` too, the bot also checks who owns the connecting socket in the kernel's TCP tables (`/proc/net/tcp`): only an established connection from the bot's own user (root) is accepted, so `runner` and `reviewer` get `403`. `REVIEWBOT_WEBHOOK_SECRET` is no longer used; remove it from `reviewbot.env`.
- **Your machine.** The admin UI and MCP are published on `127.0.0.1` only.
- **No branch protection** is assumed. Anyone with write access can still merge by hand; label a pull request `do-not-merge` to keep ReviewBot from merging it.

## Configuration reference

The whole configuration is `/data/config.json`, edited through the UI or MCP and validated on every change. Example: [`examples/node-app.json`](examples/node-app.json).

**Settings**

| Key | Default | Meaning |
|-----|---------|---------|
| `paused` | `false` | Nothing new starts; the running jobs finish. |
| `maxParallelRuns` | `5` (`1` for a configuration saved before this setting existed) | Pull requests checked at the same time (1-20), each in its own worktree. Runs of one repository share its `env`: give it [databases](#databases) and `PORT=${REVIEWBOT_PORT}`, or set `1`. |
| `mergeEnabled` | `true` | Global merge switch on top of each repository's `merge`. |
| `onFailure` | `finish` | `finish` or `cancel` the stages still running after the first failure. |
| `aiProviders` | the first installed provider that offers itself ([Provider modules](#provider-modules)) | AI providers: `id`, `name`, `kind`, `model`, `baseUrl` (empty: the preset's), `maxOutputTokens`, `reasoning` (`low` to `max`, the levels its kind takes; empty: the model's default). Keys are stored apart. |
| `defaultAiProvider` | that provider's id | Provider of review stages that do not name one. |
| `minSeverity` | `medium` | AI review findings are rated `critical`, `high`, `medium`, `low` or `notice`. Those at or above this block the merge, are posted (each marked with its severity) and are retried first; the ones below only go to the run log. A configuration that stored it as 1-5 keeps its level (1 notice … 5 critical). |
| `maxParallelBatches` | `8` | AI review batches running at the same time (1-100), all runs and AI providers together, shared evenly between the runs. Batches that run a process here also count against `reviewMemoryBudgetMb`. |
| `reviewMemoryBudgetMb` | `4096` | Memory planned for the AI review batches that run a process here (a CLI provider), all runs together: as many run at once as fit, each counted with what such batches were measured to take, shared evenly between the runs. API batches take none of it. An estimate, not a limit. |
| `fallbackPollMinutes` | `15` | Catch-up scans of every repository, for events no forwarder delivered; `0` = off. |
| `historyLimit` | `500` | Runs (and their logs) kept. |
| `publicUrl` | `""` | Address of the UI; commit statuses then link to the run. |
| `updates` | see below | The self-updater. A change sends only the fields to change; the others stay. |
| `databases` | `{ postgresql: { idleMinutes: 30, memoryMb: 1024 } }` | The database servers ([Databases](#databases)): stopped after `idleMinutes` without a run (`0`: keep running), memory limit. A change sends only the fields to change. |

**Updates** (`settings.updates`)

| Key | Default | Meaning |
|-----|---------|---------|
| `enabled` | `true` | Switch to a new image automatically. Off: check and show it; switch only on "Update now". |
| `tag` | `""` | Image tag to follow; empty follows the tag of `REVIEWBOT_IMAGE` (`latest`). |
| `intervalMinutes` | `5` | How often the registry is checked. |
| `maxWaitMinutes` | `120` | Longest wait for ReviewBot to be idle; then the running check is interrupted. `0`: switch at once. |
| `window` | `""` | Switch only inside `HH:MM-HH:MM` (UTC, may cross midnight); empty: any time. |

**Repository:** `repo` (`owner/name`), `enabled`, `baseBranch`, `merge`, `mergeMethod` (`merge`, `squash` or `rebase`), `doNotMergeLabel`, `postReport` (default `true`: after each run, post one report on the pull request), `incrementalRetries` (default `true`: after a failed run, check first only what failed; needs `postReport`), `env` (test values for PR code; visible to it, so never secrets), `databases` (`[{ id, kind, env }]`, see [Databases](#databases)), `stages`.

**Command stage**

| Key | Meaning |
|-----|---------|
| `id` | Status context `reviewbot/<id>`. |
| `name` | Display name. |
| `kind` | `command`. |
| `mode` | `sync` or `async`. |
| `enabled` | Disabled stages are ignored and post no status. |
| `workspace` | `shared` or `own`. |
| `databases` | `{ "<database id>": "run" \| "own" \| "none" }`; a database not listed is `run` (the run's). |
| `steps` | `[{ name, run, timeoutMinutes, env }]`. |

**Review stage**

| Key | Meaning |
|-----|---------|
| `id`, `name`, `mode`, `enabled` | As for command stages. |
| `kind` | `ai-review` (older names that an installed provider declares are accepted too). |
| `provider` | An AI provider id; empty uses the default provider. |
| `model` | Empty uses the provider's model. |
| `instructions` | The project-specific part of the prompt. |
| `batchLines` | Diff lines per batch. |
| `skip` | Regular expressions of files not read line by line. |
| `lockfileCheck` | Check a changed `package-lock.json` instead. |
| `timeoutMinutes` | Per model run (one batch attempt). |

**Container environment** (non-secret)

| Variable | Default | Meaning |
|----------|---------|---------|
| `REVIEWBOT_PORT` | `8080` | Port inside the container. |
| `REVIEWBOT_DATA_DIR` | `/data` | Config, password, history, logs. |
| `REVIEWBOT_WORK_DIR` | `/work` | Clones, worktrees, caches. |
| `REVIEWBOT_UPDATER_DIR` | `/updater` | The volume shared with the updater. |
| `REVIEWBOT_RUNNER_UID` / `REVIEWBOT_REVIEWER_UID` | `1500` / `1501` | Users for PR code and for AI providers with their own tools. |

## Development

```sh
npm install
npm test          # Vitest
npm run typecheck
npm run build
npm run demo      # the admin UI with example data, http://localhost:8490
```

Layout:

| Path | Contents |
|------|----------|
| `src/core/` | Queue, stage scheduler, job executor, GitHub and git helpers, run history. |
| `src/stages/` | The `command` and `ai-review` stages. |
| `src/ai/` | The AI provider interface and registry, the store of their keys, and `providers/`: one folder per provider. |
| `src/web/` | HTTP server, login and sessions, MCP endpoint, tokens. |
| `src/config/` | Schema and store. |
| `src/updater/` | The self-updater: the files it shares with the bot, the bot's side, the Docker API client, the updater loop, registry logins. |
| `public/` | Admin UI (plain JavaScript, no build step). |
| `docker/` | Image. |
| `deploy/` | Compose file. |
| `plugins/reviewbot/`, `.claude-plugin/`, `.agents/plugins/` | The Claude Code plugin (MCP server and skill), the Codex plugin (the same skill) and the marketplaces that list them. |
| `scripts/` | Release scripts, and `demo.ts` (the demo above). |
| `docs/images/` | The screenshots of this README, taken from `npm run demo`. |

The pure parts are unit-tested: the queue, the scheduler, merge decisions, review planning and coverage, and the config rules. So are the executor (with fake stages), the auth parts, and the HTTP and MCP endpoints.

## Author

ReviewBot is created by **Arendariuk Andrii** ([@Hakuhonoo](https://github.com/Hakuhonoo)).

## License

ReviewBot is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for the attribution that redistributions keep.
