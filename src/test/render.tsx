// SPDX-License-Identifier: GPL-3.0-or-later

import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, type RouterHistory, RouterProvider } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { createQueryClient } from "@/api/query-client";
import { createAuthErrorHandler } from "@/auth/auth-errors";
import { createAppRouter } from "@/router";

/**
 * Renders the whole app at `path`, against the mock server. With the history of an app rendered
 * before, it is that tab reloaded.
 */
export async function renderApp(path = "/", history?: RouterHistory) {
  let router: ReturnType<typeof createAppRouter> | undefined;
  const queryClient = createQueryClient({
    onError: createAuthErrorHandler(
      () => router,
      () => queryClient,
    ),
  });
  queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
  router = createAppRouter(queryClient, history ?? createMemoryHistory({ initialEntries: [path] }));
  const result = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await router.load();
  return { ...result, router, queryClient };
}
