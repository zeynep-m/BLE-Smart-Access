/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from "vitest";
import { holdNavigation, keepHeldPage } from "./navigationGuard";

afterEach(() => {
  holdNavigation(null);
  window.history.replaceState(null, "", "#");
});

describe("navigation guard", () => {
  it("lets the page change when nothing is held", () => {
    window.history.replaceState(null, "", "#users");
    expect(keepHeldPage()).toBe(false);
    expect(window.location.hash).toBe("#users");
  });

  it("puts the held page back without a new history entry", () => {
    holdNavigation("#doors");
    window.history.replaceState(null, "", "#users");
    const entries = window.history.length;
    expect(keepHeldPage()).toBe(true);
    expect(window.location.hash).toBe("#doors");
    expect(window.history.length).toBe(entries);
    expect(keepHeldPage()).toBe(false);
  });
});
