import assert from "node:assert/strict";
import test from "node:test";
import { createSourceManifest, validateSourceManifest, type SourceFile } from "../manifest.js";
import { baselineDigest, candidateDigest, inventory, tree } from "./fixtures.js";

test("published UTF-8, CRLF, LF and no-final-newline vectors match exact bytes", () => {
  const baseline = createSourceManifest(inventory, tree());
  assert.deepEqual(baseline, {
    kind: "source-manifest/v1", inventoryDigest: "f47528007887f11b9643ece1b6b54b1bf78529fe2303477b39007cb4888ec7ad",
    files: [
      { path: "README.md", size: 7, digest: "78a89bda2f30b29028215c6f53e17e1900f6a30abf3bf09f7519749ee914df00" },
      { path: "src/a.ts", size: 20, digest: "b40dedde60828bf61d1fadbfc3bb7ea2e0421e9511d22f1b5fb44ae5ba07dbb3" },
      { path: "src/z.txt", size: 3, digest: "361e48d0308f20e32dba5fb56328baf18d72ef0ccb43b84f5c262d2a6a1fc6c8" }
    ], digest: baselineDigest
  });
  const candidate = createSourceManifest(inventory, tree(2));
  assert.equal(candidate.digest, candidateDigest);
  assert.notEqual(candidate.digest, baseline.digest);
  assert.equal(candidate.inventoryDigest, baseline.inventoryDigest);
  assert.equal(candidate.files[1].digest, "75758b734961c0d811915ed18890376202faf7249003733ce3af41a66ecc42d1");
  assert.ok([baseline, baseline.files, ...baseline.files].every(Object.isFrozen));
});

test("independent readers and input order yield identical manifests without sorting inputs in place", () => {
  const sources = Object.freeze(tree().reverse().map(({ path, bytes }) => ({ path, bytes: new Uint8Array(bytes) })));
  const paths = Object.freeze([inventory[1], inventory[2], inventory[0]]);
  const expected = createSourceManifest(inventory, tree());
  const actual = createSourceManifest(paths, sources);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
  const restored = JSON.parse(JSON.stringify(actual));
  const measured = validateSourceManifest(paths, sources, restored);
  assert.deepEqual(measured, expected);
  assert.notEqual(measured, restored);
});

test("case-sensitive code-unit order and renamed paths affect both inventory and tree", () => {
  const paths = ["a.ts", "Z.ts", "0.ts"];
  const baseline = createSourceManifest(paths, paths.map(path => ({ path, bytes: Buffer.alloc(0) })));
  assert.deepEqual(baseline.files.map(file => file.path), ["0.ts", "Z.ts", "a.ts"]);
  const renamed = ["a.ts", "z.ts", "0.ts"];
  const next = createSourceManifest(renamed, renamed.map(path => ({ path, bytes: Buffer.alloc(0) })));
  assert.notEqual(next.inventoryDigest, baseline.inventoryDigest);
  assert.notEqual(next.digest, baseline.digest);
});

test("no BOM, Unicode, line ending, final newline or subarray normalization", () => {
  const digest = (bytes: Uint8Array) => createSourceManifest(["a.txt"], [{ path: "a.txt", bytes }]).digest;
  const texts = ["\u00e9", "e\u0301", "\ufeff\u00e9", "\u00e9\r\n", "\u00e9\n"];
  assert.equal(new Set(texts.map(text => digest(Buffer.from(text)))).size, texts.length);
  assert.equal(digest(Buffer.from("--abc--").subarray(2, 5)), digest(Buffer.from("abc")));
});

test("validation remeasures source bytes and rejects stale or fabricated metadata", () => {
  const files = tree();
  const manifest = createSourceManifest(inventory, files);
  const [first, ...rest] = manifest.files;
  for (const change of [{ size: 5 }, { digest: candidateDigest }, { path: "other.md" }, { extra: true }]) {
    assert.throws(() => validateSourceManifest(inventory, files, { ...manifest, files: [{ ...first, ...change }, ...rest] }));
  }
  for (const claim of [null, {}, { ...manifest, kind: "source-manifest/v2" }, { ...manifest, digest: candidateDigest },
    { ...manifest, inventoryDigest: candidateDigest }, { ...manifest, files: [...manifest.files].reverse() },
    { ...manifest, verified: true }, createSourceManifest(inventory, tree(2))]) {
    assert.throws(() => validateSourceManifest(inventory, files, claim));
  }
  files[2].bytes[0] = 65;
  assert.equal(manifest.digest, baselineDigest);
  assert.throws(() => validateSourceManifest(inventory, files, manifest));
});

for (const paths of [["a.ts", "a.ts"], ["a.ts", "A.ts"], ["src/a.ts", "SRC/b.ts"], ["a.ts", "a.ts/b.ts"],
  ["a.ts/b.ts", "A.ts"], ["../a.ts"], ["/a.ts"], ["C:/a.ts"], ["src\\a.ts"], ["src//a.ts"], ["./a.ts"],
  ["src./a.ts"], ["NUL.ts"], [".git/a.ts"], ["src/auth.ts"], ["ci/test.ts"], ["node_modules/a.ts"],
  ["a.d.ts"], ["a.js"], ["package.json"], ["a/".repeat(16) + "a.ts"], ["a".repeat(238) + ".ts"]]) {
  test(`reject unsafe or ambiguous inventory: ${paths.join(", ")}`, () => {
    assert.throws(() => createSourceManifest(paths, paths.map(path => ({ path, bytes: Buffer.from("x") }))));
  });
}

test("inventory is independent: no omissions, extras, substitutions, duplicate sources or case aliases", () => {
  const files = tree();
  const extra = { path: "extra.ts", bytes: Buffer.from("extra") };
  for (const inputs of [files.slice(1), [...files, extra], [extra, ...files.slice(1)], [files[1], ...files.slice(1)],
    [{ ...files[0], path: "readme.md" }, ...files.slice(1)]]) assert.throws(() => createSourceManifest(inventory, inputs));
});

test("malformed, shared, binary, oversized and sensitive inputs fail closed", () => {
  const path = "a.ts";
  const bytes = Buffer.from("safe");
  for (const source of [null, {}, { path, digest: baselineDigest }, { path, bytes, size: 4 }, { path, bytes: "text" },
    { path, bytes: new Uint8Array(new SharedArrayBuffer(8)) }, { path, bytes: Buffer.from([255]) },
    { path, bytes: Buffer.from("token=fake-only") }, { path, bytes: Buffer.alloc(128 * 1024 + 1, 65) }]) {
    assert.throws(() => createSourceManifest([path], [source as SourceFile]));
  }
  assert.throws(() => createSourceManifest([], []));
  assert.throws(() => createSourceManifest([path], Array(1)));
  assert.throws(() => createSourceManifest(Array(4097), Array(4097)));
  const paths = Array.from({ length: 129 }, (_, i) => `${i}.ts`);
  const large = Buffer.alloc(128 * 1024, 65);
  assert.throws(() => createSourceManifest(paths, paths.map(name => ({ path: name, bytes: large }))));
});
