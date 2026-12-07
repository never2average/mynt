// Mynt's image store on S3-compatible object storage: one bucket, addressed path-style
// (<endpoint>/<bucket>/<key>), with requests signed by AWS Signature Version 4, which every S3-compatible service
// speaks (AWS S3, Cloudflare R2, DigitalOcean Spaces, Backblaze B2, MinIO). Node's own crypto and http only.
//
// Why object storage and not an OCI registry: a registry is one more service for the operator to run or rent, and a
// machine that pulls from it needs a registry login, which is a credential to keep off that machine. Object storage
// needs a bucket and one access key that stays on Mynt's server; a machine is handed a link to one object that
// expires (a presigned GET), which is the same idea as a single-image pull token without a token service to run.
// What a registry would add (layer de-duplication between images, pulling only changed layers) is paid for here in
// bytes: each archive is whole. Retention keeps that bounded (build-releases.ts).
import { createHash, createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Readable } from "node:stream";
import type { ImageStore, StoredObject } from "../image-store.js";

export interface ObjectStorageOptions {
  endpoint: string; // https://… (http only for a loopback address, for tests and local development)
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  now?: () => Date;
}

const sha256 = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const hmac = (key: string | Buffer, v: string) => createHmac("sha256", key).update(v).digest();
// RFC 3986, as the signature wants it: everything but unreserved characters, and "/" kept in a path.
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encPath = (s: string) => s.split("/").map(enc).join("/");
const KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,500}$/;
const MAX_URL_SECONDS = 3600;

export class ObjectStorageImageStore implements ImageStore {
  readonly kind = "object-storage";
  readonly host: string;
  private readonly base: URL;

  constructor(private readonly o: ObjectStorageOptions) {
    const u = new URL(o.endpoint);
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) throw new Error("IMAGE_STORE_ENDPOINT must be an https address");
    if (u.pathname !== "/" || u.search || u.username) throw new Error("IMAGE_STORE_ENDPOINT is the service's address only, without a path: the bucket is IMAGE_STORE_BUCKET");
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(o.bucket)) throw new Error("IMAGE_STORE_BUCKET must be a bucket name");
    this.base = u;
    this.host = u.host;
  }

  private path(key: string) {
    if (!KEY.test(key) || key.includes("..")) throw new Error(`Not an image store key: ${key.slice(0, 80)}`);
    return `/${this.o.bucket}/${encPath(key)}`;
  }

  private stamp() {
    const iso = (this.o.now?.() ?? new Date()).toISOString().replace(/[-:]|\.\d{3}/g, "");
    return { amzDate: iso, day: iso.slice(0, 8) };
  }

  private signingKey(day: string) {
    return hmac(hmac(hmac(hmac(`AWS4${this.o.secretAccessKey}`, day), this.o.region), "s3"), "aws4_request");
  }

  private signature(method: string, path: string, query: [string, string][], headers: Record<string, string>, payloadHash: string, amzDate: string, day: string) {
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
    const names = Object.keys(lower).sort();
    const canonicalQuery = query
      .map(([k, v]) => [enc(k), enc(v)] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");
    const canonical = [method, path, canonicalQuery, ...names.map((n) => `${n}:${lower[n]}`), "", names.join(";"), payloadHash].join("\n");
    const scope = `${day}/${this.o.region}/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
    return { signature: createHmac("sha256", this.signingKey(day)).update(toSign).digest("hex"), scope, signedHeaders: names.join(";"), canonicalQuery };
  }

  // One signed request. `body`: a stream of exactly `size` bytes (sent with Content-Length, never chunked).
  private send(
    method: string,
    path: string,
    query: [string, string][] = [],
    body?: { stream: Readable; size: number; contentType: string },
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
    const { amzDate, day } = this.stamp();
    const payloadHash = body ? "UNSIGNED-PAYLOAD" : sha256("");
    const headers: Record<string, string> = { host: this.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
    if (body) Object.assign(headers, { "content-length": String(body.size), "content-type": body.contentType });
    const s = this.signature(method, path, query, headers, payloadHash, amzDate, day);
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.o.accessKeyId}/${s.scope}, SignedHeaders=${s.signedHeaders}, Signature=${s.signature}`;
    const make = this.base.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = make(
        { protocol: this.base.protocol, hostname: this.base.hostname.replace(/^\[|\]$/g, ""), port: this.base.port || undefined, method, path: `${path}${s.canonicalQuery ? `?${s.canonicalQuery}` : ""}`, headers },
        (res) => {
          const chunks: Buffer[] = [];
          let n = 0;
          res.on("data", (c: Buffer) => {
            if ((n += c.length) <= 4 * 1024 * 1024) chunks.push(c);
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.setTimeout(body ? 30 * 60_000 : 60_000, () => req.destroy(new Error("the image store didn't answer in time")));
      if (!body) return void req.end();
      body.stream.on("error", (e) => req.destroy(e));
      body.stream.pipe(req);
    });
  }

  // The service's own error code, never its whole answer (which can name the bucket's owner).
  private problem(what: string, r: { status: number; text: string }) {
    const code = r.text.match(/<Code>([A-Za-z0-9]{1,60})<\/Code>/)?.[1];
    return new Error(`The image store refused to ${what}: ${r.status}${code ? ` ${code}` : ""}`);
  }

  async put(key: string, body: Readable, size: number, contentType = "application/gzip") {
    if (!Number.isInteger(size) || size <= 0) throw new Error("The image store needs the object's size before it stores it");
    const r = await this.send("PUT", this.path(key), [], { stream: body, size, contentType });
    if (r.status < 200 || r.status >= 300) throw this.problem("store an object", r);
  }

  async head(key: string) {
    const r = await this.send("HEAD", this.path(key));
    if (r.status === 404) return null;
    if (r.status !== 200) throw this.problem("describe an object", r);
    const type = r.headers["content-type"];
    return { size: Number(r.headers["content-length"] ?? 0), ...(typeof type === "string" ? { content_type: type } : {}) };
  }

  // The object's bytes, up to `maxBytes` (an object larger than that is refused, not cut short). For checking what was
  // uploaded on Mynt's own server: its first bytes, its digest and a malware scan (document-store.ts).
  async read(key: string, maxBytes: number): Promise<Buffer> {
    const { amzDate, day } = this.stamp();
    const path = this.path(key);
    const payloadHash = sha256("");
    const headers: Record<string, string> = { host: this.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
    const s = this.signature("GET", path, [], headers, payloadHash, amzDate, day);
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.o.accessKeyId}/${s.scope}, SignedHeaders=${s.signedHeaders}, Signature=${s.signature}`;
    const make = this.base.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = make({ protocol: this.base.protocol, hostname: this.base.hostname.replace(/^\[|\]$/g, ""), port: this.base.port || undefined, method: "GET", path, headers }, (res) => {
        const chunks: Buffer[] = [];
        let n = 0;
        let over = false;
        res.on("data", (c: Buffer) => {
          if (over) return;
          n += c.length;
          if (n > maxBytes) {
            over = true;
            reject(new Error("The object is larger than allowed"));
            res.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          if (over) return;
          const body = Buffer.concat(chunks);
          if (res.statusCode !== 200) return reject(this.problem("read an object", { status: res.statusCode ?? 0, text: body.toString("utf8").slice(0, 4096) }));
          resolve(body);
        });
        res.on("error", (e) => (over ? undefined : reject(e)));
      });
      req.on("error", reject);
      req.setTimeout(5 * 60_000, () => req.destroy(new Error("the object store didn't answer in time")));
      req.end();
    });
  }

  async delete(key: string) {
    const r = await this.send("DELETE", this.path(key));
    if (r.status !== 204 && r.status !== 200 && r.status !== 404) throw this.problem("delete an object", r);
  }

  async list(prefix: string) {
    const out: StoredObject[] = [];
    let token: string | null = null;
    for (let page = 0; page < 1000; page++) {
      const query: [string, string][] = [["list-type", "2"], ["prefix", prefix]];
      if (token) query.push(["continuation-token", token]);
      const r = await this.send("GET", `/${this.o.bucket}`, query);
      if (r.status !== 200) throw this.problem("list its objects", r);
      for (const m of r.text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = m[1].match(/<Key>([^<]+)<\/Key>/)?.[1];
        if (!key) continue;
        const unescaped = key.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
        out.push({ key: unescaped, size: Number(m[1].match(/<Size>(\d+)<\/Size>/)?.[1] ?? 0), last_modified: m[1].match(/<LastModified>([^<]+)<\/LastModified>/)?.[1] ?? null });
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(r.text) ? (r.text.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1] ?? null) : null;
      if (!token) break;
    }
    return out;
  }

  // A presigned GET: the signature is in the address, covers this one object and method, and expires. Whoever holds
  // the address can read that object until then and can do nothing else; the access key never leaves Mynt's server.
  // `response`: headers the store answers with (S3's response-content-disposition and response-content-type), which
  // are signed with the rest, so a document opens under its own name and type.
  async downloadUrl(key: string, ttlSeconds: number, response: { disposition?: string; contentType?: string } = {}) {
    return this.presign("GET", key, ttlSeconds, [
      ...(response.disposition ? ([["response-content-disposition", response.disposition]] as [string, string][]) : []),
      ...(response.contentType ? ([["response-content-type", response.contentType]] as [string, string][]) : []),
    ]);
  }

  // A presigned PUT: whoever holds the address may store this one object (any bytes, any size) until it expires, and
  // nothing else. What arrived is checked on Mynt's server before anything relies on it (document-store.ts).
  async uploadUrl(key: string, ttlSeconds: number) {
    return this.presign("PUT", key, ttlSeconds, []);
  }

  private presign(method: "GET" | "PUT", key: string, ttlSeconds: number, extra: [string, string][]) {
    const { amzDate, day } = this.stamp();
    const path = this.path(key);
    const expires = Math.max(60, Math.min(MAX_URL_SECONDS, Math.round(ttlSeconds)));
    const query: [string, string][] = [
      ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
      ["X-Amz-Credential", `${this.o.accessKeyId}/${day}/${this.o.region}/s3/aws4_request`],
      ["X-Amz-Date", amzDate],
      ["X-Amz-Expires", String(expires)],
      ["X-Amz-SignedHeaders", "host"],
      ...extra,
    ];
    const s = this.signature(method, path, query, { host: this.host }, "UNSIGNED-PAYLOAD", amzDate, day);
    return `${this.base.protocol}//${this.host}${path}?${s.canonicalQuery}&X-Amz-Signature=${s.signature}`;
  }
}
