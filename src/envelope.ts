const NONEMPTY_FIELDS = ["native_id", "event", "source", "subject"] as const;

export type JsonObject = Record<string, unknown>;

/** What version of the thing an event talks about. The source names the semantics; the
 *  consumer only compares two revisions of the same kind. */
export interface Revision {
  kind: string;
  value: string;
  ref?: string;
}

export interface EnvelopeInit {
  native_id: string;
  event: string;
  occurred_at: string;
  source: string;
  subject: string;
  payload: JsonObject;
  revision?: Revision;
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
