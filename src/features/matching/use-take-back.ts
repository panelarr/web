// SPDX-License-Identifier: GPL-3.0-or-later

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/api/client";
import { readEntryState, readWork, refreshMatching, refusal, unanswered } from "./entry";

/**
 * Takes a match back, or withdraws (or declines) one that waits. The server does either with
 * the same call, so it is read first: what was to be withdrawn may have been done meanwhile,
 * and must not be taken back by accident.
 */
export function useTakeBack(workId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (ask: { waitingFor: string; done: string } | { force: boolean; done: string }) => {
      if ("waitingFor" in ask) {
        const { waiting } = await readEntryState(workId);
        if (waiting?.state !== "waiting" || waiting.entry?.id !== ask.waitingFor) {
          return "That changed meanwhile: nothing was done.";
        }
      }
      try {
        await api.DELETE("/works/{work_id}/entry", {
          params: { path: { work_id: workId }, query: "force" in ask && ask.force ? { force: true } : {} },
        });
      } catch (error) {
        // A lost reply doesn't say whether it was done: the server is asked what it has.
        if (!unanswered(error)) throw error;
        const done = "waitingFor" in ask ? !(await readEntryState(workId)).waiting : (await readWork(workId)).unmatched;
        if (!done) throw error;
      }
      return undefined;
    },
    onSuccess: (changed, { done }) => (changed ? toast.info(changed) : toast.success(done)),
    onError: (error) => toast.error(refusal(error)),
    onSettled: () => void refreshMatching(queryClient),
  });
}
