// SPDX-License-Identifier: GPL-3.0-or-later

// Conditions on the works of a library (`expression`). Only the server works them out: the app
// asks which works one is true for, and never reads it itself.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "@/api/client";
import { ApiError } from "@/api/errors";
import { shouldRetry } from "@/api/query-client";

/** The longest expression the server takes, in characters. */
export const MAX_EXPRESSION = 500;
/** How long typing pauses before the text is tried. */
export const TYPING_PAUSE_MS = 500;
/** How often a busy server is asked again. */
const BUSY_TRIES = 5;

/** What's wrong with an expression: a sentence, and the character it is about (from 1). */
export interface ExpressionProblem {
  message: string;
  position?: number | undefined;
}

/** What the server said is wrong with an expression it refused; undefined for any other failure. */
export function expressionProblem(error: unknown): ExpressionProblem | undefined {
  if (!(error instanceof ApiError) || error.status !== 400) return undefined;
  const field = error.fieldErrors.find((e) => e.field.endsWith("expression"));
  return field ? { message: field.message, position: field.position } : { message: error.detail ?? error.title };
}

/** A server from before expressions has no such address. */
export const isUnsupported = (error: unknown) =>
  error instanceof ApiError && (error.status === 404 || error.status === 405);

async function matching(expression: string, signal: AbortSignal): Promise<string[]> {
  const { data } = await api.POST("/library/matches", { body: { expression }, signal });
  return data?.work_ids ?? [];
}

/**
 * The IDs of the works in the user's library that an expression is true for. The key starts
 * like the library's, so whatever makes the library stale asks this again too. The request
 * is cancelled when nothing waits for it any more.
 */
export function useMatches(expression: string | undefined) {
  return useQuery({
    queryKey: ["library-index", { matches: expression }],
    queryFn: ({ signal }) => matching(expression ?? "", signal),
    enabled: Boolean(expression),
    staleTime: 60_000,
    // The server works on one request of a person at a time: wait as long as it says.
    retry: (count, error) =>
      error instanceof ApiError && error.status === 429 ? count < BUSY_TRIES : shouldRetry(count, error),
    retryDelay: (count, error) =>
      error instanceof ApiError && error.retryAfter !== undefined
        ? error.retryAfter * 1000
        : Math.min(1000 * 2 ** count, 30_000),
  });
}

/**
 * Whether the server knows expressions (undefined until known): an empty one is refused by a
 * server that does, without looking at any work.
 */
export function useExpressionSupport(enabled: boolean): boolean | undefined {
  return useQuery({
    queryKey: ["expression-support"],
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ signal }) => {
      try {
        await matching("", signal);
        return true;
      } catch (error) {
        if (isUnsupported(error)) return false;
        if (error instanceof ApiError && (error.status === 400 || error.status === 429)) return true;
        throw error;
      }
    },
  }).data;
}

/** What is known of a typed expression. */
export type ExpressionCheck =
  | { state: "empty" }
  | { state: "checking" }
  | { state: "ok"; count: number }
  | { state: "invalid"; problem: ExpressionProblem }
  | { state: "failed"; error: unknown; retry: () => void };

/** Tries a typed expression once typing pauses. With `enabled` off nothing is asked. */
export function useExpressionCheck(text: string, enabled = true): ExpressionCheck {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    if (text === settled) return;
    const timer = setTimeout(() => setSettled(text), TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [text, settled]);
  const length = [...text].length;
  const askable = (value: string) => value.trim() !== "" && [...value].length <= MAX_EXPRESSION;
  const query = useMatches(enabled && askable(settled) ? settled : undefined);
  if (text.trim() === "") return { state: "empty" };
  if (length > MAX_EXPRESSION) {
    const message = `A condition can be ${MAX_EXPRESSION} characters long; this one is ${length}.`;
    return { state: "invalid", problem: { message, position: MAX_EXPRESSION + 1 } };
  }
  if (text !== settled) return { state: "checking" };
  const problem = expressionProblem(query.error);
  if (problem) return { state: "invalid", problem };
  if (query.data) return { state: "ok", count: query.data.length };
  if (query.error && !query.isFetching) {
    return { state: "failed", error: query.error, retry: () => void query.refetch() };
  }
  return { state: "checking" };
}

/** Usual wishes, to start from. */
export const EXAMPLES: ReadonlyArray<{ label: string; expression: string }> = [
  { label: "Leave out what I'm caught up with", expression: "!(unread == 0 && started)" },
  { label: "Something unread that I have started", expression: "started && unread > 0" },
  {
    label: "Leave out what is finished and has nothing new",
    expression: '!(status == "completed" && unread == 0)',
  },
  {
    label: "Not finished, and nothing new for me",
    expression: '!(status in ["completed", "cancelled"]) && unread == 0',
  },
  { label: "Started, but not read for two months", expression: "started && unread > 0 && !read_within(60)" },
  { label: "Added in the last 30 days and not begun", expression: "!started && added_within(30)" },
  { label: "New chapters in the last 7 days", expression: "updated_within(7)" },
];

/** What an expression can ask about, as docs/expressions.md has it. */
export const VALUES: ReadonlyArray<readonly [string, string]> = [
  ["unread", "Chapters not finished"],
  ["chapters", "Chapters a source lists"],
  ["new_chapters", "Chapters that came since you last looked"],
  ["downloaded", "Chapters with a file on the server"],
  ["bookmarks", "Bookmarks"],
  ["started", "A chapter was opened or marked read"],
  ["auto_download", "New chapters download by themselves"],
  ["read_within(30)", "Read in the last 30 days"],
  ["updated_within(7)", "A chapter appeared in the last 7 days"],
  ["released_within(30)", "The newest chapter came out in the last 30 days"],
  ["added_within(90)", "Added to the library in the last 90 days"],
  ["title", 'Text; lower(title) contains "tower" ignores case'],
  ["type", '"manga", "manhwa", "manhua", …'],
  ["status", '"releasing", "completed", "hiatus", "cancelled", …'],
  ["content_rating", '"safe", "suggestive", "erotic", "pornographic", "unknown"'],
  ["year", "Year of publication; 0 when not known"],
  ["attached_sources", "How many sources it has"],
];
