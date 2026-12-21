import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, realpathSync } from "node:fs";
import test from "node:test";
import { count } from "./number.js";

test("parses the reviewed decimal", () => {
  assert.equal(count, 42);
});

// Exercise the same absolute installation and native object formats required
// by the independent Phase 7C fixture. /tmp disappears with this container.
test("system Git plumbing", () => {
  const git = "/usr/bin/git";
  assert.equal(realpathSync(git), git);
  assert.ok(lstatSync(git).isFile());
  for (const path of [git, "/usr/bin", "/usr", "/"]) {
    const { uid, mode } = lstatSync(path);
    assert.ok(uid === 0 && (mode & 0o022) === 0);
  }
  for (const format of ["sha1", "sha256"]) {
    const cwd = mkdtempSync("/tmp/git-");
    const env = { PATH: "/usr/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" };
    const options = { cwd, env, timeout: 2000, maxBuffer: 4096 };
    execFileSync(git, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`], options);
    const id = execFileSync(git, ["--git-dir=.", "hash-object", "-w", "-t", "blob", "--no-filters", "--stdin"],
      { ...options, input: "fixture", encoding: "utf8" }).trim();
    assert.match(id, format === "sha1" ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/);
  }
});
