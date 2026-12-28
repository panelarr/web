// SPDX-License-Identifier: GPL-3.0-or-later

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ApiError, errorMessage } from "@/api/errors";
import { ErrorAlert } from "@/components/states";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { importsQuery, isRunning } from "./imports";

/** Why a run over an import (matching, applying, asking sources) didn't start. */
export function StartError({ error, title }: { error: unknown; title: string }) {
  const imports = useQuery(importsQuery());
  const running = imports.data?.imports.find((i) => isRunning(i.state));
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === "import_running") {
    return (
      <Alert>
        <AlertTitle>Another import is running</AlertTitle>
        <AlertDescription>
          <p>One import at a time: wait for it to finish or cancel it, then start this one.</p>
          {running ? (
            <Link
              to="/settings/imports/$importId"
              params={{ importId: running.id }}
              className="mt-1 font-medium text-foreground underline underline-offset-4"
            >
              Open the running import
            </Link>
          ) : null}
        </AlertDescription>
      </Alert>
    );
  }
  if (code === "import_changed") {
    return (
      <Alert>
        <AlertTitle>The import changed</AlertTitle>
        <AlertDescription>Nothing was applied. Look at what it holds now, then try again.</AlertDescription>
      </Alert>
    );
  }
  if (code === "import_state") {
    return (
      <Alert variant="destructive">
        <AlertTitle>This import can't be applied</AlertTitle>
        <AlertDescription className="[overflow-wrap:anywhere]">{errorMessage(error)}</AlertDescription>
      </Alert>
    );
  }
  return <ErrorAlert error={error} title={title} />;
}
