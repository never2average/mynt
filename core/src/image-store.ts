// Where Mynt keeps the container images it verified, so that hosting runs those exact bytes instead of building
// them again. Behind one interface, like SandboxHost and ConfidentialHost, so the store can change and tests use a
// stand-in. Adapters live in src/image-stores/; imageStoreFromEnv picks one. Provider names appear only there.
//
// What is stored is an image archive (the output of `docker save`, gzipped), named by the sha256 of its own bytes:
// `images/sha256/<hex>.tar.gz`. A name is therefore a digest, the same archive is never stored twice, and whoever
// fetches one can check it against its name. Mynt's server streams each archive from the verification sandbox into
// the store and hashes it on the way (build-releases.ts), so the digest on record is Mynt's own, taken outside the
// sandbox. A machine that runs an app never holds a credential for the store: Mynt mints it a link to one object,
// read-only, that stops working within minutes (downloadUrl).
import type { Readable } from "node:stream";
import { operationalSetting } from "./platform-settings.js";
import { platformSecret } from "./platform-keys.js";
import { ObjectStorageImageStore } from "./image-stores/object-storage.js";

export interface StoredObject {
  key: string;
  size: number;
  last_modified: string | null;
}

export interface ImageStore {
  readonly kind: string;
  // The host a machine fetches from: the only address added to its egress allowlist, and only while it deploys.
  readonly host: string;
  // Stores `size` bytes read from `body` under `key`, replacing what was there. Throws unless the store confirmed it.
  put(key: string, body: Readable, size: number, contentType?: string): Promise<void>;
  // The object's size, or null when there is none.
  head(key: string): Promise<{ size: number } | null>;
  // A link that reads this one object and nothing else, for `ttlSeconds` (at most an hour).
  downloadUrl(key: string, ttlSeconds: number): Promise<string>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<StoredObject[]>;
}

export const IMAGE_PREFIX = "images/sha256/";
export const imageKey = (sha256: string) => `${IMAGE_PREFIX}${sha256}.tar.gz`;
// A build's other release files (each image's SBOM), under the build's own prefix.
export const buildPrefix = (buildId: string) => `builds/${buildId}/`;
export const sbomKey = (buildId: string, name: string) => `${buildPrefix(buildId)}${name}.cdx.json`;

// The most one image archive may be (IMAGE_MAX_MB, default 2048 MB): over it, the build's image stage fails with the
// size, before anything is stored. One PUT takes at most 5 GB on every S3-compatible store, so the setting stops there.
export const imageMaxBytes = (env: NodeJS.ProcessEnv = process.env) => {
  const mb = Number(operationalSetting("IMAGE_MAX_MB", env) ?? 2048);
  return (Number.isFinite(mb) && mb >= 16 ? Math.min(mb, 5000) : 2048) * 1024 * 1024;
};
// How long a verified build's images are kept when nothing runs them (IMAGE_KEEP_DAYS, default 14).
export const imageKeepDays = (env: NodeJS.ProcessEnv = process.env) => {
  const d = Number(operationalSetting("IMAGE_KEEP_DAYS", env) ?? 14);
  return Number.isFinite(d) && d >= 1 ? d : 14;
};

export const IMAGE_STORE_SETTINGS = ["IMAGE_STORE_ENDPOINT", "IMAGE_STORE_BUCKET"] as const;
export const IMAGE_STORE_KEYS = ["IMAGE_STORE_ACCESS_KEY_ID", "IMAGE_STORE_SECRET_ACCESS_KEY"] as const;

/** What is missing for the image store to work, by name (settings first, then keys); empty when it is configured. */
export function imageStoreMissing(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...IMAGE_STORE_SETTINGS.filter((k) => !(operationalSetting(k, env) ?? "").trim()), ...IMAGE_STORE_KEYS.filter((k) => !platformSecret(k, env))];
}

/**
 * The image store this server is set up with, or null when it has none (then Mynt verifies builds as before and
 * hosting builds on the app's machine, and every record says so). Read each time it is used, so an admin's change
 * applies to the next build without a restart. A half-configured store is null too: imageStoreMissing names the rest.
 */
export function imageStoreFromEnv(env: NodeJS.ProcessEnv = process.env): ImageStore | null {
  if (imageStoreMissing(env).length) return null;
  return new ObjectStorageImageStore({
    endpoint: operationalSetting("IMAGE_STORE_ENDPOINT", env)!.trim(),
    bucket: operationalSetting("IMAGE_STORE_BUCKET", env)!.trim(),
    region: (operationalSetting("IMAGE_STORE_REGION", env) ?? "").trim() || "us-east-1",
    accessKeyId: platformSecret("IMAGE_STORE_ACCESS_KEY_ID", env)!,
    secretAccessKey: platformSecret("IMAGE_STORE_SECRET_ACCESS_KEY", env)!,
  });
}
