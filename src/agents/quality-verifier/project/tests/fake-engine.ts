import assert from "node:assert/strict";
import { sha256 } from "../../../code-repair/workspace.js";
import type { Engine } from "../docker-engine.js";
import { type confinement, dockerPolicy, imageLabels } from "../docker-profile.js";
import { mockImage } from "./docker-fixture.js";

type Config = ReturnType<typeof confinement> & { Image: string; Cmd: string[]; Labels: Record<string, string> };
type Results = { hash: string; compilation: { exitCode: number; diagnostics: string[] };
  regression: { exitCode: number; tests: { id: string; status: string }[] } };
interface Options {
  image?: "missing" | "wrong" | "labels" | "unavailable";
  unsafe?: (config: Config) => void;
  change?: (results: Results, candidate: boolean) => void;
  wait?: (signal: AbortSignal) => void;
  exit?: number;
  lostCreate?: boolean;
  cleanupFailure?: boolean;
  malformed?: boolean;
}

function response(status: number, value?: unknown) {
  return { status, bytes: Buffer.from(JSON.stringify(value) ?? "") };
}

// Model the lifecycle rather than supplying an ExecutionResult. The real
// comparison still has to observe daemon configuration, exit, logs and removal.
export function fakeEngine(options: Options = {}) {
  const created: Config[] = [];
  const removed: string[] = [];
  const started: string[] = [];
  let config: Config;
  let name: string;
  let id: string;
  let results: Results;
  let exitCode = 0;
  const engine: Engine = async (method, route, signal, body) => {
    signal.throwIfAborted();
    if (route === `/images/${mockImage.imageId}/json`) {
      if (options.image === "unavailable") throw new Error("private daemon error");
      if (options.image === "missing") return response(404);
      return response(200, { Id: options.image === "wrong" ? "substituted" : mockImage.imageId, Os: "linux",
        Architecture: "amd64", Config: { Labels: options.image === "labels" ? {} : imageLabels(mockImage),
          Env: ["NODE_VERSION=24.18.0"] } });
    }
    if (method === "POST" && route.startsWith("/containers/create?name=")) {
      assert.equal(created.length, removed.length);
      name = route.split("=")[1];
      id = sha256(name);
      config = structuredClone(body) as Config;
      options.unsafe?.(config);
      created.push(config);
      results = { hash: sha256(Buffer.from(config.Cmd[0], "base64")), compilation: { exitCode: 0, diagnostics: [] },
        regression: { exitCode: 0, tests: dockerPolicy(mockImage).testIds.map(id => ({ id, status: "passed" })) } };
      options.change?.(results, created.length === 2);
      exitCode = options.exit ?? (results.compilation.exitCode || results.regression.exitCode ? 1 : 0);
      if (options.lostCreate) throw new Error("disconnected after creation");
      return response(201, { Id: id, Warnings: [] });
    }
    const path = `/containers/${id}`;
    if (method === "GET" && (route === `${path}/json` || route === `/containers/${name}/json`)) {
      if (removed.includes(id)) return response(404);
      const { HostConfig, ...Config } = config;
      return response(200, { Id: id, Name: `/${name}`, Image: config.Image, Config, HostConfig, Mounts: [],
        State: { Status: started.includes(id) ? "exited" : "created", Running: false, OOMKilled: false, Error: "", ExitCode: exitCode } });
    }
    if (method === "POST" && route === `${path}/start`) {
      started.push(id);
      return response(204);
    }
    if (method === "POST" && route === `${path}/wait`) {
      options.wait?.(signal);
      signal.throwIfAborted();
      return response(200, { StatusCode: exitCode });
    }
    if (method === "GET" && route === `${path}/logs?stdout=1&stderr=1`) {
      const data = Buffer.from(JSON.stringify(results));
      const header = Buffer.alloc(8);
      header[0] = options.malformed ? 2 : 1;
      header.writeUInt32BE(data.length, 4);
      return { status: 200, bytes: Buffer.concat([header, data]) };
    }
    if (method === "DELETE" && route === `${path}?force=1&v=1`) {
      if (options.cleanupFailure) return response(500);
      removed.push(id);
      return response(204);
    }
    throw new Error("Unexpected Docker request");
  };
  return { engine, created, started, removed };
}
