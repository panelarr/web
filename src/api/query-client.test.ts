// SPDX-License-Identifier: GPL-3.0-or-later

import { http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { mockUrl, problem } from "@/mocks/op";
import { server } from "@/test/server";
import { $api } from "./client";
import { ApiError } from "./errors";
import { createQueryClient, shouldRetry, shouldRetryOptionalMeta } from "./query-client";

const err = (status: number) => new ApiError({ status, code: "x", title: "x" });

describe("shouldRetry", () => {
  it("retries network failures and server errors, twice at most", () => {
    expect(shouldRetry(0, err(0))).toBe(true);
    expect(shouldRetry(1, err(502))).toBe(true);
    expect(shouldRetry(2, err(502))).toBe(false);
  });

  it("doesn't retry server errors that won't fix themselves", () => {
    const failed = (code: string) => new ApiError({ status: 502, code, title: "x" });
    expect(shouldRetry(0, failed("source_failed"))).toBe(false);
    expect(shouldRetry(0, failed("meta_key_rejected"))).toBe(false);
    expect(shouldRetry(0, failed("http_502"))).toBe(true);
  });

  it("never repeats meta_unavailable for the extras a page can do without, but repeats other 5xx", () => {
    const failed = new ApiError({ status: 503, code: "meta_unavailable", title: "x" });
    expect(shouldRetryOptionalMeta(0, failed)).toBe(false);
    expect(shouldRetryOptionalMeta(0, err(503))).toBe(true);
  });

  it.each([
    ["repeats meta_unavailable that failed at once", 0, 3],
    ["doesn't repeat meta_unavailable that took 30 s", 30_000, 1],
  ])("%s", async (_name, took, requests) => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    let asked = 0;
    server.use(
      http.get(mockUrl("/system/meta/network"), () => {
        asked++;
        now += took;
        return problem(503, "meta_unavailable", "Metadata service unavailable");
      }),
    );
    const query = createQueryClient().fetchQuery({
      ...$api.queryOptions("get", "/system/meta/network"),
      retryDelay: 0,
    });
    await expect(query).rejects.toMatchObject({ code: "meta_unavailable" });
    expect(asked).toBe(requests);
    clock.mockRestore();
  });

  it("never retries client errors or unknown failures", () => {
    expect(shouldRetry(0, err(400))).toBe(false);
    expect(shouldRetry(0, err(401))).toBe(false);
    expect(shouldRetry(0, err(429))).toBe(false);
    expect(shouldRetry(0, new Error("bug"))).toBe(false);
  });
});
