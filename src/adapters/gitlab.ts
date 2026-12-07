import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

import {
  Envelope,
  EnvelopeError,
  isJsonObject,
  parseTimestamp,
  type Attachment,
  type JsonObject,
  type RepoFacts,
  type Revision,
} from "../envelope.js";

export const NAME = "gitlab";
export const SECRET_ENV = "FLUME_GITLAB_TOKEN";

const VERBS: Record<string, string> = {
  open: "opened",
  close: "closed",
  merge: "merged",
  reopen: "reopened",
  update: "updated",
  approve: "approved",
  unapprove: "unapproved",
};

export function verify(
  headers: IncomingHttpHeaders,
  _body: Buffer,
  secret: string | undefined,
): boolean {
  if (!secret) {
    return false;
  }
  const provided = header(headers, "x-gitlab-token") ?? "";
  const actual = Buffer.from(provided);
  const expected = Buffer.from(secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function normalize(
  headers: IncomingHttpHeaders,
  body: Buffer,
  document: JsonObject,
): Envelope {
  const kind = stringValue(document.object_kind) || slug(header(headers, "x-gitlab-event") ?? "");
  const attrs = isJsonObject(document.object_attributes)
    ? document.object_attributes
    : {};

  return new Envelope({
    native_id: nativeId(headers, body),
    event: eventName(kind, attrs),
    occurred_at: occurredAt(attrs),
    source: NAME,
    subject: subject(kind, document, attrs),
    payload: document,
    revision: revisionOf(kind, document, attrs),
    ...repoFacts(document, attrs),
  });
}

/** What GitLab knows: the repository, and the URLs of the object the event is about. */
function repoFacts(document: JsonObject, attrs: JsonObject): { repo?: RepoFacts; attachments?: Attachment[] } {
  const project = isJsonObject(document.project) ? document.project : {};
  const repo: RepoFacts = {};
  for (const [key, field] of [["path", "path_with_namespace"], ["url", "git_http_url"], ["name", "name"]] as const) {
    const value = stringValue(project[field]);
    if (value) repo[key] = value;
  }
  const attachments: Attachment[] = [];
  const objectUrl = stringValue(attrs.url);
  if (objectUrl) attachments.push({ kind: "object", url: objectUrl });
  const mergeRequest = isJsonObject(document.merge_request) ? document.merge_request : null;
  const mergeRequestUrl = mergeRequest ? stringValue(mergeRequest.web_url) : "";
  if (mergeRequestUrl && mergeRequestUrl !== objectUrl) attachments.push({ kind: "mr", url: mergeRequestUrl });
  const out: { repo?: RepoFacts; attachments?: Attachment[] } = {};
  if (Object.keys(repo).length) out.repo = repo;
  if (attachments.length) out.attachments = attachments;
  return out;
}

/** The head a merge request or push is at, when the payload says so. */
function revisionOf(kind: string, document: JsonObject, attrs: JsonObject): Revision | undefined {
  const mergeRequest = kind === "merge_request"
    ? attrs
    : isJsonObject(document.merge_request) ? document.merge_request : null;
  if (mergeRequest) {
    const lastCommit = isJsonObject(mergeRequest.last_commit) ? stringValue(mergeRequest.last_commit.id) : "";
    const diffRefs = isJsonObject(mergeRequest.diff_refs) ? stringValue(mergeRequest.diff_refs.head_sha) : "";
    return gitRevision(lastCommit || diffRefs, stringValue(mergeRequest.source_branch));
  }
  if (kind === "push") return gitRevision(stringValue(attrs.checkout_sha) || stringValue(attrs.after), stringValue(attrs.ref));
  return undefined;
}

function gitRevision(value: string, ref: string): Revision | undefined {
  if (!value) return undefined;
  return ref ? { kind: "git", value, ref } : { kind: "git", value };
}

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function nativeId(headers: IncomingHttpHeaders, body: Buffer): string {
  for (const name of ["x-gitlab-event-uuid", "x-gitlab-webhook-uuid"]) {
    const value = header(headers, name)?.trim();
    if (value) {
      return value;
    }
  }
  return body.length === 0 ? "" : createHash("sha256").update(body).digest("hex");
}

function eventName(kind: string, attrs: JsonObject): string {
  const action = stringValue(attrs.action) || stringValue(attrs.state);
  if (kind === "merge_request") {
    return action
      ? `merge_request.${VERBS[action] ?? action}`
      : "merge_request.updated";
  }
  if (kind === "pipeline") {
    return `pipeline.${stringValue(attrs.status) || "updated"}`;
  }
  if (kind === "note") {
    return "note.created";
  }
  if (kind === "push") {
    return "push.received";
  }
  return `${kind}.received`;
}

function subject(kind: string, document: JsonObject, attrs: JsonObject): string {
  const projectPath = project(document);
  if (kind === "merge_request" && projectPath) {
    const iid = attrs.iid;
    if (iid !== undefined && iid !== null) {
      return `${projectPath}!${String(iid)}`;
    }
  } else if (kind === "pipeline" && projectPath) {
    const id = attrs.id;
    if (id !== undefined && id !== null) {
      return `${projectPath}#${String(id)}`;
    }
  } else if (kind === "note" && projectPath) {
    const noteable = stringValue(attrs.noteable_type);
    const target = noteable === "MergeRequest" ? document.merge_request : document.issue;
    const iid = isJsonObject(target) ? target.iid : undefined;
    if (iid !== undefined && iid !== null) {
      const separator = noteable === "MergeRequest" ? "!" : "#";
      return `${projectPath}${separator}${String(iid)}`;
    }
  }
  return projectPath || kind;
}

function project(document: JsonObject): string {
  const value = document.project;
  if (isJsonObject(value) && typeof value.path_with_namespace === "string") {
    return value.path_with_namespace;
  }
  return stringValue(document.path_with_namespace);
}

function occurredAt(attrs: JsonObject): string {
  for (const key of ["updated_at", "created_at", "finished_at", "timestamp"]) {
    const value = attrs[key];
    if (typeof value !== "string" || value.trim() === "") {
      continue;
    }
    try {
      return parseTimestamp(value);
    } catch (error) {
      if (!(error instanceof EnvelopeError)) {
        throw error;
      }
    }
  }
  return new Date()
    .toISOString()
    .replace(/\.\d{3}Z$/, "+00:00");
}

function slug(text: string): string {
  let value = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (value.endsWith("_hook")) {
    value = value.slice(0, -5);
  }
  return value || "unknown";
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
