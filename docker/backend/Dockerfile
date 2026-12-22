# D3D.2B candidate linux/amd64 platform manifest. No tag-only or argument fallback.
FROM docker.io/library/node:24.18.0-bookworm@sha256:4e9cb555d708e0829c9d93e5eeae9dfab0617b832ca436a690680e0fca735ef5 AS base
RUN --network=none --mount=type=tmpfs,target=/tmp <<'CHECK'
set -eu
test "$(/usr/local/bin/node -p 'process.platform + "/" + process.arch + "/" + process.version')" = linux/x64/v24.18.0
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

# Fetch only. The archive is never copied into an ancestor of the final image.
FROM base AS acquisition
RUN curl --disable --fail --silent --show-error --proto '=https' --output /npm.tgz https://registry.npmjs.org/npm/-/npm-12.2.3.tgz

FROM base AS bootstrap
RUN --network=none --mount=type=bind,from=acquisition,source=/npm.tgz,target=/tmp/npm.tgz,ro --mount=type=tmpfs,target=/root/.npm <<'CHECK'
set -eu
# Compare the complete canonical SRI string; never decode a permissive base64 input.
/usr/local/bin/node --input-type=commonjs <<'JS'
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const expected = 'sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==';
const actual = 'sha512-' + createHash('sha512').update(readFileSync('/tmp/npm.tgz')).digest('base64');
if (actual !== expected) throw new Error('Invalid npm distribution integrity');
JS
# Replace, never overlay, the bundled CLI. Do not invoke npm to install itself.
cli=/usr/local/lib/node_modules/npm
test "$(realpath "$cli")" = "$cli"
test "$(realpath /usr/local/bin/npm)" = "$cli/bin/npm-cli.js"
rm -rf -- "$cli"
mkdir "$cli"
tar --extract --gzip --file=/tmp/npm.tgz --strip-components=1 --no-same-owner --directory="$cli"
chown -R 0:0 "$cli"
chmod 0555 "$cli/bin/npm-cli.js" "$cli/bin/npx-cli.js"
chmod -R a-w "$cli"
test "$(/usr/local/bin/node -p 'const pkg = require("/usr/local/lib/node_modules/npm/package.json"); pkg.name + "@" + pkg.version')" = npm@12.2.3
test "$(command -v node)" = /usr/local/bin/node
test "$(command -v npm)" = /usr/local/bin/npm
test "$(realpath /usr/local/bin/npm)" = "$cli/bin/npm-cli.js"
test "$(node --version)" = v24.18.0
test "$(npm --version)" = 12.2.3
CHECK

FROM bootstrap AS dependencies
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
FROM bootstrap AS toolchain
WORKDIR /opt/codeguardian
COPY --from=dependencies --chown=0:0 /build/node_modules/ ./node_modules/
RUN --network=none mkdir project && chmod 0555 . project
WORKDIR /opt/codeguardian/project
USER 10001:10001
RUN --network=none --mount=type=tmpfs,target=/tmp <<'CHECK'
set -eu
export HOME=/tmp
test "$(node --version)" = v24.18.0
test "$(realpath "$(command -v npm)")" = /usr/local/lib/node_modules/npm/bin/npm-cli.js
test "$(npm --version)" = 12.2.3
test ! -w /usr/local/lib/node_modules/npm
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
