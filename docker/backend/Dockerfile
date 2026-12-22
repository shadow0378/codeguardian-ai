# D3D.1 toolchain only. Supply this recipe separately from the three-blob context.
# No default: the host must authenticate the linux/amd64 platform manifest first.
ARG BASE_DIGEST
FROM node:24.18.0-bookworm@${BASE_DIGEST} AS base
RUN --network=none --mount=type=tmpfs,target=/tmp <<'CHECK'
set -eu
test "$(/usr/local/bin/node -p 'process.platform + "/" + process.arch + "/" + process.version')" = linux/x64/v24.18.0
test "$(npm --version)" = 12.2.3
test "$(realpath /usr/bin/git)" = /usr/bin/git
test -f /usr/bin/git
for path in / /usr /usr/bin /usr/bin/git; do
    test "$(stat -c %u "$path")" = 0
    test "$((0$(stat -c %a "$path") & 022))" -eq 0
done
for format in sha1 sha256; do
    /usr/bin/git init -q --bare --object-format="$format" "/tmp/$format"
    test "$(/usr/bin/git -C "/tmp/$format" rev-parse --show-object-format)" = "$format"
done
CHECK

FROM base AS dependencies
WORKDIR /build
COPY --chmod=0444 package-lock.json package.json tsconfig.json ./
# Match backendImageDefinition.context before allowing npm to see any input.
RUN --network=none <<'CHECK'
set -eu
sha256sum --strict --check - <<'PINS'
edc8dafe3951ff95832bf7e62b7740a968a0521a172e7ae5851d76d8a6aabd87  package-lock.json
46f9a8e910700e6a7b30bcb0a3833648052ac28f4d28a9583967122b6c356620  package.json
8f290db82dd0ce01923f8e874d4679f97bb49f621d42755cafa38d060ac6a762  tsconfig.json
PINS
CHECK
RUN npm ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund
RUN --network=none chmod -R a-w node_modules

# Keep npm's cache and the build workspace out of the final stage. The host must
# mount exactly one reviewed project below (not over) the image dependencies.
FROM base AS toolchain
WORKDIR /opt/codeguardian
COPY --from=dependencies --chown=0:0 /build/node_modules/ ./node_modules/
RUN --network=none mkdir project && chmod 0555 . project
WORKDIR /opt/codeguardian/project
USER 10001:10001
RUN --network=none <<'CHECK'
set -eu
test -x /usr/bin/false
test ! -w ..
test ! -w ../node_modules
test "$(/usr/local/bin/node ../node_modules/typescript/bin/tsc --version)" = 'Version 5.9.3'
test "$(../node_modules/@esbuild/linux-x64/bin/esbuild --version)" = 0.28.2
/usr/local/bin/node --import tsx --input-type=commonjs <<'JS'
const assert = require('node:assert/strict');
for (const [name, version] of Object.entries({
  typescript: '5.9.3', tsx: '4.23.16', '@types/node': '22.20.8',
  esbuild: '0.28.2', '@esbuild/linux-x64': '0.28.2'
})) {
  assert.equal(require(`../node_modules/${name}/package.json`).version, version);
}
assert.equal(typeof require('node:test').run, 'function');
assert.ok(require('esbuild').transformSync('const n: number = 1', { loader: 'ts' }).code);
JS
CHECK
HEALTHCHECK NONE
# No genuine verifier entrypoint exists. Never fall back to a shell or staged code.
ENTRYPOINT ["/usr/bin/false"]
