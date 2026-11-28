// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { BuildImagesTable, OnlineImagesTable } = await import("@/components/build-images");
const { PutOnlineView } = await import("@/components/hosting-control");
const { onlineFrom, releaseFrom, scanText, sbomText, sizeText, shortDigest } = await import("@/lib/build-release");
const { fromHostingStatus } = await import("@/lib/hosting");
const { SECURITY_CHECKS } = await import("@/lib/app-panel");
import type { HostingMeta } from "@/components/hosting-control";

// A build's images and what is online, as Mynt answers (get_build_release, hosting_status): read-only tables.
const API = "a".repeat(64);
const WEB = "b".repeat(64);
const RELEASE = {
  build_id: "2b0c6a52-0000-4000-8000-000000000000",
  state: "released",
  signed: true,
  signature_problems: [],
  key_id: "c".repeat(64),
  signed_at: "2026-11-28T10:20:00.000Z",
  provenance: { format: "in-toto Statement v1, SLSA provenance v1, DSSE envelope", slsa_build_level: 2, sha256: "d".repeat(64) },
  checked_with: { ok: true, detail: "verified", tool: "cosign", tool_version: "2.5.3" },
  images: [
    {
      service: "api",
      image_digest: `sha256:${API}`,
      archive_sha256: "1".repeat(64),
      archive_bytes: 187_695_104,
      stored: true,
      signed: true,
      scan: { critical: 0, high: 0, medium: 1, low: 4, fails_the_build: 0, no_fix_available: 0, publisher_compiled: 0, tool: "grype 0.121.3" },
      sbom: { format: "CycloneDX", components: 212, sha256: "2".repeat(64), kept: true },
    },
    {
      service: "web",
      image_digest: `sha256:${WEB}`,
      archive_sha256: "3".repeat(64),
      archive_bytes: null,
      stored: true,
      signed: true,
      scan: { critical: 0, high: 2, medium: 0, low: 0, fails_the_build: 0, no_fix_available: 1, publisher_compiled: 1, tool: "grype 0.121.3" },
      sbom: null,
    },
  ],
};

describe("a build's images", () => {
  it("is a table: image, digest, size, signed, scan and SBOM, with what Mynt didn't measure said so", () => {
    const release = releaseFrom(RELEASE);
    const html = renderToStaticMarkup(<BuildImagesTable release={release} />);
    for (const column of ["Image", "Digest", "Size", "Signed", "Scan", "SBOM"]) expect(html).toContain(`>${column}</th>`);
    expect(html).toContain('data-release-state="released"');
    expect(html).toContain("Signed and released");
    expect(html).toContain("Build 2b0c6a52, release key cccccccccccc, SLSA Build L2 provenance, checked with cosign 2.5.3");
    // Each image: its short digest (the whole of it on hover), its archive's size, and its scan in a few words.
    expect(html).toContain(`title="sha256:${API}"`);
    expect(html).toContain(">aaaaaaaaaaaa</code>");
    expect(html).toContain("179.0 MB");
    expect(html).toContain("0 critical, 0 high");
    expect(html).toContain("CycloneDX, 212 components");
    // A size Mynt didn't send is "Not measured", never 0; an image with no SBOM says None.
    const web = html.slice(html.indexOf('data-release-image="web"'));
    expect(web).toContain("Not measured");
    expect(web).not.toMatch(/>0(\.0)? (MB|KB)</);
    expect(web).toContain("0 critical, 2 high (2 with no fix the build can make)");
    expect(web).toContain(">None</td>");
    // Read-only: nothing to press.
    expect(html).not.toContain("<button");
  });

  it("says when Mynt's signature doesn't verify, when the images were removed, and when there is no release, in Mynt's words", () => {
    const bad = releaseFrom({ ...RELEASE, signed: false, signature_problems: ["its provenance doesn't name api's archive"], images: RELEASE.images.map((i) => ({ ...i, signed: false })) });
    const html = renderToStaticMarkup(<BuildImagesTable release={bad} />);
    expect(html).toContain("Mynt&#x27;s signature doesn&#x27;t verify: its provenance doesn&#x27;t name api&#x27;s archive.");
    expect(html).toContain("Not verified");
    expect(html).not.toContain(">Signed</span>");
    const removed = renderToStaticMarkup(<BuildImagesTable release={releaseFrom({ ...RELEASE, state: "removed", removed_reason: "its build ended blocked" })} />);
    expect(removed).toContain("Images removed");
    expect(removed).toContain("no longer in Mynt&#x27;s image store (its build ended blocked). Their record and signatures stay.");
    const none = releaseFrom({ build_id: RELEASE.build_id, release: null, reason: "This Mynt has no image store, so it keeps no images: hosting builds each app on its own machine from the verified commit" });
    expect(none).toEqual({ available: false, reason: "This Mynt has no image store, so it keeps no images: hosting builds each app on its own machine from the verified commit" });
    expect(renderToStaticMarkup(<BuildImagesTable release={none} />)).toContain("data-no-release");
    expect(releaseFrom(null)).toEqual({ available: false, reason: "Mynt didn't answer with this build's release." });
    expect(renderToStaticMarkup(<BuildImagesTable release={releaseFrom({ ...RELEASE, images: [] })} />)).toContain("This build ships no container image.");
  });

  it("reads only what is a digest, and words figures plainly", () => {
    const r = releaseFrom({ ...RELEASE, images: [{ ...RELEASE.images[0], image_digest: "javascript:alert(1)", archive_sha256: "nope" }] });
    expect(r.available && [r.images[0].imageDigest, r.images[0].archiveSha256]).toEqual([null, null]);
    expect(shortDigest(`sha256:${API}`)).toBe("aaaaaaaaaaaa");
    expect([sizeText(null), sizeText(2048), sizeText(5 * 1048576)]).toEqual(["Not measured", "2 KB", "5.0 MB"]);
    expect(scanText(null)).toBe("Not scanned");
    expect(scanText({ critical: 1, high: 0, medium: 0, low: 0, failsTheBuild: 1, noFixAvailable: 0, publisherCompiled: 0, tool: null })).toBe("1 critical, 0 high (1 the build must fix)");
    expect(sbomText({ components: null, sha256: null, kept: false })).toBe("CycloneDX, components not measured (not kept)");
    // The signed-images check is one of the build checks Security & risk shows.
    expect(SECURITY_CHECKS).toContain("signed_images");
  });
});

describe("what is online", () => {
  const status = (online: unknown) => ({
    tenant: { status: "running" },
    apps: [{ app_id: "a1", status: "running", build_id: "b2", commit_sha: "abcdef1234567890", url: "https://cards.example.test", online }],
  });
  const fromStore = {
    from: "image_store",
    build_id: "b2",
    signature_verified_on_machine_at: "2026-11-28T11:00:00.000Z",
    images: [
      { service: "api", image_digest: `sha256:${API}`, archive_sha256: "1".repeat(64), archive_bytes: 187_695_104, loaded_image_id: `sha256:${API}` },
      { service: "web", image_digest: `sha256:${WEB}`, archive_sha256: "3".repeat(64), archive_bytes: 52_428_800, loaded_image_id: null },
    ],
  };

  it("hosting_status's online becomes the app's release: each image by digest, and when its machine checked Mynt's signature", () => {
    const hosting = fromHostingStatus(status(fromStore), "a1");
    expect(hosting["app"].release?.from).toBe("image_store");
    expect(hosting["app"].release?.images.map((i) => [i.service, i.imageDigest, i.archiveBytes])).toEqual([["api", `sha256:${API}`, 187_695_104], ["web", `sha256:${WEB}`, 52_428_800]]);
    const html = renderToStaticMarkup(<OnlineImagesTable online={hosting["app"].release!} />);
    expect(html).toContain("From Mynt&#x27;s image store. The app&#x27;s machine checked Mynt&#x27;s signature and each image&#x27;s digest on 2026-11-28 before starting them.");
    for (const column of ["Image", "Digest", "Archive sha256", "Size"]) expect(html).toContain(`>${column}</th>`);
    expect(html).toContain(">bbbbbbbbbbbb</code>");
    expect(html).toContain("50.0 MB");
    // A Mynt that doesn't say what is online adds nothing; nothing online has no release.
    expect("release" in fromHostingStatus(status(undefined), "a1").app).toBe(false);
    expect("release" in fromHostingStatus({ tenant: { status: "running" }, apps: [] }, "a1").app).toBe(false);
    expect(onlineFrom({ from: "somewhere" })).toBeNull();
  });

  it("an app built on its machine says so, with no digests to show; one still deploying says the machine hasn't reported yet", () => {
    const built = onlineFrom({ from: "built_on_machine", commit_sha: "abcdef1", images: [] })!;
    const html = renderToStaticMarkup(<OnlineImagesTable online={built} />);
    expect(html).toContain("Built on the app&#x27;s machine from the verified commit.");
    expect(html).not.toContain("<table");
    const deploying = onlineFrom({ ...fromStore, signature_verified_on_machine_at: null })!;
    expect(renderToStaticMarkup(<OnlineImagesTable online={deploying} />)).toContain("hasn&#x27;t reported checking Mynt&#x27;s signature yet");
  });

  it("the Put online sheet shows what is online once the app runs, and says the machine builds nothing", () => {
    type Supported = Extract<HostingMeta, { supported: true }>;
    const build = { id: "b2", goal: "A savings goal tracker", repository: "octo/cards", commitSha: "abcdef1234567890", branch: "mynt/b2", finishedAt: "2026-11-20T10:00:00Z" };
    const meta: Supported = { supported: true, app: { id: "a1", name: "Cards", workspaceId: "w1" }, role: "owner", canTurnOn: true, hosting: fromHostingStatus(status(fromStore), "a1"), build, repository: null, repositories: null, canChooseRepository: false };
    const html = renderToStaticMarkup(<PutOnlineView meta={meta} onPutOnline={() => undefined} onChooseRepository={() => undefined} />);
    expect(html).toContain("data-what-is-online");
    expect(html).toContain('data-online-image="api"');
    expect(html).toContain("The app&#x27;s own machine builds nothing: it checks Mynt&#x27;s signature and each image&#x27;s digest before it starts them");
    const offline = renderToStaticMarkup(<PutOnlineView meta={{ ...meta, hosting: { on: true, status: "running", app: { state: "not_online", url: null, buildId: null, commitSha: null, error: null } } }} onPutOnline={() => undefined} onChooseRepository={() => undefined} />);
    expect(offline).not.toContain("data-what-is-online");
  });
});
