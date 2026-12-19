import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ReportingConfig } from "./config.js";
import { ApiError, errorResponse } from "./errors.js";
import { reporting } from "./handlers/reporting.js";
import { route } from "./routes.js";

const origin = "http://localhost:5173";

function checkAccess(req: IncomingMessage, res: ServerResponse, config: ReportingConfig) {
  const { host, origin: origins } = req.headersDistinct;
  const address = config.host === "::1" ? "[::1]" : "127.0.0.1";
  const port = req.socket.localPort;
  const allowed = [`localhost:${port}`, `${address}:${port}`];
  if (port === 80) allowed.push("localhost", address);
  if (!host || host.length !== 1 || !allowed.includes(host[0].toLowerCase()) ||
      (origins && (origins.length !== 1 || origins[0] !== origin))) throw new ApiError("FORBIDDEN");
  if (origins) res.setHeader("Access-Control-Allow-Origin", origin);
}

async function handle(req: IncomingMessage, res: ServerResponse, config: ReportingConfig) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  try {
    checkAccess(req, res, config);
    const target = route(req.url ?? "");
    if (req.method !== "GET" && req.method !== "OPTIONS") {
      res.setHeader("Allow", "GET, OPTIONS");
      throw new ApiError("METHOD_NOT_ALLOWED");
    }
    const headers = req.headers;
    if (headers["transfer-encoding"] !== undefined || Number(headers["content-length"] ?? 0) !== 0 || headers.expect) {
      throw new ApiError("INVALID_REQUEST");
    }
    if (req.method === "OPTIONS") {
      if (!headers.origin || headers["access-control-request-method"] !== "GET" || headers["access-control-request-headers"]) {
        throw new ApiError("INVALID_REQUEST");
      }
      res.setHeader("Access-Control-Allow-Methods", "GET");
      res.writeHead(204).end();
      return;
    }
    const body = await reporting(target, config);
    res.end(JSON.stringify(body));
  } catch (cause) {
    const { status, body } = errorResponse(cause);
    res.statusCode = status;
    res.end(JSON.stringify(body));
  }
}

/** Importing this module never binds a port, opens a writer, executes a workflow or loads mail configuration. */
export function createReportingServer(config: ReportingConfig) {
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5_000, requestTimeout: 10_000,
    keepAliveTimeout: 5_000, requireHostHeader: false }, (req, res) => handle(req, res, config));
  server.on("checkContinue", (req, res) => handle(req, res, config));
  server.on("checkExpectation", (req, res) => handle(req, res, config));
  server.on("clientError", (_error, socket) => {
    if (!socket.writable) return socket.destroy();
    const { body } = errorResponse(new ApiError("INVALID_REQUEST"));
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nCache-Control: no-store\r\n" +
      "Content-Type: application/json; charset=utf-8\r\n\r\n" + JSON.stringify(body));
  });
  return server;
}
