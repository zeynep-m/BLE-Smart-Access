type Tokens = {
  accessToken: string;
  refreshToken: string;
};

type Session<User> = Tokens & { user: User };

type Result<User> =
  | { kind: "authenticated"; session: Session<User> }
  | { kind: "signed-out"; message: string | null };

type SessionDependencies<User> = {
  getTokens: () => Promise<Tokens | null>;
  saveTokens: (tokens: Tokens) => Promise<void>;
  clearTokens: () => Promise<void>;
  isRefreshInProgress: () => Promise<boolean>;
  markRefreshInProgress: () => Promise<void>;
  clearRefreshInProgress: () => Promise<void>;
  refresh: (refreshToken: string) => Promise<Session<User>>;
  isInvalidRefresh: (error: unknown) => boolean;
};

const interruptedMessage =
  "Your session could not be restored safely. Please sign in again.";
const expiredMessage = "Your session has expired. Please sign in again.";

export function createSessionManager<User>(deps: SessionDependencies<User>) {
  let restoring: Promise<Result<User>> | null = null;
  let refreshing: Promise<Result<User>> | null = null;

  async function performRefresh(refreshToken: string): Promise<Result<User>> {
    await deps.markRefreshInProgress();
    try {
      const session = await deps.refresh(refreshToken);
      await deps.saveTokens(session);
      await deps.clearRefreshInProgress();
      return { kind: "authenticated", session };
    } catch (error) {
      await deps.clearTokens();
      return {
        kind: "signed-out",
        message: deps.isInvalidRefresh(error) ? expiredMessage : interruptedMessage,
      };
    }
  }

  function refresh(refreshToken: string): Promise<Result<User>> {
    if (refreshing) return refreshing;

    const operation = performRefresh(refreshToken);
    refreshing = operation;
    void operation.then(
      () => { refreshing = null; },
      () => { refreshing = null; },
    );
    return operation;
  }

  async function performRestore(): Promise<Result<User>> {
    if (await deps.isRefreshInProgress()) {
      await deps.clearTokens();
      return { kind: "signed-out", message: interruptedMessage };
    }
    const tokens = await deps.getTokens();
    if (!tokens) return { kind: "signed-out", message: null };
    return refresh(tokens.refreshToken);
  }

  function restore(): Promise<Result<User>> {
    if (restoring) return restoring;

    const operation = performRestore();
    restoring = operation;
    void operation.then(
      () => { restoring = null; },
      () => { restoring = null; },
    );
    return operation;
  }

  return { restore, refresh };
}
