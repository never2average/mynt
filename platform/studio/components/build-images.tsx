// The container images of a build's release, and the images online for an app: read-only tables. A build's page and
// an app's Security & risk tab show the first (image, digest, size, signed, scan, SBOM); the Put online sheet shows
// the second (which digests run now). Nothing here changes anything, and what Mynt didn't measure reads
// "Not measured", never 0. Server-renderable, so the tests render them without a browser.
import { StatusDot } from "@/components/promotion-view"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  onlineSourceText,
  RELEASE_STATE_TEXT,
  RELEASE_STATE_TONE,
  sbomText,
  scanText,
  scanTone,
  shortDigest,
  sizeText,
  type BuildRelease,
  type NoRelease,
  type OnlineRelease,
} from "@/lib/build-release"

function Digest({ value }: { value: string | null }) {
  if (!value) return <span className="text-muted-foreground">Not recorded</span>
  return (
    <code className="text-xs" title={value}>
      {shortDigest(value)}
    </code>
  )
}

/** A build's images: one row each. `release` unavailable: why, in Mynt's words. */
export function BuildImagesTable({ release }: { release: BuildRelease | NoRelease }) {
  if (!release.available)
    return (
      <p className="text-sm text-muted-foreground" data-no-release>
        {release.reason}
      </p>
    )
  return (
    <div className="flex flex-col gap-2" data-build-release={release.buildId} data-release-state={release.state}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <StatusDot tone={release.signed ? RELEASE_STATE_TONE[release.state] : release.state === "not_kept" || release.state === "removed" ? "gray" : "red"} label={RELEASE_STATE_TEXT[release.state]} />
        <span className="text-xs text-muted-foreground" data-release-facts>
          Build {release.buildId.slice(0, 8)}
          {release.keyId ? `, release key ${release.keyId.slice(0, 12)}` : ""}
          {release.slsaBuildLevel !== null ? `, SLSA Build L${release.slsaBuildLevel} provenance` : ""}
          {release.checkedWith ? `, checked with ${release.checkedWith}` : ""}
        </span>
      </div>
      {release.problems.length > 0 && (
        <p role="alert" className="text-sm text-destructive" data-release-problems>
          Mynt&apos;s signature doesn&apos;t verify: {release.problems.join("; ")}.
        </p>
      )}
      {release.state === "removed" && (
        <p className="text-xs text-muted-foreground" data-release-removed>
          The images are no longer in Mynt&apos;s image store{release.removedReason ? ` (${release.removedReason})` : ""}. Their record and signatures stay.
        </p>
      )}
      {release.images.length ? (
        <div className="min-w-0 overflow-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Image</TableHead>
                <TableHead>Digest</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>Signed</TableHead>
                <TableHead>Scan</TableHead>
                <TableHead>SBOM</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {release.images.map((i) => (
                <TableRow key={i.service} data-release-image={i.service}>
                  <TableCell className="font-medium">{i.service}</TableCell>
                  <TableCell>
                    <Digest value={i.imageDigest} />
                  </TableCell>
                  <TableCell className="text-xs">{sizeText(i.archiveBytes)}</TableCell>
                  <TableCell>
                    <StatusDot tone={i.signed ? "green" : i.archiveSha256 ? "red" : "gray"} label={i.signed ? "Signed" : i.archiveSha256 ? "Not verified" : "Not signed"} />
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    <StatusDot tone={scanTone(i.scan)} label={scanText(i.scan)} />
                  </TableCell>
                  <TableCell className="whitespace-normal text-xs">{sbomText(i.sbom)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground" data-no-images>
          This build ships no container image.
        </p>
      )}
    </div>
  )
}

/** What is online for an app, by digest. */
export function OnlineImagesTable({ online }: { online: OnlineRelease }) {
  return (
    <div className="flex flex-col gap-2" data-online-release={online.from}>
      <p className="text-xs text-muted-foreground" data-online-source>
        {onlineSourceText(online)}
      </p>
      {online.images.length > 0 && (
        <div className="min-w-0 overflow-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Image</TableHead>
                <TableHead>Digest</TableHead>
                <TableHead>Archive sha256</TableHead>
                <TableHead>Size</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {online.images.map((i) => (
                <TableRow key={i.service} data-online-image={i.service}>
                  <TableCell className="font-medium">{i.service}</TableCell>
                  <TableCell>
                    <Digest value={i.imageDigest} />
                  </TableCell>
                  <TableCell>
                    <Digest value={i.archiveSha256} />
                  </TableCell>
                  <TableCell className="text-xs">{sizeText(i.archiveBytes)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}
