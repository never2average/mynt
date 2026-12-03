// The "responses" model backend: a provider that serves the Responses API (OpenAI's API). What is the provider's own
// is here and nowhere else: where its API is, what Mynt lets through to it, how it reports usage, and how it says it
// declined a request.
//
// A sandboxed agent on this backend calls Mynt's agent proxy at /agent/r/v1/responses with its run's token as the
// bearer. Mynt swaps the token for the provider's key (which never enters a sandbox), sends the request to the one
// model the run is set to whatever it asked for, names the access programme an admin set (and none the sandbox
// asked for), meters the answer's tokens against the run's cap at the prices an admin set, and records a refusal by
// the provider's safeguards with the provider's request id.
//
// Relied on (the provider's API reference and its CLI's source, read 2026-11-28):
//   - POST /v1/responses with `Authorization: Bearer <key>`; the request id comes back in `x-request-id`;
//   - usage is `{ input_tokens, input_tokens_details: { cached_tokens }, output_tokens }` on the response object,
//     which a stream carries in its `response.completed` (or `response.incomplete` / `response.failed`) event;
//   - a response says which access programme applied in `access_programs.cyber`, and the provider's own CLI asks
//     for one with the same field on the request.
// Checked again 2026-12-03 against the API reference's "Streaming events" and "Response object" pages and the
// reasoning guide: the events are server-sent events whose `type` is also in the data; response.created and
// response.in_progress carry `usage: null`, and response.completed / response.incomplete / response.failed carry the
// whole response, whose `usage` (ResponseUsage) is `{ input_tokens, input_tokens_details: { cached_tokens,
// cache_write_tokens }, output_tokens, output_tokens_details: { reasoning_tokens }, total_tokens }`; the reference's
// own response.failed example has `usage: null`; an `error` event is `{ type, code, message, param }`. Reasoning
// tokens are billed as output tokens and are counted inside output_tokens (input + output = total in the guide's
// example), so output_tokens alone is priced as output. Cached tokens are part of input_tokens.
// Not documented precisely enough to rely on: what a safeguards refusal looks like on the wire. Everything Mynt
// assumes about that is in refusalOf below.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, type Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import * as zlib from "node:zlib";
import type { AgentMeter } from "../agent-meter.js";
import type { AgentRun } from "../agent-proxy.js";
import { redact } from "../boxes.js";
import { BACKEND_PROXY_PATH, MODEL_ROLES, priceTokens, type ProviderRefusal, type TokenUsage } from "./index.js";

// The provider's regional API hosts, by prefix, for an account that keeps its data in one region (data residency):
// such an account's key is refused on the main host (`incorrect_hostname`) and must be sent to `<prefix>.api.openai.com`.
// As the provider's data-residency guide lists them ("Support by region", read 2026-12-03): us, eu (EEA and
// Switzerland), au, ca, jp, in, sg, kr, gb, ae; every one serves /v1/responses. The operational setting a role picks
// one with (platform-settings.ts) takes exactly these, so the proxy can only ever call one of the provider's hosts.
export const API_REGIONS = ["us", "eu", "au", "ca", "jp", "in", "sg", "kr", "gb", "ae"] as const;
const isRegion = (r: string): boolean => (API_REGIONS as readonly string[]).includes(r);

/** Where the proxy sends a run's requests: the main host, or the regional one; null for a prefix that isn't one. */
export function upstreamFor(region: string | null): string | null {
  if (!region) return "https://api.openai.com/v1/responses";
  return isRegion(region) ? `https://${region}.api.openai.com/v1/responses` : null;
}

/**
 * The regional host's prefix an error asks for, when the provider refused the key on this host and named the one it
 * wants ("Please make your request to in.api.openai.com"); only one of API_REGIONS, else null.
 */
export function regionAsked(e: ErrorBody | null | undefined): string | null {
  const code = typeof e?.code === "string" ? e.code : "";
  const message = typeof e?.message === "string" ? e.message : "";
  if (code !== "incorrect_hostname" && !/regional hostname/i.test(message)) return null;
  const m = /(?:^|[^a-z0-9.-])([a-z]{2})\.api\.openai\.com\b/i.exec(message);
  const prefix = m?.[1]?.toLowerCase() ?? "";
  return isRegion(prefix) ? prefix : null;
}

/** What an admin does about it, in one line, naming the role's setting. */
export const regionHint = (setting: string, region: string) => `set ${setting} to ${region} in Platform settings (the provider wants this account's key on ${region}.api.openai.com)`;

const PATH = `${BACKEND_PROXY_PATH.responses}/responses`;
const MAX_BODY = 32 * 1024 * 1024;
const FORWARD_RESPONSE = ["content-type", "x-request-id", "retry-after"];
// The tools a sandboxed agent runs itself. Anything else in a request's `tools` is one the provider would run and
// bill apart from tokens (web search, code execution, remote MCP), outside the run's cap and the sandbox: dropped.
const LOCAL_TOOLS = new Set(["function", "custom", "namespace", "local_shell", "apply_patch"]);
// A run stops once this many of its answered calls couldn't be measured: its spend is no longer known.
export const UNMEASURED_CALL_LIMIT = 5;
// The content encodings fetch undoes itself; the agent then gets the plain bytes, and no content-encoding header.
const DECODED = new Set(["gzip", "x-gzip", "deflate", "br", "identity", ...(typeof (zlib as { createZstdDecompress?: unknown }).createZstdDecompress === "function" ? ["zstd"] : [])]);

const reply = (res: ServerResponse, status: number, code: string, message: string) =>
  void res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message, type: "mynt_proxy_error", code } }));

interface ErrorBody {
  code?: unknown;
  type?: unknown;
  message?: unknown;
}

/**
 * Whether a provider's answer is its safeguards declining the request, and under what name. The one place Mynt
 * guesses at the provider's wire format: an error whose code or type names a policy, a response cut short by the
 * content filter, or a message the model itself refused to write. Null for everything else (a bad request, a rate
 * limit, an outage), which is never recorded as a refusal.
 */
export function refusalOf(o: { error?: ErrorBody | null; incompleteReason?: string | null; refused?: boolean }): string | null {
  const code = typeof o.error?.code === "string" ? o.error.code : typeof o.error?.type === "string" ? o.error.type : "";
  if (/(^|_)(policy|safety|safeguard)s?(_|$)|content_filter|invalid_prompt|violation/i.test(code)) return code.slice(0, 80);
  if (typeof o.error?.message === "string" && /\b(usage|content|safety|cyber\w*) polic(y|ies)\b|safety system|safeguards?\b/i.test(o.error.message)) return (code || "policy").slice(0, 80);
  if (o.incompleteReason === "content_filter") return "content_filter";
  return o.refused ? "refusal" : null;
}

interface ResponseObject {
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } | null } | null;
  error?: ErrorBody | null;
  incomplete_details?: { reason?: string } | null;
  output?: { type?: string; content?: { type?: string }[] }[];
}

/** What one answer cost in tokens, whether it was a refusal, and, when its usage couldn't be read, why not. */
export interface ReadAnswer {
  usage: TokenUsage | null;
  refusal: string | null;
  // Null when usage was read. Otherwise what was missing, in words: which event never came, or which came without it.
  missing: string | null;
  // The regional host's prefix the provider asked for, where it refused the key on this host (regionAsked).
  region: string | null;
}

// The events that end a streamed response, each carrying the whole response object (with `usage` where the provider
// gave one). Anything else that ends a stream (a lost connection, an agent that hung up) leaves usage unknown.
const TERMINAL = new Set(["response.completed", "response.incomplete", "response.failed"]);
// The most of one answer read for metering: past it the answer still passes through whole, but isn't measured.
const MAX_READ = 64 * 1024 * 1024;
const GZIP_MAGIC = [0x1f, 0x8b];
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
const startsWith = (b: Buffer, magic: number[]) => b.length >= magic.length && magic.every((m, i) => b[i] === m);
const said = (e: ErrorBody | null | undefined) => {
  const code = typeof e?.code === "string" ? e.code : typeof e?.type === "string" ? e.type : null;
  const message = typeof e?.message === "string" ? e.message : null;
  return [code, message].filter(Boolean).join(": ").slice(0, 200) || null;
};

/**
 * Reads usage and any refusal out of an answer as it passes through, without holding up or changing a byte of it: a
 * JSON body, or server-sent events (read event by event, whatever the chunk boundaries). Which of the two it is comes
 * from the bytes themselves, the content type only where nothing came. A copy that is still compressed (the proxy asks
 * for none, and fetch undoes what it knows) is decompressed for reading only.
 */
export class ResponsesReader {
  private format: "sse" | "json" | null = null;
  private readonly decoder = new StringDecoder("utf8");
  private inflate: Transform | null = null;
  private inflated: Promise<void> | null = null;
  private sniffed = false;
  private head = Buffer.alloc(0);
  private text = ""; // the JSON body so far, or the event stream's unfinished line
  private crPending = false;
  private data: string[] = [];
  private held = 0; // the length of `data`
  private eventName = "";
  private size = 0;
  private overflow = false;
  private undecodable: string | null = null;
  private events = 0;
  private last: string | null = null;
  private terminal: string | null = null;
  private failure: string | null = null;
  private region: string | null = null;
  private usage: TokenUsage | null = null;
  private refusal: string | null = null;
  private refusedOnly = false;
  private wrote = false;

  /** `hint`: whether the answer said it is an event stream (its content type); the bytes decide where they can. */
  constructor(private readonly hint: boolean | null = null) {}

  push(chunk: Buffer | Uint8Array) {
    let c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (!this.sniffed) {
      // The first few bytes, held until there are enough to tell a compressed copy from a plain one.
      this.head = Buffer.concat([this.head, c]);
      if (this.head.length < ZSTD_MAGIC.length) return;
      c = this.head;
      this.head = Buffer.alloc(0);
      this.sniffed = true;
      if (startsWith(c, GZIP_MAGIC)) this.decompress(zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH }));
      else if (startsWith(c, ZSTD_MAGIC)) {
        const zstd = (zlib as unknown as { createZstdDecompress?: () => Transform }).createZstdDecompress;
        if (zstd) this.decompress(zstd());
        else this.undecodable = "zstd";
      }
    }
    if (this.undecodable) return;
    if (this.inflate) return void this.inflate.write(c);
    this.read(c);
  }

  private decompress(t: Transform) {
    this.inflate = t;
    t.on("data", (d: Buffer) => this.read(d));
    this.inflated = new Promise((resolve) => {
      t.on("end", resolve);
      t.on("error", () => {
        this.undecodable ??= "a compressed body that couldn't be decompressed";
        resolve();
      });
    });
  }

  private read(c: Buffer) {
    if (this.overflow) return;
    this.size += c.length;
    this.feed(this.decoder.write(c));
    // What is held to be read (a JSON body, or one event of a stream) has a limit; a stream as a whole has none.
    if (this.text.length + this.held > MAX_READ) {
      this.overflow = true;
      this.text = "";
      this.data = [];
    }
  }

  private feed(s: string) {
    if (!s) return;
    if (this.format === null) {
      this.text += s;
      const lead = this.text.trimStart();
      if (!lead) return;
      this.format = lead[0] === "{" || lead[0] === "[" ? "json" : "sse";
      s = this.text;
      this.text = "";
    }
    if (this.format === "json") return void (this.text += s);
    this.lines(s);
  }

  // Server-sent events, as the HTML standard reads them: lines end in CRLF, LF or CR; a blank line ends an event; a
  // line starting with ":" is a comment (a keep-alive); `data` lines of one event are joined with newlines.
  private lines(s: string) {
    // What is held over is one unfinished line (no line ending in it), so only the new text is scanned.
    let buf = this.text + s;
    let start = 0;
    if (this.crPending && buf.startsWith("\n")) start = 1;
    this.crPending = false;
    for (let i = Math.max(start, this.text.length); i < buf.length; i++) {
      const ch = buf[i];
      if (ch !== "\n" && ch !== "\r") continue;
      this.line(buf.slice(start, i));
      if (ch === "\r") {
        if (i + 1 === buf.length) this.crPending = true;
        else if (buf[i + 1] === "\n") i++;
      }
      start = i + 1;
    }
    buf = buf.slice(start);
    this.text = buf;
  }

  private line(l: string) {
    if (l === "") return this.dispatch();
    if (l.startsWith(":")) return;
    const colon = l.indexOf(":");
    const field = colon < 0 ? l : l.slice(0, colon);
    let value = colon < 0 ? "" : l.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      this.data.push(value);
      this.held += value.length;
    }
    else if (field === "event") this.eventName = value;
  }

  private dispatch() {
    const data = this.data.join("\n");
    const name = this.eventName;
    this.data = [];
    this.held = 0;
    this.eventName = "";
    if (!data || data === "[DONE]") return;
    let e: { type?: unknown; response?: ResponseObject | null; item?: { type?: string; content?: { type?: string }[] }; error?: ErrorBody; code?: unknown; message?: unknown };
    try {
      e = JSON.parse(data) as typeof e;
    } catch {
      return; // not JSON: passed on, nothing to read
    }
    if (!e || typeof e !== "object") return;
    const type = typeof e.type === "string" ? e.type : name;
    this.events++;
    this.last = type || null;
    if (e.response && typeof e.response === "object") this.response(e.response);
    if (TERMINAL.has(type)) {
      this.terminal = type;
      if (type === "response.failed") {
        this.failure = said(e.response?.error);
        this.region ??= regionAsked(e.response?.error);
      }
    } else if (type === "response.output_item.done" && e.item) this.response({ output: [e.item] });
    else if (type === "error") {
      const error = e.error ?? { code: e.code, message: e.message };
      this.terminal = "error";
      this.failure = said(error);
      this.region ??= regionAsked(error);
      this.refusal ??= refusalOf({ error });
    }
  }

  private response(r: ResponseObject) {
    const u = r.usage;
    if (u && (typeof u.input_tokens === "number" || typeof u.output_tokens === "number")) this.usage = { input: u.input_tokens ?? 0, cachedInput: u.input_tokens_details?.cached_tokens ?? 0, output: u.output_tokens ?? 0 };
    this.refusal ??= refusalOf({ error: r.error, incompleteReason: r.incomplete_details?.reason ?? null });
    for (const item of r.output ?? []) {
      if (item.type !== "message") continue;
      for (const part of item.content ?? []) part.type === "refusal" ? (this.refusedOnly = true) : (this.wrote = true);
    }
  }

  /** Once the answer has ended (or was cut off): what it cost and, where that couldn't be read, why. */
  async finish(): Promise<ReadAnswer> {
    if (!this.sniffed) {
      // An answer too short to be compressed: read as it is.
      this.sniffed = true;
      if (this.head.length) this.read(this.head);
    }
    if (this.inflate && this.inflated) {
      this.inflate.end();
      await this.inflated;
      this.inflate = null;
    }
    if (!this.overflow && !this.undecodable) {
      this.feed(this.decoder.end());
      if (this.format === "sse") {
        this.lines("\n"); // an unfinished last line
        this.dispatch(); // an event the stream didn't end with a blank line
      } else if (this.format === "json") {
        try {
          const body = JSON.parse(this.text) as ResponseObject;
          if (body && typeof body === "object") this.response(body);
        } catch {
          // not JSON: nothing to read
        }
      }
    }
    const refusal = this.refusal ?? refusalOf({ refused: this.refusedOnly && !this.wrote });
    return { usage: this.usage, refusal, missing: this.usage ? null : this.why(), region: this.region };
  }

  private why(): string {
    if (this.undecodable) return `the answer was ${this.undecodable.startsWith("a ") ? this.undecodable : `compressed with ${this.undecodable}`}, which Mynt couldn't read`;
    if (this.overflow) return `one part of the answer was over ${MAX_READ / 1024 / 1024} MB, more than Mynt holds to meter it`;
    const kind = this.format ?? (this.hint ? "sse" : this.hint === false ? "json" : null);
    if (kind === null || this.size === 0) return "the answer was empty";
    if (kind === "json") return this.text ? "the answer's JSON had no usage" : "the answer was empty";
    if (this.terminal === "response.failed") return `the stream ended with response.failed${this.failure ? ` (${this.failure})` : ""}, which carried no usage`;
    if (this.terminal === "error") return `the stream ended with an error event${this.failure ? ` (${this.failure})` : ""} and no response.completed`;
    if (this.terminal) return `${this.terminal} carried no usage`;
    return `the stream stopped before response.completed, after ${this.events} event${this.events === 1 ? "" : "s"}${this.last ? ` (the last: ${this.last})` : ""}`;
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

export interface ResponsesProxyOptions {
  meter?: AgentMeter | null;
  // The backend's API key as it is now (the environment's, else the key vault's); null when it isn't set.
  apiKey: () => string | null;
}

/** Serves one request of a sandboxed agent on the "responses" backend. `resolve` finds the live run behind a token. */
export async function responsesProxy(resolve: (token: string) => Promise<AgentRun | null>, req: IncomingMessage, res: ServerResponse, url: URL, opts: ResponsesProxyOptions) {
  // One path, one method: a sandbox's token reaches nothing else of the provider's API.
  if (req.method !== "POST" || url.pathname !== PATH) return reply(res, 404, "not_found", "Not found");
  const auth = req.headers.authorization ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const run = token ? await resolve(token) : null;
  if (!run) return reply(res, 401, "inactive_token", "This agent token isn't active");
  const backend = run.backend;
  if (backend?.kind !== "responses") return reply(res, 403, "wrong_backend", "This agent token isn't for this model backend");
  const key = opts.apiKey();
  if (!key) return reply(res, 503, "backend_not_set", "This model backend's key isn't set on this Mynt");
  if (!run.model) return reply(res, 503, "backend_not_set", "No model is set for this run's backend");
  // Without a price nothing is forwarded: the call's spend couldn't be measured against the run's cap.
  const price = backend.price;
  if (!price) return reply(res, 503, "backend_not_set", "No token price is set for this run's backend, so its spend couldn't be measured; nothing was sent");
  // The role's own setting for the regional host, named in what an admin is told to change.
  const role = run.key.slice(0, run.key.indexOf(":")) as keyof typeof MODEL_ROLES;
  const regionSetting = MODEL_ROLES[role]?.apiRegion ?? "the role's API region setting";
  const upstream = upstreamFor(backend.apiRegion ?? null);
  if (!upstream) return reply(res, 503, "backend_not_set", `${regionSetting} isn't one of the provider's regional hosts; nothing was sent`);
  const meter = opts.meter ?? null;
  if (meter) {
    if ((await meter.spent(run.key)) >= run.capUsd) return reply(res, 402, "budget_spent", `This run's model budget (US$${run.capUsd}) is spent`);
    if (((await meter.unmeasured(run.key))?.calls ?? 0) >= UNMEASURED_CALL_LIMIT) {
      // With the last such call's reason: the agent's own record then says what went wrong with the answers, which
      // the 402 would otherwise hide (the CLI reports only the last error of its retries).
      const last = await meter.lastUnmeasured(run.key).catch(() => null);
      return reply(res, 402, "budget_unmeasured", `This run's model budget (US$${run.capUsd}) is spent as far as Mynt can tell: ${UNMEASURED_CALL_LIMIT} of its calls couldn't be measured${last ? ` (the last: ${last})` : ""}`);
    }
  }
  const raw = await readBody(req);
  if (!raw) return reply(res, 413, "too_large", "Request too large");
  let json: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    json = parsed as Record<string, unknown>;
  } catch {
    return reply(res, 400, "bad_request", "The request body must be a JSON object");
  }
  // The run's model, whatever the sandbox asked for; the standard service tier (the price an admin set is for it);
  // the access programme an admin set, never one the sandbox names; and only tools the sandbox runs itself.
  json.model = run.model;
  delete json.service_tier;
  delete json.access_programs;
  if (backend.accessProgram) json.access_programs = { cyber: backend.accessProgram };
  if (Array.isArray(json.tools)) json.tools = json.tools.filter((t) => t && typeof t === "object" && LOCAL_TOOLS.has(String((t as { type?: unknown }).type)));
  const streamed = json.stream === true;

  const abort = new AbortController();
  res.on("close", () => abort.abort());
  const scrub = (text: string) => redact(text.split(key).join("[key]"), [key]);
  let up: Response;
  try {
    up = await fetch(upstream, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: streamed ? "text/event-stream" : "application/json", "accept-encoding": "identity" }, body: JSON.stringify(json), signal: abort.signal });
  } catch {
    return reply(res, 502, "provider_unreachable", "Couldn't reach the model provider");
  }
  const out: Record<string, string> = { "Cache-Control": "no-cache, no-transform" };
  for (const h of FORWARD_RESPONSE) {
    const v = up.headers.get(h);
    if (v) out[h] = v;
  }
  const requestId = up.headers.get("x-request-id")?.slice(0, 200) ?? null;
  const refused = (category: string) => meter?.addRefusal(run.key, { category, request_id: requestId } satisfies ProviderRefusal).catch((e) => console.error("agent meter", (e as Error).message));

  // An error from the provider: small, so it is read whole, scrubbed of the key, and looked at for a refusal.
  if (!up.ok) {
    const text = scrub((await up.text().catch(() => "")).slice(0, 64_000));
    let error: ErrorBody | null = null;
    try {
      error = (JSON.parse(text) as { error?: ErrorBody }).error ?? null;
    } catch {
      // not JSON: forwarded as it is
    }
    const category = refusalOf({ error });
    if (category) await refused(category);
    const region = regionAsked(error);
    if (region) console.error(`agent proxy: the provider refused ${run.key}'s call on this host: ${regionHint(regionSetting, region)}`);
    return void res.writeHead(up.status, out).end(text);
  }
  // fetch undoes the encodings it knows (and was asked for none); one it doesn't know reaches the agent as it came.
  const encoding = up.headers.get("content-encoding");
  if (encoding && !encoding.split(",").every((c) => DECODED.has(c.trim().toLowerCase()))) out["content-encoding"] = encoding;
  res.writeHead(up.status, out);
  if (!up.body) return void res.end();
  // The answer passes through untouched (piped, so the agent's pace holds the provider's back); the reader sees each
  // chunk as it goes past and reads the usage from that copy.
  const reader = new ResponsesReader((up.headers.get("content-type") ?? "").includes("event-stream"));
  const stream = Readable.fromWeb(up.body as import("node:stream/web").ReadableStream);
  let settled = false;
  // Once per answer, however it ended: its tokens priced and added, or the call counted as not measured, with why.
  const settle = (ended: "end" | "agent" | "provider") => {
    if (settled) return;
    settled = true;
    void reader
      .finish()
      .then(async ({ usage, refusal, missing, region }) => {
        if (refusal) await refused(refusal);
        if (!meter) return;
        if (usage) return meter.add(run.key, priceTokens(price, usage));
        const how = ended === "agent" ? "the agent hung up before the answer ended: " : ended === "provider" ? "the provider's stream broke: " : "";
        // What to do first, where the provider named it, so it survives the reason's length limit.
        const fix = region ? `${regionHint(regionSetting, region)}. ` : "";
        const why = scrub(`${fix}${how}${missing ?? "no usage"}${requestId ? ` (request ${requestId})` : ""}`).slice(0, 400);
        console.error(`agent proxy: a call of ${run.key} couldn't be measured: ${why}`);
        await meter.addUnmeasured(run.key, null, why);
      })
      .catch((e) => console.error("agent meter", (e as Error).message));
  };
  stream.on("data", (c: Buffer) => reader.push(c));
  stream.on("end", () => settle("end"));
  stream.on("error", () => {
    settle(res.destroyed ? "agent" : "provider");
    res.destroy();
  });
  res.on("close", () => settle("agent"));
  stream.pipe(res);
}
