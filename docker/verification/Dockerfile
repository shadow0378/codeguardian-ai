# Use only the staged context from scripts/prepare-verification.ts. No default tag resolution.
ARG BASE_DIGEST
FROM node:24.18.0-bookworm@${BASE_DIGEST}
WORKDIR /project
COPY package.json package-lock.json ./
RUN test "$(node --version)" = v24.18.0 && /usr/bin/git --version && \
    npm ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund && \
    node node_modules/typescript/bin/tsc --version && node --import tsx --version
COPY tsconfig.json runner.mjs reporter.mjs ./
COPY number.test.ts ./src/number.test.ts
# The staged files are owner-private on the host; make only these reviewed
# inputs readable to the unprivileged image user, regardless of build host.
RUN chmod 0444 package.json package-lock.json tsconfig.json runner.mjs reporter.mjs src/number.test.ts && \
    mkdir input && ln -s ../input/number.ts src/number.ts
ARG DEPENDENCIES
ARG DEFINITIONS
LABEL codeguardian.profile="synthetic-number-v1" \
      codeguardian.dependencies="${DEPENDENCIES}" \
      codeguardian.definitions="${DEFINITIONS}"
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/node", "/project/runner.mjs"]
