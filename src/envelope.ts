const NONEMPTY_FIELDS = ["native_id", "event", "source", "subject"] as const;

export type JsonObject = Record<string, unknown>;

/** What version of the thing an event talks about. The source names the semantics; the
 *  consumer only compares two revisions of the same kind. */
export interface Revision {
  kind: string;
  value: string;
  ref?: string;
}

/** What the source knows about the repository the event is about. */
export interface RepoFacts {
  url?: string;
  path?: string;
  name?: string;
}

/** A reference the source already has (an MR, an issue, a note, a diff); the body stays in payload. */
export interface Attachment {
  kind: string;
  url: string;
  title?: string;
}

export interface EnvelopeInit {
  native_id: string;
  event: string;
  occurred_at: string;
  source: string;
  subject: string;
  payload: JsonObject;
  revision?: Revision;
  repo?: RepoFacts;
  attachments?: Attachment[];
}

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvelopeError";
  }
}

export class Envelope {
  readonly native_id: string;
  readonly event: string;
  readonly occurred_at: string;
  readonly source: string;
  readonly subject: string;
  readonly payload: JsonObject;
  readonly revision?: Revision;
  readonly repo?: RepoFacts;
  readonly attachments?: Attachment[];

  constructor(init: EnvelopeInit) {
    for (const field of NONEMPTY_FIELDS) {
      const value = init[field];
      if (typeof value !== "string" || value.trim() === "") {
        throw new EnvelopeError(`${field} is empty`);
      }
    }
    if (!isJsonObject(init.payload)) {
      throw new EnvelopeError("payload must be a JSON object");
    }

    this.native_id = init.native_id;
    this.event = init.event;
    this.occurred_at = parseTimestamp(init.occurred_at);
    this.source = init.source;
    this.subject = init.subject;
    this.payload = init.payload;
    if (init.revision !== undefined) this.revision = parseRevision(init.revision);
    const repo = parseRepo(init.repo);
    if (repo) this.repo = repo;
    const attachments = parseAttachments(init.attachments);
    if (attachments) this.attachments = attachments;
  }

  metadata(): { subject: string; source: string } {
    return { subject: this.subject, source: this.source };
  }

  toJSON(): EnvelopeInit {
    return {
      native_id: this.native_id,
      event: this.event,
      occurred_at: this.occurred_at,
      source: this.source,
      subject: this.subject,
      payload: this.payload,
      ...(this.revision ? { revision: this.revision } : {}),
      ...(this.repo ? { repo: this.repo } : {}),
      ...(this.attachments ? { attachments: this.attachments } : {}),
    };
  }
}

export function parseTimestamp(value: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new EnvelopeError("occurred_at is empty");
  }

  let text = value.trim();
  if (text.endsWith(" UTC")) {
    text = `${text.slice(0, -4)}+00:00`;
  }
  text = text.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T");
  if (!hasTimezone(text)) {
    text += "Z";
  }

  const millis = Date.parse(text);
  if (Number.isNaN(millis)) {
    throw new EnvelopeError(`occurred_at is not ISO8601: ${JSON.stringify(value)}`);
  }

  return new Date(millis)
    .toISOString()
    .replace(/\.000Z$/, "+00:00")
    .replace(/Z$/, "+00:00");
}

function parseRepo(value: unknown): RepoFacts | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isJsonObject(value)) throw new EnvelopeError("repo must be a JSON object");
  const out: RepoFacts = {};
  for (const key of ["url", "path", "name"] as const) {
    const field = value[key];
    if (field === undefined || field === null) continue;
    if (typeof field !== "string" || field === "" || field.length > 500) {
      throw new EnvelopeError(`repo.${key} is invalid`);
    }
    out[key] = field;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseAttachments(value: unknown): Attachment[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 20) throw new EnvelopeError("attachments must be a list of at most 20");
  return value.map((item) => {
    if (!isJsonObject(item) || typeof item.kind !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(item.kind)
      || typeof item.url !== "string" || item.url === "" || item.url.length > 1000) {
      throw new EnvelopeError("attachment needs a kind and a url");
    }
    if (item.title !== undefined && (typeof item.title !== "string" || item.title.length > 300)) {
      throw new EnvelopeError("attachment title is invalid");
    }
    return item.title === undefined ? { kind: item.kind, url: item.url } : { kind: item.kind, url: item.url, title: item.title };
  });
}

function parseRevision(value: unknown): Revision {
  if (!isJsonObject(value)) throw new EnvelopeError("revision must be a JSON object");
  const kind = value.kind;
  const current = value.value;
  const ref = value.ref;
  if (typeof kind !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(kind)) {
    throw new EnvelopeError("revision.kind is invalid");
  }
  if (typeof current !== "string" || current === "" || current.length > 200) {
    throw new EnvelopeError("revision.value is invalid");
  }
  if (ref !== undefined && (typeof ref !== "string" || ref.length > 200)) {
    throw new EnvelopeError("revision.ref is invalid");
  }
  return ref === undefined ? { kind, value: current } : { kind, value: current, ref };
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasTimezone(value: string): boolean {
  return /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(value);
}
