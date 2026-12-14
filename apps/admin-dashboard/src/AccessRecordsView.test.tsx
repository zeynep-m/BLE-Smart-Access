/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessLog, LogQuery } from "./accessLogs";

const monitor = vi.hoisted(() => ({ queries: [] as LogQuery[], logs: [] as unknown[], refresh: () => {} }));
vi.mock("./accessLogs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./accessLogs")>();
  return {
    ...actual,
    monitorAccessLogs: (_token: string, query: LogQuery, callbacks: { onConnection: (s: "live") => void; onLoading: (l: boolean) => void; onPage: (p: { logs: unknown[]; nextCursor: null }) => void }) => {
      monitor.queries.push(query);
      queueMicrotask(() => {
        callbacks.onConnection("live");
        callbacks.onPage({ logs: monitor.logs, nextCursor: null });
        callbacks.onLoading(false);
      });
      return { refresh: monitor.refresh, stop: () => {} };
    },
  };
});
const { AccessRecordsView } = await import("./AccessRecordsView");

const pending: AccessLog = {
  id: "evt-1", occurredAt: "2026-12-01T12:00:00Z", receivedAt: "2026-12-01T12:05:00Z", userId: "u1", userName: "Ada",
  doorId: "d1", doorName: "Lab", decision: "GRANTED", reasonCode: "OK", source: "device", reviewStatus: "pending", riskScore: null,
};

beforeEach(() => {
  monitor.queries = [];
  monitor.logs = [pending];
  monitor.refresh = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openDetails() {
  fireEvent.click(await screen.findByRole("button", { name: "Details" }));
  return screen.getByRole("complementary", { name: "Access record details" });
}

describe("AccessRecordsView offline review", () => {
  it("filters by review status", async () => {
    render(<AccessRecordsView token="t" onUnauthorized={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Review"), { target: { value: "pending" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(monitor.queries.at(-1)).toMatchObject({ reviewStatus: "pending" }));
    expect(screen.getAllByText("Needs review").length).toBeGreaterThan(0);
  });

  it("lets administrators approve a pending offline access with a note", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ...pending, reviewStatus: "approved" })));
    vi.stubGlobal("fetch", fetchMock);
    render(<AccessRecordsView token="t" canReview onUnauthorized={vi.fn()} />);
    const details = await openDetails();
    fireEvent.change(within(details).getByLabelText("Note (optional)"), { target: { value: "Known staff member" } });
    fireEvent.click(within(details).getByRole("button", { name: "Approve" }));
    expect(await within(details).findByText("Review saved: approved.")).toBeTruthy();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ reviewStatus: "approved", note: "Known staff member" });
    expect(within(details).getByText("Approved")).toBeTruthy();
    expect(within(details).queryByRole("button", { name: "Flag" })).toBeNull();
    expect(monitor.refresh).toHaveBeenCalled();
  });

  it("asks to retry after a 401 and reports the session", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    const onUnauthorized = vi.fn();
    render(<AccessRecordsView token="old" canReview onUnauthorized={onUnauthorized} />);
    const details = await openDetails();
    fireEvent.click(within(details).getByRole("button", { name: "Flag" }));
    expect((await within(details).findByRole("alert")).textContent).toMatch(/not saved.*try again/i);
    expect(onUnauthorized).toHaveBeenCalledWith("old");
  });

  it("hides review actions from viewers and for records that need no review", async () => {
    render(<AccessRecordsView token="t" onUnauthorized={vi.fn()} />);
    let details = await openDetails();
    expect(within(details).queryByRole("button", { name: "Approve" })).toBeNull();
    cleanup();
    monitor.logs = [{ ...pending, reviewStatus: "not_required" }];
    render(<AccessRecordsView token="t" canReview onUnauthorized={vi.fn()} />);
    details = await openDetails();
    expect(within(details).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(details).getByText("Not required")).toBeTruthy();
  });
});
