// SPDX-License-Identifier: GPL-3.0-or-later

// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { deliberatePress } from "./deliberate-press";

let clock = 0;
const opener = document.body.appendChild(document.createElement("button"));
const confirm = document.body.appendChild(document.createElement("button"));

function press(target: Element, after: number, x = 100, y = 500) {
  clock += after;
  const down = new MouseEvent("pointerdown", { bubbles: true, clientX: x, clientY: y });
  Object.defineProperty(down, "timeStamp", { value: clock });
  target.dispatchEvent(down);
}

/** Whether a click on the confirm button, now, is let through. */
function taken(detail = 1) {
  const event = {
    currentTarget: confirm,
    detail,
    timeStamp: clock + 10,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
  deliberatePress(event);
  return event.preventDefault.mock.calls.length === 0;
}

describe("deliberatePress", () => {
  it("refuses the taps that carry on from the one that asked", () => {
    press(opener, 5_000);
    for (const after of [80, 150, 300]) {
      press(confirm, after, 110, 505);
      expect(taken()).toBe(false);
    }
  });

  it("takes a press after a pause, or somewhere else however soon", () => {
    press(opener, 5_000);
    press(confirm, 700);
    expect(taken()).toBe(true);
    press(opener, 5_000);
    press(confirm, 100, 100, 700);
    expect(taken()).toBe(true);
  });

  it("takes one press of a double click on the button itself", () => {
    press(confirm, 5_000);
    expect(taken()).toBe(true);
    press(confirm, 100);
    expect(taken(2)).toBe(false);
  });

  it("refuses a second press however long it is held", () => {
    press(opener, 5_000);
    press(confirm, 100);
    // Let go well after a run would have ended.
    clock += 650;
    const up = new MouseEvent("pointerup", { bubbles: true });
    Object.defineProperty(up, "timeStamp", { value: clock });
    confirm.dispatchEvent(up);
    expect(taken()).toBe(false);
  });

  it("leaves the keyboard and presses without a position alone", () => {
    press(opener, 5_000);
    expect(taken(0)).toBe(true);
    press(confirm, 100, 0, 0);
    expect(taken()).toBe(true);
  });
});
