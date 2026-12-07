// The machines Mynt's agents run in (builds, the product desk, governance review, the connector, explorations and
// the mainnet gate), behind one interface so the provider can change and tests can provide a stand-in. Providers
// live in src/sandbox-providers/; sandboxesFromEnv there picks one.

export type SandboxState =
  | "init"
  | "provisioning"
  | "provisioned"
  | "cloning"
  | "ready"
  | "idle"
  | "running"
  | "archiving"
  | "archived"
  | "error"
  | "cancelled";

export interface SandboxCreateOptions {
  name: string;
  type?: string;
  ttlSeconds?: number;
  labels?: Record<string, string>;
  env?: Record<string, string>;
  snapshot?: string;
  maxRunSeconds?: number;
  idleDeleteSeconds?: number;
}

// A machine the host no longer has (deleted, expired, evicted): the host's own answer, told apart from a passing error.
export const sandboxGone = (e: unknown) => {
  const err = e as { status?: unknown; code?: unknown };
  return err?.status === 404 || err?.status === 410 || err?.code === "NOT_FOUND";
};

export interface SandboxHost {
  // `snapshot`: boot from a snapshot this host took earlier (see `snapshot`); hosts without snapshots ignore it.
  // A long-running machine (an app's workspace, app-workspaces.ts) has no `ttlSeconds`: Mynt pauses and deletes it
  // itself. `maxRunSeconds` (the host pauses it after running this long without a break) and `idleDeleteSeconds`
  // (the host deletes it once it has been paused or stopped this long) are the host's own backstops, should Mynt not
  // get to it; hosts without them ignore both.
  createSandbox(opts: SandboxCreateOptions): Promise<{ id: string; state: SandboxState }>;
  // Long-running machines, on hosts that can do it: `pause` keeps the machine's memory and disk and ends its compute
  // time, `resume` brings it back exactly as it was. Hosts without them have neither: an idle workspace is saved
  // in Mynt and its machine deleted instead, and rebuilt from that on the next message.
  pause?(id: string): Promise<void>;
  resume?(id: string): Promise<void>;
  // Pre-built environments, on hosts that can snapshot a machine (memory and disk) and boot new ones from it.
  snapshot?(id: string, opts: { slug: string; displayName?: string }): Promise<{ snapshotId: string }>;
  deleteSnapshot?(snapshotId: string): Promise<void>;
  // A fingerprint of the host's own first-boot setup, so a snapshot is rebuilt when that setup changes.
  readonly setupFingerprint?: string;
  getSandbox(id: string): Promise<{ id: string; state: SandboxState; error?: string | null }>;
  writeFile(id: string, path: string, content: string): Promise<void>;
  // Many files at once, when the host can do it faster than one by one.
  writeFiles?(id: string, files: Record<string, string>): Promise<void>;
  readFile(id: string, path: string): Promise<string | null>;
  host(id: string, port: number): Promise<{ url: string }>;
  // Machine time so far, priced. `runningOnly`: count only the time the machine ran (not time paused), where the host
  // reports it; otherwise, and on hosts that can't tell, the time since it was made (never under-counted).
  costDollars(id: string, opts?: { runningOnly?: boolean }): Promise<number>;
  stop(id: string): Promise<void>;
  // Runs a shell command; detached commands return a processId to poll.
  exec(id: string, command: string, opts?: { timeoutSeconds?: number; detached?: boolean }): Promise<{ processId?: number; exitCode: number | null; stdout: string; stderr: string }>;
  commandStatus(id: string, processId: number): Promise<{ running: boolean; exitCode: number | null }>;
  downloadUrl(id: string, path: string, ttlSeconds?: number): Promise<string>;
}
