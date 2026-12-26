// SPDX-License-Identifier: GPL-3.0-or-later

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POLL } from "@/features/jobs/use-jobs";
import { db } from "@/mocks/db";
import { finishRun, startRun, tickJobs } from "@/mocks/jobs";
import { renderApp } from "@/test/render";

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

beforeEach(() => {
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
    expect(newest().params).toEqual({ min_same: "95", dry_run: "false" });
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
