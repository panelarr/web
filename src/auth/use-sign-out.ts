// SPDX-License-Identifier: GPL-3.0-or-later

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { createElement, useState } from "react";
import { $api } from "@/api/client";
import { SignOutQuestion } from "./sign-out-question";
import { browser, isWebUrl } from "./sso";

/**
 * Signs out, forgets everything cached, and goes to the sign-in page (even if the session was
 * already gone). After single sign-on with provider logout, the server answers where to finish
 * signing out instead: the identity provider, which sends the browser back to the sign-in page.
 * Forgetting everything includes unsaved answers to imports, so it asks first: render
 * `question`.
 */
export function useSignOut() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const logout = $api.useMutation("post", "/auth/logout", {
    onSettled: async (data) => {
      queryClient.clear();
      if (data?.redirect_to && isWebUrl(data.redirect_to)) {
        browser.assign(data.redirect_to);
        return;
      }
      await navigate({ to: "/login", replace: true });
    },
  });
  const [unsaved, setUnsaved] = useState(0);
  const signOut = () => {
    // The stores of features/imports, by their key: the app shell doesn't load that code.
    const stores = queryClient.getQueriesData<{ unsaved(): number }>({ queryKey: ["import-answers"] });
    const count = stores.reduce((n, [, store]) => n + (store?.unsaved() ?? 0), 0);
    if (count > 0) setUnsaved(count);
    else logout.mutate({});
  };
  const question = createElement(SignOutQuestion, {
    unsaved,
    onStay: () => setUnsaved(0),
    onSignOut: () => {
      setUnsaved(0);
      logout.mutate({});
    },
  });
  return { signOut, pending: logout.isPending, question };
}
