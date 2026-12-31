// SPDX-License-Identifier: GPL-3.0-or-later

import { createFileRoute } from "@tanstack/react-router";
import { $api } from "@/api/client";
import { ErrorAlert, Loading, PageHeader } from "@/components/states";
import { ScheduleForm } from "@/features/updates/schedule-form";

export const Route = createFileRoute("/_app/admin/schedule")({
  component: SchedulePage,
});

/** How often the library is checked for new chapters. `/admin/updates` is for extensions. */
function SchedulePage() {
  // Another admin may have changed them: read again on coming back.
  const settings = $api.useQuery(
    "get",
    "/system/updates/settings",
    {},
    { refetchOnMount: "always", refetchOnWindowFocus: "always" },
  );
  return (
    <>
      <PageHeader
        title="Library updates"
        description="When Panelarr looks for new chapters by itself, and in which series."
      />
      {settings.error ? <ErrorAlert error={settings.error} onRetry={() => void settings.refetch()} /> : null}
      {settings.data ? <ScheduleForm saved={settings.data} /> : settings.isPending ? <Loading /> : null}
    </>
  );
}
