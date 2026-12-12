/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantView } from "./AssistantView";

const response = {
  answer: "One denied record.",
  conversationId: "c01e7cbf-ff83-46f6-bbe6-90c6a9c74a30",
  functionsUsed: ["count_events"],
  data: [{ denied: 1 }],
  grounded: false,
};

const originalShow = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "show");
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
let showDialog: ReturnType<typeof vi.fn>;

beforeEach(() => {
  showDialog = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  });
  Object.defineProperty(HTMLDialogElement.prototype, "show", { configurable: true, value: showDialog });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function (this: HTMLDialogElement) {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalShow) Object.defineProperty(HTMLDialogElement.prototype, "show", originalShow);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, "show");
  if (originalClose) Object.defineProperty(HTMLDialogElement.prototype, "close", originalClose);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

describe("AssistantView", () => {
  it("hides the launcher in the Viewer role preview", () => {
    const { container } = render(
      <AssistantView token="token" onUnauthorized={vi.fn()} canUse={false} />,
    );

    expect(container.querySelector(".assistant-launcher")).toBeNull();
  });

  it("opens modelessly, restores focus, and keeps a pending request alive when closed", async () => {
    let resolveResponse!: (value: Response) => void;
    let requestInit: RequestInit | undefined;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      requestInit = init;
      return new Promise<Response>((resolve) => { resolveResponse = resolve; });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AssistantView token="token" onUnauthorized={vi.fn()} canUse />);

    fireEvent.click(screen.getByRole("button", { name: "Ask the access assistant" }));
    const dialog = screen.getByRole("dialog", { name: "Ask the assistant" }) as HTMLDialogElement;
    await waitFor(() => expect(dialog.open).toBe(true));
    expect(showDialog).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(screen.getByLabelText("Your question"));
    fireEvent.click(document.body);
    expect(dialog.open).toBe(true);

    fireEvent.change(screen.getByLabelText("Your question"), { target: { value: "How many denials?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole("button", { name: "Close assistant" }));
    await waitFor(() => expect(dialog.open).toBe(false));
    expect(requestInit?.signal?.aborted).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Ask the access assistant" }));

    await act(async () => {
      resolveResponse(new Response(JSON.stringify(response)));
    });
    expect(dialog.open).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Ask the access assistant" }));

    expect(await screen.findByText("One denied record.")).toBeTruthy();
    expect(screen.getByText("The assistant could not ground this answer in the function results. Do not rely on it without checking the records.")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "denied" })).toBeTruthy();
    expect(screen.getByRole("cell", { name: "1" })).toBeTruthy();
  });

  it("allows retry after a token change cancels a pending question", async () => {
    let resolveFirst!: (value: Response) => void;
    let resolveSecond!: (value: Response) => void;
    let requestCount = 0;
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>((resolve) => {
      if (++requestCount === 1) resolveFirst = resolve;
      else resolveSecond = resolve;
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<AssistantView token="old-token" onUnauthorized={vi.fn()} canUse />);

    fireEvent.click(screen.getByRole("button", { name: "Ask the access assistant" }));
    fireEvent.change(screen.getByLabelText("Your question"), { target: { value: "How many denials?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    rerender(<AssistantView token="new-token" onUnauthorized={vi.fn()} canUse />);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Close assistant" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask the access assistant" }));
    expect((screen.getByLabelText("Your question") as HTMLTextAreaElement).disabled).toBe(false);
    expect((screen.getByLabelText("Your question") as HTMLTextAreaElement).value).toBe("How many denials?");
    expect((screen.getByRole("button", { name: "Ask" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("alert").textContent).toContain("Please ask again");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({ Authorization: "Bearer new-token" });
    await act(async () => { resolveFirst(new Response(JSON.stringify(response))); });
    expect((screen.getByLabelText("Your question") as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.queryByText("One denied record.")).toBeNull();
    await act(async () => { resolveSecond(new Response(JSON.stringify(response))); });
    expect(screen.getByText("One denied record.")).toBeTruthy();
    expect((screen.getByLabelText("Your question") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("shows a retry message when the question receives a 401 before the token changes", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(response)));
    vi.stubGlobal("fetch", fetchMock);
    const onUnauthorized = vi.fn();
    const { rerender } = render(<AssistantView token="old-token" onUnauthorized={onUnauthorized} canUse />);

    fireEvent.click(screen.getByRole("button", { name: "Ask the access assistant" }));
    fireEvent.change(screen.getByLabelText("Your question"), { target: { value: "How many denials?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Please ask again");
    expect(onUnauthorized).toHaveBeenCalledWith("old-token");

    rerender(<AssistantView token="new-token" onUnauthorized={onUnauthorized} canUse />);
    fireEvent.click(screen.getByRole("button", { name: "Close assistant" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask the access assistant" }));
    expect(screen.getByRole("alert").textContent).toContain("Please ask again");
    expect((screen.getByLabelText("Your question") as HTMLTextAreaElement).value).toBe("How many denials?");
    expect(fetchMock).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText("One denied record.")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({ Authorization: "Bearer new-token" });
  });
});
