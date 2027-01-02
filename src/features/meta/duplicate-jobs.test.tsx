// SPDX-License-Identifier: GPL-3.0-or-later

import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POLL } from "@/features/jobs/use-jobs";
import { db } from "@/mocks/db";
import { finishRun, startRun, tickJobs } from "@/mocks/jobs";
import { problem } from "@/mocks/op";
import { renderApp } from "@/test/render";
import { server } from "@/test/server";

const saved = { ...POLL };
beforeAll(() => {
  POLL.runMs = 50;
  POLL.listMs = 50;
});
afterAll(() => {
  Object.assign(POLL, saved);
});

const tab = "/admin/metadata?tab=duplicates";
const metaJob = (id: string) => {
  const job = db().metaJobs.jobs.find((j) => j.id === id);
  if (!job) throw new Error(`no job ${id}`);
  return job;
};
const newest = () => {
  const found = db().metaJobs.runs[0];
  if (!found) throw new Error("no run");
  return found;
};
const refreshes = () => db().runs.filter((r) => r.summary.job_id === "works.refresh");
const finish = () => {
  while (tickJobs(db()));
};
/** Waits until the newest run is the one asked for, and returns it. */
const started = async (dryRun: "true" | "false") => {
  await waitFor(() => expect(newest().params.dry_run).toBe(dryRun));
  await waitFor(() => expect(newest().summary.status).toBe("running"));
  return newest();
};
const openMerge = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Merge rated pairs…" }));
  return screen.findByRole("dialog", { name: "Merge rated pairs" });
};
const check = async (dialog: HTMLElement) => {
  await userEvent.click(within(dialog).getByRole("button", { name: "Check" }));
  await started("true");
  finish();
};
const mergeButton = (dialog: HTMLElement) => within(dialog).getByRole("button", { name: /^Merge (\d+ )?entr/ });
const percentField = (dialog: HTMLElement) => within(dialog).getByRole("spinbutton", { name: "At least X % sure" });

/** Every run of a metadata job asked for, whether or not it started one. */
const posts: string[] = [];
server.events.on("request:start", ({ request }) => {
  const job = /\/system\/meta\/jobs\/([^/]+)\/run$/.exec(new URL(request.url).pathname)?.[1];
  if (job && request.method === "POST") posts.push(job);
});
/** Two clicks before the page can draw anything between them. */
const twice = (button: HTMLElement) =>
  act(async () => {
    button.click();
    button.click();
  });
/** Another pair the model now rates the same work. */
const rateOneMore = () => {
  const pair = db().duplicates.find((p) => p.id === 2);
  if (!pair) throw new Error("no pair 2");
  pair.status = "open";
  pair.signals.same_provider = false;
  pair.verdict = {
    judge: "model",
    model: "example-model-small",
    same: 0.99,
    choice: "same_work",
    probabilities: { same_work: 0.99 },
  };
};
const mergeRun = (params: Record<string, string>) =>
  startRun(db().metaJobs, metaJob("merge_duplicates"), params, "manual");
const realRuns = () => db().metaJobs.runs.filter((r) => r.params.dry_run === "false");
const worksJob = () => {
  const works = db().jobs.find((j) => j.id === "works.refresh");
  if (!works) throw new Error("no works.refresh");
  return works;
};
const readyToMerge = async () => {
  await renderApp(tab);
  const dialog = await openMerge();
  await check(dialog);
  await waitFor(() => expect(mergeButton(dialog)).toBeEnabled());
  return dialog;
};
/** The start reaches the service (or not), and no answer comes back. */
const loseAnswer = (made: boolean) =>
  server.use(
    http.post("*/system/meta/jobs/merge_duplicates/run", async ({ request }) => {
      const { params } = (await request.json()) as { params: Record<string, string> };
      if (made) mergeRun(params);
      return HttpResponse.error();
    }),
  );

beforeEach(() => {
  posts.length = 0;
  // Pair 3 is rated the same work too, but both come from one provider.
  const pair = db().duplicates.find((p) => p.id === 3);
  if (!pair) throw new Error("no pair 3");
  pair.signals.same_provider = true;
  pair.verdict = {
    judge: "model",
    model: "example-model-small",
    same: 0.97,
    choice: "same_work",
    probabilities: { same_work: 0.97 },
  };
});

describe("merging rated pairs", () => {
  it("checks first, then merges, and moves the library's works", async () => {
    await renderApp(tab);
    const dialog = await openMerge();
    expect(percentField(dialog)).toHaveValue(95);
    expect(within(dialog).getByText(/Merging can't be undone/)).toBeInTheDocument();
    expect(mergeButton(dialog)).toBeDisabled();

    await check(dialog);
    expect(newest().params).toEqual({ min_same: "95", dry_run: "true" });
    expect(await within(dialog).findByText("1 entry would be merged into 1 other.")).toBeInTheDocument();
    expect(within(dialog).getByText("From the same provider only: 1 group")).toBeInTheDocument();
    expect(db().duplicates.find((p) => p.id === 1)?.status).toBe("open");
    expect(refreshes()).toHaveLength(0);

    await waitFor(() => expect(mergeButton(dialog)).toBeEnabled());
    expect(mergeButton(dialog)).toHaveTextContent("Merge 1 entry");
    await userEvent.click(mergeButton(dialog));
    await started("false");
    expect(newest().params).toEqual({ min_same: "95", dry_run: "false", expect_merged: "1" });
    expect(await within(dialog).findByText("The merge goes on if you close this.")).toBeInTheDocument();
    finish();
    expect(await within(dialog).findByText("Merged 1 entry.")).toBeInTheDocument();
    expect(mergeButton(dialog)).toBeDisabled();

    // The server's own job moves library works, over all of them.
    await waitFor(() => expect(refreshes()).toHaveLength(1));
    expect(refreshes()[0]?.params).toEqual({ limit: "1000000" });
    finish();
    expect(await within(dialog).findByText(/Library works were refreshed from the kept entries/)).toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByText("3 pairs to review, most alike first")).toBeInTheDocument());
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Show" }), "confirmed");
    expect(await screen.findByText(/by automatic \(merge_duplicates\)/)).toBeInTheDocument();
    expect(screen.getByText("rated 96% the same work")).toBeInTheDocument();
    expect(refreshes()).toHaveLength(1);
  });

  it("needs a new check after the percentage changes", async () => {
    await renderApp(tab);
    const dialog = await openMerge();
    await check(dialog);
    await waitFor(() => expect(mergeButton(dialog)).toBeEnabled());

    await userEvent.clear(percentField(dialog));
    await userEvent.type(percentField(dialog), "90");
    expect(mergeButton(dialog)).toBeDisabled();
    expect(within(dialog).queryByText(/would be merged/)).not.toBeInTheDocument();

    await check(dialog);
    expect(newest().params).toEqual({ min_same: "90", dry_run: "true" });
    await waitFor(() => expect(mergeButton(dialog)).toBeEnabled());
  });

  it("merges nothing when nothing qualifies", async () => {
    await renderApp(tab);
    const dialog = await openMerge();
    await userEvent.clear(percentField(dialog));
    await userEvent.type(percentField(dialog), "99");
    await check(dialog);
    expect(await within(dialog).findByText("Nothing to merge at 99% or more.")).toBeInTheDocument();
    expect(mergeButton(dialog)).toBeDisabled();
  });

  it("doesn't check a percentage outside 50 to 100", async () => {
    await renderApp(tab);
    const dialog = await openMerge();
    await userEvent.clear(percentField(dialog));
    await userEvent.type(percentField(dialog), "20");
    expect(within(dialog).getByRole("button", { name: "Check" })).toBeDisabled();
  });

  it("says when the run fails, and moves the works of what was merged before", async () => {
    await renderApp(tab);
    const dialog = await openMerge();
    await check(dialog);
    await waitFor(() => expect(mergeButton(dialog)).toBeEnabled());
    await userEvent.click(mergeButton(dialog));
    const run = await started("false");
    run.summary.counts = { merged: 3, failed: 1, skipped_something_new: 2 };
    finishRun(db().metaJobs, run, "failed", "The database went away");
    expect(
      await within(dialog).findByText("Merge failed: The database went away. Merged before that: 3 entries."),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("Something new: 2")).toBeInTheDocument();
    expect(within(dialog).getByText("1 group couldn't be merged.")).toBeInTheDocument();
    await waitFor(() => expect(refreshes()).toHaveLength(1));
  });

  it("cancels a merge and moves the works of what was merged before", async () => {
    await renderApp(tab);
    const dialog = await openMerge();
    await check(dialog);
    await waitFor(() => expect(mergeButton(dialog)).toBeEnabled());
    await userEvent.click(mergeButton(dialog));
    const run = await started("false");
    run.summary.counts = { merged: 2 };
    await userEvent.click(await within(dialog).findByRole("button", { name: "Cancel" }));
    expect(await within(dialog).findByText("Merge cancelled. Merged before that: 2 entries.")).toBeInTheDocument();
    await waitFor(() => expect(refreshes()).toHaveLength(1));
  });

  it("leaves the library alone when a failed run merged nothing", async () => {
    const run = startRun(db().metaJobs, metaJob("merge_duplicates"), { min_same: "95", dry_run: "false" }, "manual");
    finishRun(db().metaJobs, run, "failed", "No");
    await renderApp(tab);
    expect(await screen.findByText("Merge failed: No. Merged before that: nothing.")).toBeInTheDocument();
    expect(refreshes()).toHaveLength(0);
  });

  it("picks a running merge up again, and moves the works when it ends", async () => {
    const run = startRun(db().metaJobs, metaJob("merge_duplicates"), { min_same: "80", dry_run: "false" }, "manual");
    await renderApp(tab);
    const panel = await screen.findByRole("region", { name: "Merging rated pairs" });
    expect(within(panel).getByText("Merging…")).toBeInTheDocument();
    const dialog = await openMerge();
    expect(percentField(dialog)).toHaveValue(80);
    expect(within(dialog).getByRole("button", { name: "Check" })).toBeDisabled();
    run.summary.counts = { merged: 1 };
    finishRun(db().metaJobs, run, "succeeded", "Done");
    expect(await within(dialog).findByText("Merged 1 entry.")).toBeInTheDocument();
    await waitFor(() => expect(refreshes()).toHaveLength(1));
  });

  it("moves the works of a merge that ended while the page was closed, once", async () => {
    const run = startRun(db().metaJobs, metaJob("merge_duplicates"), { min_same: "95", dry_run: "false" }, "manual");
    run.summary.counts = { merged: 1 };
    finishRun(db().metaJobs, run, "succeeded", "Done");
    const first = await renderApp(tab);
    await waitFor(() => expect(refreshes()).toHaveLength(1));
    finish();
    first.unmount();
    await renderApp(tab);
    expect(await screen.findByText(/Library works were refreshed/)).toBeInTheDocument();
    expect(refreshes()).toHaveLength(1);
  });

  it("says when the library refresh can't start, and starts it once the run in the way ends", async () => {
    const works = db().jobs.find((j) => j.id === "works.refresh");
    if (!works) throw new Error("no works.refresh");
    const merge = startRun(db().metaJobs, metaJob("merge_duplicates"), { dry_run: "false" }, "manual");
    merge.summary.counts = { merged: 1 };
    const inTheWay = startRun(db(), works, {}, "schedule");
    finishRun(db().metaJobs, merge, "succeeded", "Done");
    await renderApp(tab);
    const alert = await screen.findByText(/Couldn't start refreshing library works/);
    expect(within(alert).getByRole("link", { name: "Open the job" })).toHaveAttribute(
      "href",
      expect.stringContaining(inTheWay.summary.id),
    );
    finishRun(db(), inTheWay, "succeeded", "Done");
    await waitFor(() => expect(refreshes()).toHaveLength(2));
    expect(refreshes()[0]?.params).toEqual({ limit: "1000000" });
  });

  it("offers Retry when it couldn't look for a merge to catch up on", async () => {
    server.use(
      http.get(
        "*/system/meta/jobs/merge_duplicates/runs",
        () => problem(503, "meta_unavailable", "Metadata service unavailable", "Can't reach the metadata service."),
        { once: true },
      ),
    );
    await renderApp(tab);
    const note = await screen.findByText("Couldn't look for a merge whose library works still need moving");
    await userEvent.click(within(note.closest('[role="alert"]') as HTMLElement).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(note).not.toBeInTheDocument());
  });

  it("doesn't start a check when Retry is pressed in the merge dialog", async () => {
    server.use(
      http.get(
        "*/system/meta/jobs/merge_duplicates/runs",
        () => problem(503, "meta_unavailable", "Metadata service unavailable", "Can't reach the metadata service."),
        { once: true },
      ),
    );
    await renderApp(tab);
    const dialog = await openMerge();
    const note = await within(dialog).findByText("Couldn't look for a merge whose library works still need moving");
    const runs = db().metaJobs.runs.length;
    await userEvent.click(within(note.closest('[role="alert"]') as HTMLElement).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(note).not.toBeInTheDocument());
    // A check would be sent right after the click: give the request time to be seen.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(posts).not.toContain("merge_duplicates");
    expect(db().metaJobs.runs).toHaveLength(runs);
  });

  it("doesn't submit the merge dialog when Cancel is pressed in it", async () => {
    const dialog = await readyToMerge();
    await userEvent.click(mergeButton(dialog));
    await started("false");
    const form = dialog.querySelector("form");
    if (!form) throw new Error("no form in the merge dialog");
    let submits = 0;
    form.addEventListener("submit", () => {
      submits++;
    });
    await userEvent.click(await within(dialog).findByRole("button", { name: "Cancel" }));
    await within(dialog).findByText(/Merge cancelled/);
    expect(submits).toBe(0);
  });

  it("waits for a search for duplicates to finish", async () => {
    startRun(db().metaJobs, metaJob("duplicates"), {}, "schedule");
    await renderApp(tab);
    expect(await screen.findByRole("region", { name: "Finding duplicates" })).toBeInTheDocument();
    const dialog = await openMerge();
    expect(within(dialog).getByText(/"Find duplicates" is running/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Check" })).toBeDisabled();
    finish();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Check" })).toBeEnabled());
  });

  it("says it's already running when the other job started meanwhile", async () => {
    await renderApp(tab);
    const dialog = await openMerge();
    startRun(db().metaJobs, metaJob("duplicates"), {}, "schedule");
    await userEvent.click(within(dialog).getByRole("button", { name: "Check" }));
    expect(
      await screen.findByText('"Find duplicates" is already running. Try again when it\'s done.'),
    ).toBeInTheDocument();
    expect(await within(dialog).findByText(/"Find duplicates" is running/)).toBeInTheDocument();
  });

  it("isn't offered by a metadata service without the job", async () => {
    db().metaJobs.jobs = db().metaJobs.jobs.filter((j) => j.id !== "merge_duplicates");
    await renderApp(tab);
    expect(await screen.findByRole("button", { name: "Find duplicates" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Merge rated pairs…" })).not.toBeInTheDocument();
  });
});

describe("a check that no longer holds", () => {
  it("is dropped after a search for duplicates, started on this page", async () => {
    const dialog = await readyToMerge();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Find duplicates" }));
    const find = await screen.findByRole("dialog", { name: "Find duplicates" });
    await userEvent.click(within(find).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(newest().summary.job_id).toBe("duplicates"));
    rateOneMore();
    finish();
    await screen.findByText(/Search succeeded/);
    expect(dialog).not.toBeInTheDocument();
    const again = await openMerge();
    expect(await within(again).findByText(/Check again\./)).toBeInTheDocument();
    expect(mergeButton(again)).toBeDisabled();

    await check(again);
    await waitFor(() => expect(mergeButton(again)).toHaveTextContent("Merge 2 entries"));
    expect(realRuns()).toHaveLength(0);
  });

  it.each(["duplicates", "merge_duplicates"])("isn't merged on when %s ran meanwhile, elsewhere", async (job) => {
    const dialog = await readyToMerge();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const other = startRun(db().metaJobs, metaJob(job), job === "duplicates" ? {} : { dry_run: "true" }, "schedule");
    finishRun(db().metaJobs, other, "succeeded", "Done");
    posts.length = 0;
    await userEvent.click(mergeButton(dialog));
    expect(await within(dialog).findByText(/Check again\./)).toBeInTheDocument();
    expect(mergeButton(dialog)).toBeDisabled();
    expect(posts).toHaveLength(0);
  });

  it("merges nothing when the number changed without a job running, and offers a new check", async () => {
    const dialog = await readyToMerge();
    rateOneMore();
    await userEvent.click(mergeButton(dialog));
    await started("false");
    finish();
    expect(await within(dialog).findByText(/would merge 2 entries, but 1 were expected/)).toBeInTheDocument();
    expect(db().duplicates.find((p) => p.id === 1)?.status).toBe("open");
    expect(refreshes()).toHaveLength(0);

    await userEvent.click(within(dialog).getByRole("button", { name: "Check again" }));
    await started("true");
    finish();
    await waitFor(() => expect(mergeButton(dialog)).toHaveTextContent("Merge 2 entries"));
  });

  it("can't be merged on by a service that can't be held to the number", async () => {
    const job = metaJob("merge_duplicates");
    job.params = job.params.filter((p) => p.name !== "expect_merged");
    await renderApp(tab);
    const dialog = await openMerge();
    await check(dialog);
    expect(await within(dialog).findByText("1 entry would be merged into 1 other.")).toBeInTheDocument();
    expect(within(dialog).getByText(/Update it to merge from here/)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /^Merge (\d+ )?entr/ })).not.toBeInTheDocument();
  });
});

describe("one request", () => {
  it("for a double click on Check and on Merge", async () => {
    await renderApp(tab);
    const dialog = await openMerge();
    await twice(within(dialog).getByRole("button", { name: "Check" }));
    await started("true");
    expect(posts).toHaveLength(1);
    finish();
    await waitFor(() => expect(mergeButton(dialog)).toBeEnabled());
    posts.length = 0;
    await twice(mergeButton(dialog));
    await started("false");
    finish();
    await within(dialog).findByText("Merged 1 entry.");
    expect(posts).toHaveLength(1);
  });

  it("for Enter pressed again and again", async () => {
    await renderApp(tab);
    const dialog = await openMerge();
    await userEvent.type(percentField(dialog), "{Enter}{Enter}{Enter}");
    await started("true");
    expect(posts).toHaveLength(1);
  });
});

describe("the library refresh a merge needs", () => {
  const endedMerge = (params: Record<string, string> = { dry_run: "false" }) => {
    const run = mergeRun(params);
    run.summary.counts = { merged: 1 };
    finishRun(db().metaJobs, run, "succeeded", "Done");
    return run;
  };

  it("isn't lost when a check is made while it waits", async () => {
    const run = mergeRun({ dry_run: "false" });
    run.summary.counts = { merged: 1 };
    const inTheWay = startRun(db(), worksJob(), {}, "schedule");
    finishRun(db().metaJobs, run, "succeeded", "Done");
    await renderApp(tab);
    await screen.findByText(/Couldn't start refreshing library works/);
    const dialog = await openMerge();
    await check(dialog);
    await within(dialog).findByText("1 entry would be merged into 1 other.");
    finishRun(db(), inTheWay, "succeeded", "Done");
    await waitFor(() => expect(refreshes()).toHaveLength(2));
    expect(refreshes()[0]?.params).toEqual({ limit: "1000000" });
  });

  it("isn't lost when a check ran after the merge, before the page was opened", async () => {
    endedMerge();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const dry = mergeRun({ dry_run: "true" });
    dry.summary.counts = { merged: 4 };
    finishRun(db().metaJobs, dry, "succeeded", "Done");
    await renderApp(tab);
    await waitFor(() => expect(refreshes()).toHaveLength(1));
    expect(refreshes()[0]?.params).toEqual({ limit: "1000000" });
  });

  it("follows a merge another client started with dry_run=0", async () => {
    const run = mergeRun({ dry_run: "0" });
    await renderApp(tab);
    const panel = await screen.findByRole("region", { name: "Merging rated pairs" });
    expect(within(panel).getByText("Merging…")).toBeInTheDocument();
    run.summary.counts = { merged: 4 };
    finishRun(db().metaJobs, run, "succeeded", "Done");
    expect(await screen.findByText("Merged 4 entries.")).toBeInTheDocument();
    await waitFor(() => expect(refreshes()).toHaveLength(1));
  });
});

describe("a start that gets no answer", () => {
  it("follows the run when it was made after all", async () => {
    const dialog = await readyToMerge();
    loseAnswer(true);
    await userEvent.click(mergeButton(dialog));
    expect(await within(dialog).findByText("The merge goes on if you close this.")).toBeInTheDocument();
    expect(within(dialog).queryByText("Didn't start")).not.toBeInTheDocument();
    finish();
    expect(await within(dialog).findByText("Merged 1 entry.")).toBeInTheDocument();
  });

  it("says it didn't start when the job shows no new run", async () => {
    const dialog = await readyToMerge();
    loseAnswer(false);
    await userEvent.click(mergeButton(dialog));
    expect(await within(dialog).findByText("Didn't start")).toBeInTheDocument();
  });

  it("says it may have started when the job can't be asked either", async () => {
    const dialog = await readyToMerge();
    server.use(
      http.post("*/system/meta/jobs/merge_duplicates/run", () => {
        server.use(http.get("*/system/meta/jobs", () => HttpResponse.error()));
        return HttpResponse.error();
      }),
    );
    await userEvent.click(mergeButton(dialog));
    expect(await within(dialog).findByText(/No answer: it may have started/)).toBeInTheDocument();
    expect(mergeButton(dialog)).toBeDisabled();
  });
});

describe("finding duplicates", () => {
  it("starts the job with the pairs to rate, and links to the run", async () => {
    await renderApp(tab);
    await userEvent.click(await screen.findByRole("button", { name: "Find duplicates" }));
    const dialog = await screen.findByRole("dialog", { name: "Find duplicates" });
    const pairs = within(dialog).getByRole("spinbutton", { name: "Pairs the model rates, at most" });
    expect(pairs).toHaveValue(200);
    await userEvent.clear(pairs);
    await userEvent.type(pairs, "5000");
    await userEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(newest().params).toEqual({ max_pairs: "5000", max_tokens: "5000000" }));
    const panel = await screen.findByRole("region", { name: "Finding duplicates" });
    expect(within(panel).getByRole("link", { name: "View run" })).toHaveAttribute(
      "href",
      expect.stringContaining(newest().summary.id),
    );
    expect(screen.getByRole("button", { name: "Find duplicates" })).toBeDisabled();
    finish();
    expect(await within(panel).findByText(/Search succeeded/)).toBeInTheDocument();
  });

  it("keeps the service's limits unless they're changed", async () => {
    await renderApp(tab);
    await userEvent.click(await screen.findByRole("button", { name: "Find duplicates" }));
    const dialog = await screen.findByRole("dialog", { name: "Find duplicates" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(newest().summary.status).toBe("running"));
    expect(newest().params).toEqual({});
  });

  it("starts at once when the job takes no limits", async () => {
    metaJob("duplicates").params = [];
    await renderApp(tab);
    await userEvent.click(await screen.findByRole("button", { name: "Find duplicates" }));
    await waitFor(() => expect(newest().summary.status).toBe("running"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
