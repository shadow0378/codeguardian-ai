import assert from "node:assert/strict";
import test from "node:test";
import { readConfig } from "../config.js";
import { smtpOptions } from "../transport.js";
import { environment } from "./fixtures.js";

test("require credentials, a DNS host, consistent TLS settings and a single sender", () => {
  for (const field of ["SMTP_USER", "SMTP_PASSWORD"]) {
    assert.equal(readConfig({ ...environment(), [field]: " " }), "MISSING_CREDENTIALS");
  }
  for (const override of [{ SMTP_HOST: "" }, { SMTP_HOST: "smtp://mail.invalid" }, { SMTP_HOST: "a\nb.example" },
    { SMTP_PORT: "465" }, { SMTP_PORT: "587x" }, { SMTP_PORT: "25" }, { SMTP_SECURE: "true" }, { SMTP_SECURE: "off" }]) {
    assert.equal(readConfig({ ...environment(), ...override }), "INVALID_SMTP");
  }
  assert.equal(readConfig({ ...environment(), EMAIL_FROM: "one@test.invalid,two@test.invalid" }), "INVALID_FROM");
});

test("reject malformed recipients, header injection and empty list entries", () => {
  for (const value of [undefined, "", "invalid", "bad@@test.invalid", "x..y@test.invalid", "x@bad_domain.invalid",
    "a@test.invalid,", "Name <a@test.invalid>", "a@test.invalid\r\nBcc:b@test.invalid", "a@test.invalid,\nb@test.invalid"]) {
    assert.equal(readConfig({ ...environment(), EMAIL_TO: value }), "INVALID_RECIPIENTS");
  }
});

test("normalize recipients, enforce TLS and timeouts, and disable SMTP debug and file access", () => {
  for (const secure of [true, false]) {
    const config = readConfig({ ...environment(), SMTP_PORT: secure ? "465" : "587", SMTP_SECURE: String(secure),
      EMAIL_TO: "one@test.invalid, two@test.invalid,one@test.invalid" });
    if (typeof config === "string") assert.fail(config);
    assert.deepEqual(config.recipients, ["one@test.invalid", "two@test.invalid"]);
    const options = smtpOptions(config);
    assert.equal(options.requireTLS, !secure);
    assert.equal(options.secure, secure);
    assert.equal(options.tls.rejectUnauthorized, true);
    assert.equal(options.tls.minVersion, "TLSv1.2");
    assert.ok(options.forceAuth && options.disableFileAccess && options.disableUrlAccess);
    assert.ok(!options.logger && !options.debug);
    assert.ok([options.connectionTimeout, options.greetingTimeout, options.socketTimeout, options.dnsTimeout].every(ms => ms > 0 && ms <= 30_000));
  }
});
