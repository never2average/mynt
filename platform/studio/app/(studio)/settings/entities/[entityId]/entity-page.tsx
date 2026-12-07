"use client";

// The entity page's data: its overview (GET /api/entities/<id>), then the tab's own view loads what it shows.
import { useEffect, useState } from "react";

import { EntityPageView } from "@/components/entities-view";
import { Skeleton } from "@/components/ui/skeleton";
import { type EntityOverview, type EntityTab } from "@/lib/entities";

export function EntityPage({ entityId, initialTab }: { entityId: string; initialTab: EntityTab }) {
  const [tab, setTab] = useState<EntityTab>(initialTab);
  const [overview, setOverview] = useState<EntityOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    (async () => {
      const res = await fetch(`/api/entities/${encodeURIComponent(entityId)}`, { cache: "no-store" }).catch(() => null);
      if (res?.status === 401) return window.location.assign("/api/auth/login");
      const body = (await res?.json().catch(() => null)) as { overview?: EntityOverview; message?: string; supported?: boolean } | null;
      if (!live) return;
      if (res?.ok && body?.overview) setOverview(body.overview);
      else setError(body?.message ?? "Couldn't load the entity.");
    })();
    return () => {
      live = false;
    };
  }, [entityId]);
  const onTab = (t: EntityTab) => {
    setTab(t);
    window.history.replaceState(null, "", `/settings/entities/${encodeURIComponent(entityId)}${t === "documents" ? "" : `?tab=${t}`}`);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="@container/main flex min-h-0 w-full flex-1 flex-col gap-4 p-4 lg:gap-5 lg:p-6">
        {overview ? (
          <EntityPageView overview={overview} tab={tab} onTab={onTab} />
        ) : error ? (
          <p role="alert" className="py-6 text-sm text-muted-foreground">
            {error}
          </p>
        ) : (
          <Skeleton className="h-40 w-full" />
        )}
      </div>
    </div>
  );
}
