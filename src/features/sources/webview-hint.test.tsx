// SPDX-License-Identifier: GPL-3.0-or-later

import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { components } from "@/api/schema.gen";
import { WebviewHint } from "@/features/sources/webview-hint";
import { db, resetDb } from "@/mocks/db";
import { renderApp } from "@/test/render";

type Source = Pick<components["schemas"]["SourceInfo"], "capabilities" | "health">;

const source = (capabilities: string[], health: Source["health"] = { status: "unknown" }): Source => ({
  capabilities,
  health,
});

describe("WebviewHint", () => {
  it("says a source needs a browser service, and what an admin can do", () => {
    render(<WebviewHint source={source(["search", "needs_webview"])} />);
    expect(screen.getByText("Needs a browser service.")).toBeInTheDocument();
    expect(screen.getByText(/Some or all of this source won't work without it/)).toBeInTheDocument();
    expect(screen.getByText(/Set up the optional browser service for its plugin/)).toBeInTheDocument();
    expect(screen.getByText(/Panelarr itself works without it/)).toBeInTheDocument();
    expect(screen.queryByText(/didn't answer/)).not.toBeInTheDocument();
  });

  it("says the browser service was set up but didn't answer at the last check", () => {
    render(<WebviewHint source={source(["search"], { status: "failing", reason: "WEBVIEW_UNAVAILABLE" })} />);
    expect(screen.getByText("The browser service didn't answer.")).toBeInTheDocument();
    expect(screen.getByText(/couldn't be reached when this source was last checked/)).toBeInTheDocument();
    expect(screen.getByText(/Check that it's running, then check the source again/)).toBeInTheDocument();
    expect(screen.queryByText("Needs a browser service.")).not.toBeInTheDocument();
  });

  it("shows only the needs hint when a leftover WEBVIEW_UNAVAILABLE comes with the capability", () => {
    render(<WebviewHint source={source(["needs_webview"], { status: "failing", reason: "WEBVIEW_UNAVAILABLE" })} />);
    expect(screen.getByText("Needs a browser service.")).toBeInTheDocument();
    expect(screen.queryByText("The browser service didn't answer.")).not.toBeInTheDocument();
  });

  it("shows nothing for a source that neither needs nor fails on a browser", () => {
    const { container } = render(<WebviewHint source={source(["search"], { status: "ok" })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows nothing for the old NEEDS_WEBVIEW reason without the capability", () => {
    const { container } = render(
      <WebviewHint source={source(["search"], { status: "failing", reason: "NEEDS_WEBVIEW" })} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("gives its title in words, so a reader of the page is told without colour", () => {
    render(<WebviewHint source={source(["needs_webview"])} />);
    expect(screen.getByText("Needs a browser service.")).toBeVisible();
  });
});

describe("WebviewHint on the admin pages", () => {
  beforeEach(() => resetDb());

  it("shows a source that needs a browser on its admin page", async () => {
    const example = db().sources.find((s) => s.id === "example:1001");
    if (!example) throw new Error("fixture missing");
    example.capabilities = [...example.capabilities, "needs_webview"];
    await renderApp("/admin/sources/example:1001");
    expect(await screen.findByText("Needs a browser service.")).toBeInTheDocument();
  });

  it("shows the unanswered browser service on a source's admin page", async () => {
    const example = db().sources.find((s) => s.id === "example:1001");
    if (!example) throw new Error("fixture missing");
    example.health = { status: "failing", reason: "WEBVIEW_UNAVAILABLE", checked_at: "2026-10-11T08:00:00Z" };
    await renderApp("/admin/sources/example:1001");
    expect(await screen.findByText("The browser service didn't answer.")).toBeInTheDocument();
    expect(screen.queryByText("Needs a browser service.")).not.toBeInTheDocument();
  });

  it("shows the unanswered browser service in the plugin's source health list", async () => {
    // Only plugins with health checks list their sources here; the mock "stores" plugin has them.
    const store = db().sources.find((s) => s.plugin_id === "stores");
    if (!store) throw new Error("fixture missing");
    store.present = true;
    store.health = { status: "failing", reason: "WEBVIEW_UNAVAILABLE", checked_at: "2026-10-11T08:00:00Z" };
    await renderApp("/admin/plugins/stores?tab=sources");
    expect(await screen.findByText("The browser service didn't answer.")).toBeInTheDocument();
    expect(screen.queryByText("Needs a browser service.")).not.toBeInTheDocument();
  });

  it("shows the needs hint in the plugin's source health list", async () => {
    const store = db().sources.find((s) => s.plugin_id === "stores");
    if (!store) throw new Error("fixture missing");
    store.present = true;
    store.capabilities = [...store.capabilities, "needs_webview"];
    store.health = { status: "ok", checked_at: "2026-10-11T08:00:00Z" };
    await renderApp("/admin/plugins/stores?tab=sources");
    expect(await screen.findByText("Needs a browser service.")).toBeInTheDocument();
    expect(screen.queryByText("The browser service didn't answer.")).not.toBeInTheDocument();
  });

  it("shows nothing new for the old NEEDS_WEBVIEW reason without the capability", async () => {
    const example = db().sources.find((s) => s.id === "example:1001");
    if (!example) throw new Error("fixture missing");
    example.health = { status: "failing", reason: "NEEDS_WEBVIEW", checked_at: "2026-10-11T08:00:00Z" };
    await renderApp("/admin/sources/example:1001");
    expect(await screen.findByRole("heading", { name: "Example Source" })).toBeInTheDocument();
    expect(screen.queryByText(/browser service/)).not.toBeInTheDocument();
  });

  it("badges a source that needs a browser on Admin → Sources, and only that one", async () => {
    const example = db().sources.find((s) => s.id === "example:1001");
    if (!example) throw new Error("fixture missing");
    example.capabilities = [...example.capabilities, "needs_webview"];
    await renderApp("/admin/sources");
    expect(await screen.findByRole("link", { name: "Example Source" })).toBeInTheDocument();
    expect(screen.getAllByText("Needs a browser")).toHaveLength(1);
  });

  it("has no browser badge on Admin → Sources without the capability", async () => {
    const example = db().sources.find((s) => s.id === "example:1001");
    if (!example) throw new Error("fixture missing");
    example.health = { status: "failing", reason: "WEBVIEW_UNAVAILABLE", checked_at: "2026-10-11T08:00:00Z" };
    await renderApp("/admin/sources");
    expect(await screen.findByRole("link", { name: "Example Source" })).toBeInTheDocument();
    expect(screen.queryByText("Needs a browser")).not.toBeInTheDocument();
  });

  it("is never shown to readers, who can't open admin source pages", async () => {
    resetDb("user");
    const example = db().sources.find((s) => s.id === "example:1001");
    if (!example) throw new Error("fixture missing");
    example.capabilities = [...example.capabilities, "needs_webview"];
    const { router } = await renderApp("/admin/sources/example:1001");
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(screen.queryByText(/browser service/)).not.toBeInTheDocument();
  });
});
