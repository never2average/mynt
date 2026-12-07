import type { Metadata } from "next";
import { entityTabOf } from "@/lib/entities";
import { EntityPage } from "./entity-page";

export const metadata: Metadata = { title: "Entity" };

// A legal entity the workspace acts for (/settings/entities/<id>?tab=documents|secretarial|licences|members): its
// metadata card and four tabs. Mynt shows it only to someone who may see it.
export default async function Page({ params, searchParams }: { params: Promise<{ entityId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { entityId } = await params;
  const { tab } = await searchParams;
  return <EntityPage entityId={entityId} initialTab={entityTabOf(Array.isArray(tab) ? tab[0] : tab)} />;
}
