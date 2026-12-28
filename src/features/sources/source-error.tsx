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
 * `at` is when it failed.
 */
export function SourceError({
  error,
  at,
  source,
  onRetry,
}: {
  error: unknown;
  at: number;
  source: string;
  onRetry: () => void;
}) {
  const busy = isBusy(error);
  const wait = useSecondsUntil(busy ? at + (error.retryAfter ?? DEFAULT_WAIT) * 1000 : undefined);
  const title = busy
    ? `${source} is busy`
    : error instanceof ApiError && error.code === "source_failed"
      ? `${source} didn't answer`
      : error instanceof ApiError
        ? error.title
        : "Something went wrong";
  return (
    <Alert variant="destructive">
      <AlertCircle aria-hidden />
      <AlertTitle className="[overflow-wrap:anywhere]">{title}</AlertTitle>
      <AlertDescription>
        <p className="[overflow-wrap:anywhere]">{errorMessage(error)}</p>
        <Button
          variant="outline"
          size="sm"
          className="mt-2"
          disabled={wait > 0}
          aria-label={`Try ${source} again${wait > 0 ? ` in ${wait} seconds` : ""}`}
          onClick={onRetry}
        >
          {wait > 0 ? `Try again in ${wait} s` : "Try again"}
        </Button>
      </AlertDescription>
    </Alert>
  );
}
