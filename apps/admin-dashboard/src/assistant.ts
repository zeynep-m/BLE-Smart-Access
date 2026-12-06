export type AssistantAnswer = {
  answer: string;
  conversationId: string;
  functionsUsed: string[];
  data: Record<string, unknown>[];
  grounded?: boolean;
};

export class AssistantError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function askAssistant(token: string, question: string, signal?: AbortSignal): Promise<AssistantAnswer> {
  const text = question.trim();
  if (!text || text.length > 1000) throw new AssistantError("Enter a question of 1 to 1000 characters.");
  let response: Response;
  try {
    response = await fetch("/api/v1/assistant/query", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ question: text }),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new AssistantError("Cannot reach the server. Please try again.");
  }
  if (!response.ok) {
    if (response.status === 401) throw new AssistantError("Your session is no longer valid. Sign in again.", 401);
    if (response.status === 403) throw new AssistantError("You no longer have permission to use the assistant.", 403);
    if (response.status === 400) throw new AssistantError("The server could not accept this question.", 400);
    if (response.status === 429) throw new AssistantError("Too many questions. Please wait a minute and try again.", 429);
    if (response.status === 503) throw new AssistantError("The assistant is unavailable. Please try again later.", 503);
    throw new AssistantError("Could not get an assistant response. Please try again.", response.status);
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new AssistantError("The server returned an invalid assistant response.");
  }
  if (!isRecord(value) || typeof value.answer !== "string" ||
      typeof value.conversationId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.conversationId) ||
      (value.functionsUsed !== undefined && (!Array.isArray(value.functionsUsed) || !value.functionsUsed.every((item: unknown) => typeof item === "string"))) ||
      (value.data !== undefined && value.data !== null && (!Array.isArray(value.data) || !value.data.every(isRecord))) ||
      (value.grounded !== undefined && typeof value.grounded !== "boolean")) {
    throw new AssistantError("The server returned an invalid assistant response.");
  }
  return {
    answer: value.answer,
    conversationId: value.conversationId,
    functionsUsed: value.functionsUsed ?? [],
    data: value.data ?? [],
    grounded: value.grounded,
  };
}
