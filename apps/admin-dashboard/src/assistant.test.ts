import { afterEach, describe, expect, it, vi } from "vitest";
import { askAssistant } from "./assistant";

const response = {
  answer: "One denied record.",
  conversationId: "c01e7cbf-ff83-46f6-bbe6-90c6a9c74a30",
  functionsUsed: ["count_events"],
  data: [{ denied: 1 }],
  grounded: true,
};

afterEach(() => vi.unstubAllGlobals());

describe("assistant API", () => {
  it("sends a trimmed independent question with a bearer token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(response)));
    vi.stubGlobal("fetch", fetchMock);
    expect(await askAssistant("token", "  How many denials?  ")).toEqual(response);
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/assistant/query", expect.objectContaining({
      method: "POST",
      headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ question: "How many denials?" }),
    }));
  });

  it("accepts optional fields without inventing a grounding status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      answer: "I can help with records.", conversationId: response.conversationId,
    }))));
    expect(await askAssistant("token", "Help")).toEqual({
      answer: "I can help with records.", conversationId: response.conversationId,
      functionsUsed: [], data: [], grounded: undefined,
    });
  });

  it("rejects empty or oversized questions before making a request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(askAssistant("token", "  ")).rejects.toThrow("1 to 1000");
    await expect(askAssistant("token", "x".repeat(1001))).rejects.toThrow("1 to 1000");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects malformed answers and distinguishes auth, rate and availability errors", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...response, grounded: "true" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...response, data: [null] })))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 })));
    await expect(askAssistant("token", "question")).rejects.toThrow("invalid assistant response");
    await expect(askAssistant("token", "question")).rejects.toThrow("invalid assistant response");
    for (const status of [401, 403, 429, 503]) {
      await expect(askAssistant("token", "question")).rejects.toMatchObject({ status });
    }
  });

  it("propagates cancellation instead of reporting a network error", async () => {
    const controller = new AbortController();
    controller.abort();
    const aborted = new DOMException("Aborted", "AbortError");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(aborted));
    await expect(askAssistant("token", "question", controller.signal)).rejects.toBe(aborted);
  });
});
