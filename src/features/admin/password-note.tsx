// SPDX-License-Identifier: GPL-3.0-or-later

import { useQuery } from "@tanstack/react-query";
import { authMethodsQuery } from "@/auth/sso";

/**
 * Said next to an action on somebody who isn't an admin, while password sign-in is for admins
 * only, so nobody expects a password to let that person in. Nothing otherwise.
 */
export function AdminsOnlyPasswordNote({ children }: { children: string }) {
  // /auth/methods answers at once; /system/auth also asks the identity provider, which can be slow.
  const methods = useQuery(authMethodsQuery());
  if (methods.data?.password !== "admins") return null;
  return <p className="text-xs text-muted-foreground">{children}</p>;
}
