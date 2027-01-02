// SPDX-License-Identifier: GPL-3.0-or-later

// The mock server's state: a tiny in-memory Panelarr. Scenarios set the starting point:
//
//   ready       set up, signed in as the admin (the default)
//   fresh       a new install: no accounts, nothing connected; its setup code is MOCK_SETUP_CODE
//   signed-out  set up, nobody signed in
//   user        set up, signed in as a user without admin rights
//   degraded    set up and signed in, but the metadata service has no entries yet
//   big-store   like ready, with a store of 1,500 extensions
//   slow-pages  like ready, with page images arriving slowly, in any order, of varied heights
//   sso             like ready, with single sign-on (src/mocks/oidc.ts): the reader and Casey (no
//                   password) have linked logins, admin groups decide roles, logout at the provider
//   sso-signed-out  like sso, nobody signed in
//   sso-admins      like sso-signed-out, with password sign-in for admins only
//   joins           like ready, with titles the library has twice, to be joined
//   matching        like ready, with series without metadata to match to the catalogue
//   matching-fixer  the same, signed in as a user who may fix matches
//   silent-source   like ready, with sources that don't answer, or are busy, during an import
//   busy-covers     like ready, with a source that has no turn for its covers at first
//   resting-source  like ready, with a source that keeps failing: its checks and searches wait
//   updating        like ready, with updates going on (they stand still) and earlier ones
//   big-update      like ready, with a finished update of 10,000 series
//
// In the browser, pick one with `?mock=<scenario>`; it lasts for the tab (sessionStorage).
import { CSRF_COOKIE, CSRF_HEADER, readCookie } from "@/api/client";
import type { components } from "@/api/schema.gen";
import {
  adminUser,
  apiKey,
  invite,
  metaConnection,
  plugin,
  pluginConfig,
  readerUser,
  session,
  sourceSettings,
  sources,
  storePlugin,
} from "./data";
import { initialStorages } from "./downloads";
import { initialDuplicates } from "./duplicates";
import { type EntryMatchState, initialEntryMatches, seedMatching } from "./entry-matches";
import type { OwnRetries } from "./image-retries";
import type { ImportFaults, MockImport } from "./imports";
import { initialJobs, initialMetaJobs, initialPluginJobs, initialRuns, initialTasks, type JobsState } from "./jobs";
import { initialJoins, type JoinsState, seedJoins } from "./joins";
import { initialMetaSyncRuns, initialSearchEngine } from "./meta";
import { initialNetwork, type NetworkState } from "./network";
import { initialIdentities, initialOidc, type MockIdentity, type MockOidc, ssoUser } from "./oidc";
import { initialOrigins, initialPackageSources, initialPackages, type MockPackage } from "./packages";
import { bigRun, type MockRun, seedRuns } from "./update-runs";

type S = components["schemas"];

export const SCENARIOS = [
  "ready",
  "fresh",
  "signed-out",
  "user",
  "degraded",
  "big-store",
  "slow-pages",
  "sso",
  "sso-signed-out",
  "sso-admins",
  "joins",
  "matching",
  "matching-fixer",
  "silent-source",
  "busy-covers",
  "resting-source",
  "updating",
  "big-update",
] as const;
export type Scenario = (typeof SCENARIOS)[number];

/** The setup code a new install asks for. */
export const MOCK_SETUP_CODE = "ACDE-FGHJ-KMNP-QRTV";

export type MockInvite = S["Invite"] & { token: string };

export interface MockLibraryEntry {
  user_id: string;
  work_id: string;
  added_at: string;
  new_chapters: number;
  auto_download: boolean;
}

/** A saved library view and whose it is. */
export type MockLibraryView = S["LibraryView"] & { user_id: string };

export interface MockDb extends JobsState, NetworkState, JoinsState, EntryMatchState {
  users: S["User"][];
  passwords: Record<string, string>;
  /** The signed-in user's ID; undefined when signed out. */
  currentUserId: string | undefined;
  setupCompletedAt: string | undefined;
  sessions: S["Session"][];
  apiKeys: S["ApiKey"][];
  meta: S["MetaConnection"];
  /** Providers being synced: each check adds entries until ready. */
  syncing: string[];
  /** meta's provider sync runs, newest first. */
  metaSyncRuns: S["MetaSyncRun"][];
  duplicates: S["DuplicatePair"][];
  searchEngine: S["MetaSearchEngine"];
  /** The key the admin saved for the search engine (never returned). */
  searchEngineKey: string | undefined;
  judge: S["DuplicateJudge"];
  /** The key the admin saved for the duplicate judge (never returned). */
  judgeKey: string | undefined;
  plugins: S["Plugin"][];
  pluginConfigs: Record<string, S["PluginConfig"]>;
  sources: S["SourceInfo"][];
  invites: MockInvite[];
  failedLogins: number;
  /** Works are shared: one per catalogue entry. */
  works: S["WorkSummary"][];
  /** Per work without a catalogue entry: what its source said about it. */
  details: Record<string, S["WorkDetails"]>;
  /** Each user's library. */
  library: MockLibraryEntry[];
  /** Per work: its matching state on each source. */
  matching: Record<string, S["WorkSourceState"][]>;
  pins: Record<string, Record<string, string>>;
  /** The copy a downloaded chapter's file holds, when a later pin chose another. */
  fileCopies?: Record<string, string>;
  /** The id of a downloaded chapter's file, once a test replaced it. */
  fileIds?: Record<string, string>;
  progress: Record<string, Record<string, S["ChapterProgress"]>>;
  /** Per user: what was taken out of their history (read before these times); read marks stay. */
  historyHidden: Record<string, { all?: string; works: Record<string, string> }>;
  /** The update check: when it last ran, and how many series are still being checked. */
  updates: {
    last_checked_at: string;
    checking: number;
    waiting?: number;
    runs?: MockRun[];
    settings?: S["UpdateSettings"];
  };
  fresh: Record<string, Record<string, string[]>>;
  bookmarks: Record<string, Record<string, string[]>>;
  downloaded: string[];
  /** Per user: reader settings by scope ("global", "source:<id>", "work:<id>"). */
  readerSettings: Record<string, Record<string, Record<string, unknown>>>;
  /** Per user: app preferences. */
  preferences: Record<string, Record<string, unknown>>;
  /** Every user's saved library views. */
  libraryViews: MockLibraryView[];
  /** When a later check found a chapter (chapter ID → time); chapters a work was listed with have none. */
  appeared: Record<string, string>;
  storages: S["StorageInfo"][];
  /** Page images take 100–1500 ms and long-strip pages vary in height (the slow-pages scenario). */
  slowPages?: boolean;
  /** Per source with the settings capability: its settings. */
  sourceSettings: Record<string, S["SourceSettings"]>;
  /** Per plugin with the packages capability: its packages. */
  packages: Record<string, MockPackage[]>;
  /** By plugin: where its packages come from. */
  origins: Record<string, S["PackageOrigin"][]>;
  /** Image retry settings set on an extension ("package:plugin:package") or a source ("source:id"). */
  imageRetries: Record<string, OwnRetries>;
  /** Every user's imports from other apps' backups. */
  imports: MockImport[];
  /** Sources that don't answer or are busy during imports (the silent-source scenario). */
  importFaults?: ImportFaults;
  /**
   * Sources' covers come from `/sources/{source_id}/image`, which has no turn for one: the first
   * `refuse` times it is asked for, or every time for the refs in `dead` (the busy-covers scenario).
   */
  coverFaults?: { refuse: number; dead: string[]; asked: Record<string, number> };
  /** Series some import applied, per user ("user|source|key"): applying them again changes nothing. */
  importedSeries?: string[];
  /** Single sign-on's settings; undefined when it's off (the default). */
  oidc?: MockOidc;
  /** Single sign-on logins linked to users. */
  identities: MockIdentity[];
  /** The code creating the first account takes; undefined: a server that asks for none. */
  setupCode?: string;
  wrongSetupCodes?: number;
  /** How the current session was started (provider logout applies to single sign-on only). */
  sessionMethod?: "password" | "oidc";
}

const clone = <T>(value: T): T => structuredClone(value);

export function createDb(scenario: Scenario = "ready"): MockDb {
  const packages = initialPackages();
  const ready: MockDb = {
    users: [clone(adminUser), clone(readerUser)],
    passwords: { admin: "password123", reader: "password123" },
    currentUserId: adminUser.id,
    setupCompletedAt: "2026-10-01T12:00:00Z",
    sessions: [
      clone(session),
      {
        ...clone(session),
        id: "6b1f0a52-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
        current: false,
        user_agent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1",
        ip: "192.0.2.24",
      },
    ],
    apiKeys: [clone(apiKey)],
    meta: clone(metaConnection),
    syncing: [],
    metaSyncRuns: initialMetaSyncRuns(),
    ...initialDuplicates(),
    ...initialJoins(),
    ...initialEntryMatches(),
    searchEngine: initialSearchEngine(),
    searchEngineKey: undefined,
    plugins: [clone(plugin), clone(storePlugin)],
    pluginConfigs: { [plugin.id]: clone(pluginConfig) },
    sourceSettings: { "example:1001": clone(sourceSettings), "stores:3101": clone(sourceSettings) },
    sources: [...clone(sources), ...initialPackageSources(packages)],
    packages: { [storePlugin.id]: packages },
    origins: initialOrigins(),
    imageRetries: {},
    invites: [{ ...clone(invite), token: "open-invite-token" }],
    failedLogins: 0,
    works: [],
    details: {},
    library: [],
    matching: {},
    pins: {},
    progress: {},
    historyHidden: {},
    updates: { last_checked_at: new Date(Date.now() - 2 * 3_600_000).toISOString(), checking: 0 },
    fresh: {},
    bookmarks: {},
    downloaded: [],
    readerSettings: {},
    preferences: {},
    libraryViews: [],
    imports: [],
    identities: [],
    appeared: {},
    storages: initialStorages(),
    ...initialNetwork(),
    jobs: initialJobs(),
    runs: initialRuns(),
    tasks: initialTasks(),
    pausedKinds: [],
    metaJobs: initialMetaJobs(),
    pluginJobs: initialPluginJobs(),
  };
  for (const job of ready.jobs) {
    const last = ready.runs.find((r) => r.summary.job_id === job.id);
    if (last) job.last_run = last.summary;
  }
  switch (scenario) {
    case "fresh":
      return {
        ...ready,
        users: [],
        passwords: {},
        currentUserId: undefined,
        setupCompletedAt: undefined,
        setupCode: MOCK_SETUP_CODE,
        sessions: [],
        apiKeys: [],
        meta: {
          managed_by_env: false,
          check: {
            configured: false,
            reachable: false,
            key_valid: false,
            admin_scope: false,
            ready: false,
            problem: "Connect the metadata service: enter its URL and an admin API key.",
            providers: [],
            checked_at: new Date().toISOString(),
          },
        },
        plugins: [],
        pluginConfigs: {},
        sources: [],
        packages: {},
        origins: {},
        metaSyncRuns: [],
        invites: [],
      };
    case "slow-pages":
      return { ...ready, slowPages: true };
    case "big-store":
      return { ...ready, packages: { [storePlugin.id]: initialPackages(1_500) } };
    case "signed-out":
      return { ...ready, currentUserId: undefined };
    case "user":
      return { ...ready, currentUserId: readerUser.id };
    case "sso":
    case "sso-signed-out":
    case "sso-admins":
      return {
        ...ready,
        users: [...ready.users, clone(ssoUser)],
        oidc: initialOidc(scenario === "sso-admins" ? { password: "admins" } : {}),
        identities: initialIdentities(readerUser.id),
        ...(scenario === "sso" ? {} : { currentUserId: undefined }),
      };
    case "degraded":
      return {
        ...ready,
        meta: {
          ...ready.meta,
          check: {
            ...ready.meta.check,
            ready: false,
            problem: "No metadata provider has entries yet. Start a sync of a provider and check again.",
            providers: [{ id: "example-provider", health: "ok", records: 0 }],
          },
        },
      };
    case "silent-source":
      return { ...ready, importFaults: { unanswered: [33], silent: [0, 1, 2], stillSilent: [2], busy: 2 } };
    case "busy-covers":
      // Each cover of a source is refused twice; the second series' every time.
      return { ...ready, coverFaults: { refuse: 2, dead: ["/series/1001"], asked: {} } };
    case "resting-source": {
      const rest = (kind: string, waiting: number): S["QueueRest"] => ({
        kind,
        limit_key: "source:example:1002",
        source_id: "example:1002",
        since: new Date(Date.now() - 3 * 3_600_000).toISOString(),
        reason: "The site's answer couldn't be read.",
        next_try_at: new Date(Date.now() + 20 * 60_000).toISOString(),
        waiting,
      });
      return {
        ...ready,
        resting: [rest("match.source", 1), rest("update.series", 312)],
        updates: { ...ready.updates, waiting: 312 },
      };
    }
    case "updating":
      return { ...ready, updates: { ...ready.updates, runs: seedRuns(adminUser.id) } };
    case "big-update":
      return { ...ready, updates: { ...ready.updates, runs: [bigRun()] } };
    case "joins":
      seedJoins(ready);
      return ready;
    case "matching":
      seedMatching(ready, adminUser.id);
      return ready;
    case "matching-fixer": {
      const fixer = ready.users.find((u) => u.id === readerUser.id);
      if (fixer) Object.assign(fixer.grants, { may_manage_matches: true, all_sources: true });
      seedMatching(ready, readerUser.id);
      return { ...ready, currentUserId: readerUser.id };
    }
    default:
      return ready;
  }
}

const STORAGE_KEY = "panelarr.mock.db";
const SCENARIO_KEY = "panelarr.mock.scenario";

let current: MockDb = createDb();

export function db(): MockDb {
  return current;
}

export function resetDb(scenario: Scenario = "ready"): void {
  current = createDb(scenario);
  syncSessionCookie();
}

/** The server's are new with every session; here each user has one. */
export function csrfToken(userId: string | undefined): string {
  return userId === undefined || userId === adminUser.id ? "mock-csrf-token" : `mock-csrf-token-${userId}`;
}

/**
 * Like the real server, a signed-in browser has the readable CSRF cookie next to the session
 * cookie (the app uses it as a hint that a session exists).
 */
export function syncSessionCookie(): void {
  if (typeof document === "undefined") return;
  // biome-ignore lint/suspicious/noDocumentCookie: the mock plays the server, which sets this cookie
  document.cookie = current.currentUserId
    ? `panelarr_csrf=${csrfToken(current.currentUserId)}; Path=/; SameSite=Lax`
    : "panelarr_csrf=; Path=/; Max-Age=0; SameSite=Lax";
}

/** Saves the state for the next page load (browser only). Call after every change. */
export function commit(): void {
  if (typeof sessionStorage === "undefined" || !persisting) return;
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Storage full or blocked: the state lasts until the page reloads.
  }
}

let persisting = false;

/** Browser: restore the tab's state, or start the scenario named in `?mock=`. */
export function loadBrowserDb(): Scenario {
  persisting = true;
  const asked = new URLSearchParams(location.search).get("mock");
  try {
    if (asked && (SCENARIOS as readonly string[]).includes(asked)) {
      sessionStorage.setItem(SCENARIO_KEY, asked);
      resetDb(asked as Scenario);
      commit();
      return asked as Scenario;
    }
    const saved = sessionStorage.getItem(STORAGE_KEY);
    if (saved) current = JSON.parse(saved) as MockDb;
    else resetDb("ready");
    // A page load changes no cookie: a session another tab signed in to since stays the browser's.
    const cookie = readCookie(CSRF_COOKIE);
    if (!current.users.some((user) => cookie === csrfToken(user.id))) syncSessionCookie();
    return (sessionStorage.getItem(SCENARIO_KEY) as Scenario | null) ?? "ready";
  } catch {
    return "ready";
  }
}

export function currentUser(): S["User"] | undefined {
  // Every tab has a mock server of its own, but a browser has one session: who signed in last, in
  // any tab, as the cookie they share says.
  if (persisting) {
    const token = readCookie(CSRF_COOKIE);
    const user = current.users.find((u) => token === csrfToken(u.id));
    if (user) return user;
  }
  return current.users.find((user) => user.id === current.currentUserId);
}

/** Whether a request names this user's session. Tests outside a browser switch users without one. */
export function ownsSession(user: S["User"], request: Request): boolean {
  return !persisting || request.headers.get(CSRF_HEADER) === csrfToken(user.id);
}

export function newId(): string {
  return crypto.randomUUID();
}
