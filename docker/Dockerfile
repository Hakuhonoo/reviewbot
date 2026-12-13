# ReviewBot image. Based on the Playwright image so browser tests run out of the box: the browsers
# match PLAYWRIGHT_VERSION; a client repository on another Playwright version installs its own
# browsers in a stage step (see README).
ARG PLAYWRIGHT_VERSION=1.61.1

FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble AS build
# zstd: the tests pack and unpack helper bundles with it, as the image does (src/helpers/bundle.ts).
RUN apt-get update && apt-get install -y --no-install-recommends zstd && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json vitest.config.ts ./
COPY src ./src
COPY tests ./tests
COPY examples ./examples
COPY public ./public
# The scripts are typechecked, and tests use some of them.
COPY scripts ./scripts
# The agent plugins and their marketplaces: tests check them (tests/plugins.test.ts).
COPY .claude-plugin ./.claude-plugin
COPY .agents ./.agents
COPY plugins ./plugins
# The Windows installer: tests check that it is the one the admin UI makes.
COPY deploy/install-reviewbot.ps1 ./deploy/
# What the AI provider folders need in the image (src/ai/providers/<kind>/install.sh), collected
# apart so the final stage reinstalls only when one of these scripts changes.
RUN mkdir /provider-install && for d in src/ai/providers/*/; do \
      if [ -f "$d/install.sh" ]; then cp "$d/install.sh" "/provider-install/$(basename "$d").sh"; fi; \
    done
# No CI runs anywhere else: the image only builds when typecheck and tests pass.
RUN npm run typecheck && npm test && npm run build && npm prune --omit=dev

FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble

RUN apt-get update \
  && apt-get install -y --no-install-recommends git curl ca-certificates gnupg postgresql-client tini zstd \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

# The gh-webhook extension (`gh webhook forward`, see docker/entrypoint.sh) for root, who runs the
# bot: in the image, pinned and checked, so a new container (every self-update) needs no download
# from GitHub before it starts, and no token. The entrypoint installs it only if this is missing.
ARG GH_WEBHOOK_VERSION=v0.2.0
RUN arch="$(dpkg --print-architecture)" \
  && case "$arch" in \
       amd64) sum=685b6ff3106c76619c0203a4de6e0a1dfc9b229179c1c69afc26ecf766782683 ;; \
       arm64) sum=2d213a3d6858ed7602b2564e9a407da80b011775913524d982f60e26b6720a47 ;; \
       *) echo "no pinned gh-webhook for $arch" >&2; exit 1 ;; \
     esac \
  && dir=/root/.local/share/gh/extensions/gh-webhook \
  && mkdir -p "$dir" \
  && curl -fsSL "https://github.com/cli/gh-webhook/releases/download/${GH_WEBHOOK_VERSION}/linux-${arch}" -o "$dir/gh-webhook" \
  && echo "$sum  $dir/gh-webhook" | sha256sum -c - \
  && chmod 755 "$dir/gh-webhook" \
  && printf 'owner: cli\nname: gh-webhook\nhost: github.com\ntag: %s\nispinned: true\npath: %s\n' "$GH_WEBHOOK_VERSION" "$dir/gh-webhook" > "$dir/manifest.yml"

COPY --from=build /provider-install /tmp/provider-install
RUN for f in /tmp/provider-install/*.sh; do \
      [ -e "$f" ] || continue; echo "AI provider $(basename "$f" .sh): install.sh"; sh "$f"; \
    done && rm -rf /tmp/provider-install

# Pull request code runs as `runner`, AI providers with their own tools (a CLI) as `reviewer`; the
# bot itself (root) holds the tokens. The runner's worktrees point into the bot's clone (root's), so
# git owned by another user must be fine for the runner, in its own config only: root keeps git's
# ownership check and never takes a repository from a tree the runner owns.
RUN useradd --create-home --uid 1500 --user-group runner \
  && useradd --create-home --uid 1501 --user-group reviewer \
  && git config --file /home/runner/.gitconfig --add safe.directory '*' \
  && chown runner:runner /home/runner/.gitconfig

WORKDIR /opt/reviewbot
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY --from=build /src/public ./public
COPY examples ./examples
COPY docker/entrypoint.sh /usr/local/bin/reviewbot-entrypoint
COPY docker/reviewbot /usr/local/bin/reviewbot
RUN chmod +x /usr/local/bin/reviewbot-entrypoint /usr/local/bin/reviewbot

ARG REVIEWBOT_VERSION=dev
ENV REVIEWBOT_VERSION=${REVIEWBOT_VERSION} \
    REVIEWBOT_DATA_DIR=/data \
    REVIEWBOT_WORK_DIR=/work \
    REVIEWBOT_PORT=8080 \
    NODE_ENV=production
LABEL org.opencontainers.image.source="https://github.com/Hakuhonoo/reviewbot" \
      org.opencontainers.image.title="ReviewBot" \
      org.opencontainers.image.version="${REVIEWBOT_VERSION}"

VOLUME ["/data", "/work"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD curl -fsS http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/reviewbot-entrypoint"]
CMD ["reviewbot", "serve"]
