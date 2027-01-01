// SPDX-License-Identifier: GPL-3.0-or-later

// Update runs: a run is a few numbers, and its lines are worked out from them, so a run of
// 10,000 series costs the mock's saved state nothing. Each look at a running run moves it on.
import type { components } from "@/api/schema.gen";
import type { MockDb } from "./db";
import { emit } from "./events";
import { expressionFault, expressionRefused } from "./expressions";
import { type MockOperation, op, problem } from "./op";

type S = components["schemas"];

export interface MockRun {
  id: string;
  kind: S["UpdateKind"];
  /** Whose library; absent: everyone's. */
  user_id?: string;
  trigger: S["UpdateRun"]["trigger"];
  started_by?: string;
  state: S["UpdateRun"]["state"];
  started_at: string;
  finished_at?: string;
  total: number;
  /** Series whose turn has come. */
  processed: number;
  /** Every n-th series processed fails, or waits for its source. */
  failEvery?: number;
  waitEvery?: number;
  /** Why a scheduled one was skipped: its condition no longer works. */
  expressionError?: S["ExpressionError"];
  /** Stands still until a test moves it. */
  hold?: boolean;
}

export const DEFAULT_UPDATE_SETTINGS: S["UpdateSettings"] = {
  reading: { enabled: true, interval_hours: 6 },
  full: { enabled: true, interval_hours: 24 },
  conditions: { match: "all", started: true, not_completed: true, auto_download: true },
};

const now = () => new Date().toISOString();
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const runId = (n: number) => `0c9e1b52-7a41-4d0e-9f6a-${n.toString(16).padStart(12, "0")}`;

export function mockRun(n: number, run: Partial<MockRun>): MockRun {
  return {
    id: runId(n),
    kind: "full",
    trigger: "schedule",
    state: "running",
    started_at: ago(0),
    total: 8,
    processed: 0,
    ...run,
  };
}

/** The runs of the `updating` scenario: two going on, and earlier ones. */
export function seedRuns(userId: string): MockRun[] {
  return [
    mockRun(2, {
      kind: "reading",
      user_id: userId,
      trigger: "manual",
      total: 12,
      processed: 6,
      failEvery: 4,
      waitEvery: 5,
      hold: true,
    }),
    mockRun(1, { total: 40, processed: 10, failEvery: 9, started_at: ago(0.1), hold: true }),
    mockRun(3, {
      state: "finished",
      total: 30,
      processed: 30,
      failEvery: 9,
      started_at: ago(25),
      finished_at: ago(24.5),
    }),
    mockRun(4, {
      kind: "reading",
      trigger: "manual",
      started_by: "admin",
      state: "cancelled",
      total: 20,
      processed: 7,
      started_at: ago(30),
      finished_at: ago(29.9),
    }),
    mockRun(5, { kind: "reading", state: "skipped", total: 0, started_at: ago(31), finished_at: ago(31) }),
    mockRun(6, {
      kind: "reading",
      state: "skipped",
      total: 0,
      started_at: ago(37),
      finished_at: ago(37),
      expressionError: { message: "unread is a number: compare it with one", position: 1 },
    }),
  ];
}

/** The `big-update` scenario's one run: 10,000 series. */
export function bigRun(): MockRun {
  return mockRun(9, {
    state: "finished",
    total: 10_000,
    processed: 10_000,
    failEvery: 250,
    waitEvery: 400,
    started_at: ago(2),
    finished_at: ago(1),
  });
}

/** What failed lines say, in turn: every code a check can fail with, and one this app doesn't know. */
export const FAILURES: readonly (readonly [code: string, error: string])[] = [
  ["other", "source_failed: The site's answer couldn't be read."],
  ["rate_limited", "resource_exhausted (RATE_LIMITED): the source request failed"],
  ["unreachable", "unavailable (SOURCE_DOWN): the source request failed"],
  ["challenge", "unavailable (CHALLENGE): the source request failed"],
  ["refused", "permission_denied: the source request failed"],
  ["gone", "not_found (NOT_FOUND): the source request failed"],
  ["unsupported", "unimplemented: the source request failed"],
  ["source_off", "plugins: the plugin is disabled"],
  ["added_later", "failed_precondition: the source request failed"],
];

function lineState(run: MockRun, i: number): S["UpdateRunItemState"] {
  if (i < run.processed) {
    if (run.failEvery && i % run.failEvery === 1) return "failed";
    if (run.waitEvery && i % run.waitEvery === 2) return "waiting";
    return i % 23 === 11 ? "skipped" : "done";
  }
  if (run.state === "cancelled") return "cancelled";
  return i === run.processed ? "checking" : "queued";
}

const newIn = (state: S["UpdateRunItemState"], i: number) => (state === "done" && i % 5 === 0 ? 2 : 0);

export function runCounts(run: MockRun): S["UpdateRunCounts"] {
  const counts = {
    total: run.total,
    queued: 0,
    checking: 0,
    waiting: 0,
    done: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
    new_chapters: 0,
  };
  for (let i = 0; i < run.total; i++) {
    const state = lineState(run, i);
    counts[state] += 1;
    counts.new_chapters += newIn(state, i);
  }
  return counts;
}

function runView(run: MockRun, settings: S["UpdateSettings"]): S["UpdateRun"] {
  return {
    id: run.id,
    kind: run.kind,
    everyone: !run.user_id,
    trigger: run.trigger,
    ...(run.started_by ? { started_by: run.started_by } : {}),
    ...(run.kind === "reading" ? { conditions: settings.conditions } : {}),
    state: run.state,
    ...(run.expressionError ? { expression_error: run.expressionError } : {}),
    started_at: run.started_at,
    ...(run.finished_at ? { finished_at: run.finished_at } : {}),
    counts: runCounts(run),
  };
}

function line(db: MockDb, run: MockRun, i: number): S["UpdateRunItem"] {
  const work = db.works[i % Math.max(db.works.length, 1)];
  const state = lineState(run, i);
  const source = db.sources[0];
  const title = work && run.total <= db.works.length ? work.title : `Sample Work ${String(i + 1).padStart(5, "0")}`;
  const [code, error] =
    state === "failed"
      ? (FAILURES[Math.floor(i / (run.failEvery ?? 1)) % FAILURES.length] ?? [])
      : state === "skipped"
        ? ["source_off", "source unavailable"]
        : [];
  return {
    series_id: `5e41e5a0-0000-4000-8000-${i.toString(16).padStart(12, "0")}`,
    work_id: work?.id ?? "3d1f0a52-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
    work_title: title,
    ...(work?.cover_url ? { work_cover_url: work.cover_url } : {}),
    ...(source ? { source_id: source.id, source_name: source.name } : {}),
    state,
    new_chapters: newIn(state, i),
    ...(error ? { error, error_code: code } : {}),
  };
}

function runEvent(run: MockRun) {
  emit("updates.run", {
    run_id: run.id,
    kind: run.kind,
    everyone: !run.user_id,
    state: run.state,
    counts: runCounts(run),
  });
}

/** Moves a running run on by `steps` series and says so. */
export function advanceRun(db: MockDb, run: MockRun, steps = Math.max(1, Math.ceil(run.total / 6))): void {
  if (run.state !== "running") return;
  run.processed = Math.min(run.total, run.processed + steps);
  if (run.processed >= run.total) {
    run.state = "finished";
    run.finished_at = now();
    db.updates.last_checked_at = run.finished_at;
  }
  runEvent(run);
}

const runsOf = (db: MockDb) => {
  db.updates.runs ??= [];
  return db.updates.runs;
};
const settingsOf = (db: MockDb) => db.updates.settings ?? DEFAULT_UPDATE_SETTINGS;

function alreadyRunning(run: MockRun) {
  return Response.json(
    {
      type: "about:blank",
      title: "Conflict",
      status: 409,
      code: "already_running",
      detail: `an update is running as ${run.id}`,
      current_run_id: run.id,
    },
    { status: 409, headers: { "Content-Type": "application/problem+json" } },
  );
}

export function updateRunOperations(
  requireUser: () => S["User"] | Response,
  requireAdmin: () => S["User"] | Response,
  db: () => MockDb,
  commit: () => void,
): MockOperation[] {
  /** Starts a run, unless that library has one going on. */
  const start = (kind: S["UpdateKind"], by: S["User"], everyone: boolean): MockRun | Response => {
    const d = db();
    const whose = everyone ? undefined : by.id;
    const active = runsOf(d).find((r) => r.state === "running" && r.user_id === whose);
    if (active) return alreadyRunning(active);
    const mine = d.library.filter((entry) => everyone || entry.user_id === by.id);
    const total = new Set(mine.map((entry) => entry.work_id)).size;
    const run = mockRun(100 + runsOf(d).length, {
      id: crypto.randomUUID(),
      kind,
      ...(whose ? { user_id: whose } : { started_by: by.username }),
      trigger: "manual",
      started_at: now(),
      total,
      ...(total === 0 ? { state: "finished" as const, finished_at: now() } : {}),
    });
    runsOf(d).unshift(run);
    commit();
    runEvent(run);
    return run;
  };
  /** The run, for who may see it: their own, or as an admin one for everyone. */
  const find = (id: string): MockRun | Response => {
    const user = requireUser();
    if (user instanceof Response) return user;
    const run = runsOf(db()).find((r) => r.id === id);
    const may = run && (run.user_id ? run.user_id === user.id : user.role === "admin");
    return may ? run : problem(404, "not_found", "Not found", "no such update");
  };
  const paged = <T>(list: T[], url: URL, fallback: number) => {
    const from = Number(url.searchParams.get("page_token") ?? 0);
    const size = Number(url.searchParams.get("page_size") ?? fallback);
    return { page: list.slice(from, from + size), next: from + size < list.length ? String(from + size) : "" };
  };

  return [
    op("get", "/me/updates/status", () => {
      const user = requireUser();
      if (user instanceof Response) return user;
      const d = db();
      // Each look moves the checks on.
      if (d.updates.checking > 0) {
        d.updates.checking -= 1;
        if (d.updates.checking === 0) d.updates.last_checked_at = now();
      }
      const running = runsOf(d).filter((r) => r.state === "running");
      const own = running.find((r) => r.user_id === user.id);
      const everyone = running.find((r) => !r.user_id);
      for (const run of [own, everyone]) if (run && !run.hold) advanceRun(d, run, 1);
      commit();
      const settings = settingsOf(d);
      const next = (kind: S["UpdateKind"]) =>
        settings[kind].enabled
          ? new Date(Date.now() + (settings[kind].interval_hours * 3_600_000) / 2).toISOString()
          : undefined;
      const times = [next("reading"), next("full")].filter((t) => t !== undefined).sort();
      const counts = own ? runCounts(own) : undefined;
      return Response.json({
        last_checked_at: d.updates.last_checked_at,
        checking: Math.max(d.updates.checking, counts ? counts.queued + counts.checking : 0),
        waiting: d.updates.waiting ?? 0,
        failing: 0,
        next_check_at: times[0],
        next_reading_at: next("reading"),
        next_full_at: next("full"),
        conditions: settings.conditions,
        ...(own?.state === "running" ? { active_run: runView(own, settings) } : {}),
        ...(everyone?.state === "running"
          ? {
              everyone_run: {
                kind: everyone.kind,
                started_at: everyone.started_at,
                ...(user.role === "admin" ? { id: everyone.id } : {}),
              },
            }
          : {}),
      } satisfies S["UpdatesStatus"]);
    }),

    op("post", "/me/updates/refresh", async ({ request }) => {
      const user = requireUser();
      if (user instanceof Response) return user;
      const body = (await request.json().catch(() => ({}))) as S["UpdateRunStart"];
      const run = start(body.kind ?? "full", user, false);
      if (run instanceof Response) return run;
      return Response.json({ queued: run.total, run_id: run.id } satisfies S["RefreshQueued"], { status: 202 });
    }),

    op("get", "/updates/runs", ({ request }) => {
      const user = requireUser();
      if (user instanceof Response) return user;
      const d = db();
      const mine = runsOf(d)
        .filter((r) => (r.user_id ? r.user_id === user.id : user.role === "admin"))
        .sort((a, b) => b.started_at.localeCompare(a.started_at));
      const { page, next } = paged(mine, new URL(request.url), 50);
      return Response.json({
        runs: page.map((r) => runView(r, settingsOf(d))),
        next_page_token: next,
      } satisfies S["UpdateRunList"]);
    }),

    op("post", "/updates/runs", async ({ request }) => {
      const user = requireAdmin();
      if (user instanceof Response) return user;
      const body = (await request.json().catch(() => ({}))) as S["UpdateRunStart"];
      const run = start(body.kind ?? "full", user, true);
      if (run instanceof Response) return run;
      return Response.json(runView(run, settingsOf(db())), { status: 202 });
    }),

    op("get", "/updates/runs/{run_id}", ({ params }) => {
      const run = find(String(params.run_id));
      if (run instanceof Response) return run;
      if (run.state === "running" && !run.hold) {
        advanceRun(db(), run, 1);
        commit();
      }
      return Response.json(runView(run, settingsOf(db())));
    }),

    op("get", "/updates/runs/{run_id}/items", ({ request, params }) => {
      const run = find(String(params.run_id));
      if (run instanceof Response) return run;
      const url = new URL(request.url);
      const state = url.searchParams.get("state");
      const indexes = Array.from({ length: run.total }, (_, i) => i).filter(
        (i) => !state || lineState(run, i) === state,
      );
      const { page, next } = paged(indexes, url, 50);
      return Response.json({
        items: page.map((i) => line(db(), run, i)),
        next_page_token: next,
      } satisfies S["UpdateRunItemList"]);
    }),

    op("post", "/updates/runs/{run_id}/cancel", ({ params }) => {
      const run = find(String(params.run_id));
      if (run instanceof Response) return run;
      if (run.state !== "running") return problem(409, "not_running", "Conflict", "the update has ended");
      run.state = "cancelled";
      run.finished_at = now();
      commit();
      runEvent(run);
      return Response.json(runView(run, settingsOf(db())));
    }),

    op("get", "/system/updates/settings", () => {
      const user = requireAdmin();
      return user instanceof Response ? user : Response.json(settingsOf(db()));
    }),

    op("put", "/system/updates/settings", async ({ request }) => {
      const user = requireAdmin();
      if (user instanceof Response) return user;
      const body = (await request.json()) as S["UpdateSettings"];
      const { started, not_completed, auto_download } = body.conditions;
      const kept = settingsOf(db()).conditions.expression;
      const { expression = kept, ...booleans } = body.conditions;
      if (!started && !not_completed && !auto_download && !expression) {
        return problem(400, "invalid_request", "Invalid request", "turn at least one condition on");
      }
      const fault = body.conditions.expression ? expressionFault(expression) : undefined;
      if (fault) return expressionRefused("conditions.expression", fault);
      const { expression_error, ...settings } = body;
      // What is wrong with the stored one stays until another is saved.
      const error = body.conditions.expression === undefined ? settingsOf(db()).expression_error : undefined;
      const saved: S["UpdateSettings"] = {
        ...settings,
        conditions: expression ? { ...booleans, expression } : booleans,
        ...(error ? { expression_error: error } : {}),
      };
      db().updates.settings = saved;
      commit();
      return Response.json(saved);
    }),
  ];
}
