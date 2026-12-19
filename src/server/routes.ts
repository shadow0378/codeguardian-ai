import { validateAgainstSchema } from "@future-agi/omega-core";
import { isRunId } from "../workflow/store.js";
import type { PageRequest } from "./contracts.js";
import { ApiError } from "./errors.js";
import { uuid } from "./validation.js";

export type Route =
  | { name: "health" }
  | { name: "latest" }
  | { name: "runs"; query: PageRequest }
  | { name: "events"; id: string; query: PageRequest }
  | { name: "run" | "report" | "agents" | "tasks" | "recovery" | "email-status"; id: string };

function pagination(raw: string | undefined, events: boolean): PageRequest {
  const limit = events ? 50 : 20;
  if (raw === undefined) return { limit };
  const params = new URLSearchParams(raw);
  if (!raw || raw.split("&").some(part => !part) || [...params.keys()].some(key => key !== "limit" && key !== "cursor") ||
      params.getAll("limit").length > 1 || params.getAll("cursor").length > 1) throw new ApiError("INVALID_QUERY");
  const size = params.get("limit");
  const cursor = params.get("cursor");
  if (size !== null && !/^(?:[1-9]\d?|100)$/.test(size)) throw new ApiError("INVALID_QUERY");
  if (cursor !== null && !(events ? validateAgainstSchema(cursor, uuid).valid : isRunId(cursor))) {
    throw new ApiError("INVALID_QUERY");
  }
  return { limit: size === null ? limit : Number(size), cursor: cursor ?? undefined };
}

function runRoute(path: string, query: string | undefined): Route {
  const parts = path.split("/");
  const [, , , token, resource] = parts;
  const id = token === "~latest" ? "latest" : token;
  if (token === "latest" || !isRunId(id) || /[%\\]|\/\.{1,2}(?:\/|$)/.test(path)) {
    throw new ApiError("INVALID_RUN_ID");
  }
  if (parts.length > 5) throw new ApiError("ROUTE_NOT_FOUND");
  if (resource === "events") return { name: "events", id, query: pagination(query, true) };
  if (query !== undefined) throw new ApiError("INVALID_QUERY");
  if (resource === undefined) return { name: "run", id };
  if (resource === "report" || resource === "agents" || resource === "tasks" || resource === "recovery" || resource === "email-status") {
    return { name: resource, id };
  }
  throw new ApiError("ROUTE_NOT_FOUND");
}

/** Match the raw request target. A URL parser would silently normalize /../ and backslashes. */
export function route(target: string): Route {
  if (!target.startsWith("/") || target.startsWith("//") || target.includes("#") || target.length > 2048) {
    throw new ApiError("INVALID_REQUEST");
  }
  const at = target.indexOf("?");
  const path = at === -1 ? target : target.slice(0, at);
  const query = at === -1 ? undefined : target.slice(at + 1);
  if (path === "/api/runs") return { name: "runs", query: pagination(query, false) };
  if (path.startsWith("/api/runs/") && path !== "/api/runs/latest") return runRoute(path, query);
  if (/[%\\]|\/\.{1,2}(?:\/|$)/.test(path)) throw new ApiError("INVALID_REQUEST");
  if (query !== undefined) throw new ApiError("INVALID_QUERY");
  if (path === "/api/health") return { name: "health" };
  if (path === "/api/runs/latest") return { name: "latest" };
  throw new ApiError("ROUTE_NOT_FOUND");
}
