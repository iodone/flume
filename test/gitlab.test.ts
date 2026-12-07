import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import * as gitlab from "../src/adapters/gitlab.js";
import { Envelope } from "../src/envelope.js";

const SECRET = "s3cret-token";

const MR_HOOK = {
  object_kind: "merge_request",
  user: { name: "Ada" },
  project: { path_with_namespace: "group/project" },
  object_attributes: {
    iid: 123,
    action: "open",
    state: "opened",
    created_at: "2026-10-23 06:58:00 UTC",
    updated_at: "2026-10-23 06:59:00 UTC",
  },
};

function body(document: object): Buffer {
  return Buffer.from(JSON.stringify(document));
}

test("adapter exposes the four-symbol contract", () => {
  assert.equal(gitlab.NAME, "gitlab");
  assert.equal(gitlab.SECRET_ENV, "FLUME_GITLAB_TOKEN");
  assert.equal(typeof gitlab.verify, "function");
  assert.equal(typeof gitlab.normalize, "function");
});

test("normalizes merge_request.opened to the envelope contract", () => {
  const raw = body(MR_HOOK);
  const envelope = gitlab.normalize(
    {
      "x-gitlab-event": "Merge Request Hook",
      "x-gitlab-event-uuid": "evt-1",
    },
    raw,
    MR_HOOK,
  );

  assert.ok(envelope instanceof Envelope);
  assert.deepEqual(envelope.toJSON(), {
    native_id: "evt-1",
    event: "merge_request.opened",
    occurred_at: "2026-10-23T06:59:00+00:00",
    source: "gitlab",
    subject: "group/project!123",
    payload: MR_HOOK,
    repo: { path: "group/project" },
  });
});

test("declares the head a merge request is at, and the note on it", () => {
  const opened = structuredClone(MR_HOOK) as any;
  opened.object_attributes.last_commit = { id: "814d388a6d8bed0a2c168704b8037305d28b0cfb" };
  opened.object_attributes.source_branch = "feat/mill-proxy-account-auth";
  const fromMr = gitlab.normalize({ "x-gitlab-event": "Merge Request Hook" }, body(opened), opened);
  assert.deepEqual(fromMr.toJSON().revision, {
    kind: "git", value: "814d388a6d8bed0a2c168704b8037305d28b0cfb", ref: "feat/mill-proxy-account-auth",
  });

  const note = {
    object_kind: "note",
    project: { path_with_namespace: "group/project" },
    object_attributes: { noteable_type: "MergeRequest", note: "pushed", updated_at: "2026-10-23 06:59:00 UTC" },
    merge_request: { iid: 123, last_commit: { id: "95351f89" }, source_branch: "feat/x" },
  };
  const fromNote = gitlab.normalize({ "x-gitlab-event": "Note Hook" }, body(note), note);
  assert.deepEqual(fromNote.toJSON().revision, { kind: "git", value: "95351f89", ref: "feat/x" });

  // 没有版本概念的事件不带 revision，toJSON 的形状也不变。
  assert.equal(gitlab.normalize({}, body(MR_HOOK), MR_HOOK).toJSON().revision, undefined);
});

test("refuses a malformed revision", () => {
  assert.throws(() => new Envelope({
    native_id: "evt-1", event: "merge_request.updated", occurred_at: "2026-10-23T06:59:00+00:00",
    source: "gitlab", subject: "group/project!123", payload: {}, revision: { kind: "git" } as any,
  }), /revision.value is invalid/);
});

test("carries what GitLab knows about the repository and the object", () => {
  const hook = {
    object_kind: "merge_request",
    project: { path_with_namespace: "olap/materialize", git_http_url: "https://git.example/olap/materialize.git", name: "materialize" },
    object_attributes: { iid: 113, action: "update", updated_at: "2026-10-23 06:59:00 UTC", url: "https://git.example/olap/materialize/-/merge_requests/113" },
  };
  const envelope = gitlab.normalize({ "x-gitlab-event": "Merge Request Hook" }, body(hook), hook);
  assert.deepEqual(envelope.toJSON().repo, {
    path: "olap/materialize", url: "https://git.example/olap/materialize.git", name: "materialize",
  });
  assert.deepEqual(envelope.toJSON().attachments, [
    { kind: "object", url: "https://git.example/olap/materialize/-/merge_requests/113" },
  ]);
  // An event about nothing in particular carries neither.
  assert.equal(gitlab.normalize({}, body({ object_kind: "push" }), { object_kind: "push" }).toJSON().repo, undefined);
});

test("refuses malformed repo facts and attachments", () => {
  const base = { native_id: "evt-1", event: "merge_request.updated", occurred_at: "2026-10-23T06:59:00+00:00", source: "gitlab", subject: "g/p!1", payload: {} };
  assert.throws(() => new Envelope({ ...base, repo: { path: 42 } as any }), /repo.path is invalid/);
  assert.throws(() => new Envelope({ ...base, attachments: [{ kind: "mr" }] as any }), /attachment needs a kind and a url/);
});

test("normalizes push with the object/action event contract", () => {
  const push = {
    object_kind: "push",
    project: { path_with_namespace: "group/project" },
    object_attributes: { updated_at: "2026-10-23 06:59:00 UTC" },
  };
  const envelope = gitlab.normalize({}, body(push), push);
  assert.equal(envelope.event, "push.received");
  assert.equal(envelope.subject, "group/project");
});

test("native_id is stable across repeated deliveries", () => {
  const raw = body(MR_HOOK);
  const headers = { "x-gitlab-event": "Merge Request Hook" };
  const first = gitlab.normalize(headers, raw, MR_HOOK);
  const again = gitlab.normalize(headers, raw, MR_HOOK);
  const other = gitlab.normalize(headers, Buffer.from("{}"), MR_HOOK);

  assert.equal(first.native_id, again.native_id);
  assert.equal(first.native_id, createHash("sha256").update(raw).digest("hex"));
  assert.notEqual(first.native_id, other.native_id);
});

test("uses the GitLab action vocabulary and falls back to state", () => {
  const merged = structuredClone(MR_HOOK);
  merged.object_attributes.action = "merge";
  merged.object_attributes.state = "merged";
  assert.equal(
    gitlab.normalize({}, body(merged), merged).event,
    "merge_request.merged",
  );

  const closed = structuredClone(MR_HOOK);
  delete (closed.object_attributes as { action?: string }).action;
  closed.object_attributes.state = "closed";
  assert.equal(
    gitlab.normalize({}, body(closed), closed).event,
    "merge_request.closed",
  );
});

test("verifies the GitLab token exactly", () => {
  assert.equal(gitlab.verify({ "x-gitlab-token": SECRET }, Buffer.from("{}"), SECRET), true);
  assert.equal(gitlab.verify({ "x-gitlab-token": "wrong" }, Buffer.from("{}"), SECRET), false);
  assert.equal(gitlab.verify({}, Buffer.from("{}"), SECRET), false);
  assert.equal(gitlab.verify({ "x-gitlab-token": "" }, Buffer.from("{}"), undefined), false);
});
