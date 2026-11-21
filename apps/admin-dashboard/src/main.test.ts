import { describe, expect, it } from "vitest";
import { dashboardTitle } from "./config";

describe("admin dashboard foundation", () => {
  it("defines the dashboard title", () => {
    expect(dashboardTitle).toBe("BLE Smart Access");
  });

  it("uses the project brand name consistently", () => {
    expect(dashboardTitle).not.toBe("");
  });
});
