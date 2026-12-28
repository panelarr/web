// SPDX-License-Identifier: GPL-3.0-or-later

import { AlertCircle } from "lucide-react";
import { ApiError, errorMessage } from "@/api/errors";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useSecondsUntil } from "@/lib/use-seconds-until";

/** Waited when the server says it's busy without saying for how long. */
const DEFAULT_WAIT = 5;

/** Both ways a source says "not now"; they come with Retry-After. */
export function isBusy(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.code === "source_busy" || error.code === "rate_limited");
}

/**
 * A request to a source that failed, with Try again. A busy source is counted down first:
 * `at` is when it failed. `what` names what couldn't be loaded, where the page shows other
 * things of the same source that did load.
 */
export function SourceError({
  error,
  at,
  source,
  what,
  onRetry,
}: {
  error: unknown;
  at: number;
  source: string;
  what?: string;
  onRetry: () => void;
}) {
  const busy = isBusy(error);
  const wait = useSecondsUntil(busy ? at + (error.retryAfter ?? DEFAULT_WAIT) * 1000 : undefined);
  const reason = busy
    ? `${source} is busy`
    : error instanceof ApiError && error.code === "source_failed"
      ? `${source} didn't answer`
      : error instanceof ApiError
        ? error.title
        : "Something went wrong";
  const title = what ? `Couldn't load ${what}: ${reason}` : reason;
  const retry = what ? `Load ${what} again` : "Try again";
  // The alert holds only what stays the same: a screen reader would read it all out again at every
  // second counted. The button stands outside it, under a name without the count.
  return (
    <Alert variant="destructive" role="none">
      <AlertCircle aria-hidden />
      <div role="alert" className="col-start-2 grid grid-cols-1 gap-y-0.5">
        <AlertTitle className="col-start-1 line-clamp-none [overflow-wrap:anywhere]">{title}</AlertTitle>
        <AlertDescription className="col-start-1">
          <p className="[overflow-wrap:anywhere]">{errorMessage(error)}</p>
        </AlertDescription>
      </div>
      <Button
        variant="outline"
        size="sm"
        className="col-start-2 mt-2 h-auto min-h-8 justify-self-start py-1 whitespace-normal text-destructive/90"
        disabled={wait > 0}
        aria-label={what ? retry : `Try ${source} again`}
        onClick={onRetry}
      >
        {wait > 0 ? `${retry} in ${wait} s` : retry}
      </Button>
    </Alert>
  );
}
