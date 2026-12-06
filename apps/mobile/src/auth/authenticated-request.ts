type Tokens = { accessToken: string; refreshToken: string };
type RefreshResult =
  | { kind: "authenticated"; session: Tokens }
  | { kind: "signed-out"; message: string | null };

type Dependencies = {
  getTokens: () => Promise<Tokens | null>;
  refresh: (token: string) => Promise<RefreshResult>;
  signedOut: (message: string | null) => void;
};

export function createAuthenticatedRequests(deps: Dependencies) {
  let pending: Promise<void> = Promise.resolve();
  let generation = 0;

  // Token rotation and login/logout must not overlap, even if a screen cancels its request.
  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  function invalidate() {
    generation += 1;
  }

  async function request(
    send: (accessToken: string) => Promise<Response>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const current = generation;
    const check = () => {
      if (current !== generation || signal?.aborted) {
        throw new Error("Request cancelled.");
      }
    };
    const tokens = await exclusive(async () => {
      check();
      const stored = await deps.getTokens();
      check();
      if (!stored) {
        deps.signedOut("Your session has expired. Please sign in again.");
        throw new Error("Your session has expired. Please sign in again.");
      }
      return stored;
    });
    const response = await send(tokens.accessToken);
    check();
    if (response.status !== 401) return response;

    const accessToken = await exclusive(async () => {
      check();
      const stored = await deps.getTokens();
      check();
      if (!stored) {
        deps.signedOut("Your session has expired. Please sign in again.");
        throw new Error("Your session has expired. Please sign in again.");
      }
      if (stored.accessToken !== tokens.accessToken) return stored.accessToken;
      const result = await deps.refresh(stored.refreshToken);
      if (current !== generation) throw new Error("Request cancelled.");
      if (result.kind === "signed-out") {
        deps.signedOut(result.message);
        throw new Error(result.message ?? "Your session has expired. Please sign in again.");
      }
      check();
      return result.session.accessToken;
    });
    const retried = await send(accessToken);
    check();
    return retried;
  }

  return { request, exclusive, invalidate };
}
