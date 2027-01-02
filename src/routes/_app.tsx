// SPDX-License-Identifier: GPL-3.0-or-later

import { createFileRoute, Outlet, useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { EventsProvider } from "@/api/events-context";
import { requireSignedIn } from "@/auth/guard";
import { useMe } from "@/auth/session";
import { AppShell } from "@/components/app-shell";

/** Every signed-in page. Sends visitors to sign in, and a new install to the wizard. */
export const Route = createFileRoute("/_app")({
  beforeLoad: async ({ context, location }) => ({ me: await requireSignedIn(context.queryClient, location.href) }),
  component: SignedIn,
});

function SignedIn() {
  useFollowRights();
  return (
    <EventsProvider>
      <AppShell>
        <Outlet />
      </AppShell>
    </EventsProvider>
  );
}

/**
 * The routes' guards run on navigation only. When what the user may open changes under them
 * (the server ends the event stream then, and `/me` is read again), they run once more.
 */
function useFollowRights(): void {
  const router = useRouter();
  const { role, grants } = useMe().user;
  const rights = `${role} ${grants.may_add}`;
  const guarded = useRef(rights);
  useEffect(() => {
    if (guarded.current === rights) return;
    guarded.current = rights;
    void router.invalidate();
  }, [router, rights]);
}
