import { afterEach, describe, expect, it, vi } from "vitest";
import { changedUserFields, createUser, deactivateUser, listUsers, updateUser, UserApiError, type User } from "./users";

const user: User = {
  id: "6f1d0c2e-8a3b-4c1e-9d7a-2b5e4f6a8c01",
  fullName: "Ada Admin",
  email: "ada@example.com",
  role: "admin",
  status: "active",
};

afterEach(() => vi.unstubAllGlobals());

describe("user API", () => {
  it("only sends edited fields and treats unchanged or whitespace-only edits as no-ops", async () => {
    expect(changedUserFields(user, { fullName: " Ada Admin ", role: "admin", status: "active" })).toEqual({});
    const changes = changedUserFields(user, { fullName: " Ada New ", role: "admin", status: "active" });
    expect(changes).toEqual({ fullName: "Ada New" });
    expect(changedUserFields(user, { fullName: user.fullName, role: "user", status: "disabled" }))
      .toEqual({ role: "user", status: "disabled" });

    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ...user, fullName: "Ada New", role: "user", status: "disabled" })));
    vi.stubGlobal("fetch", fetchMock);
    await updateUser("token", user.id, changes);
    expect(fetchMock.mock.calls[0][1].body).toBe(JSON.stringify({ fullName: "Ada New" }));
  });

  it("requests a filtered page with the access token and returns the next cursor", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [user], page: { limit: 50, nextCursor: "next+cursor" },
    })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(listUsers("token", { search: "Ada Smith", status: "active", cursor: "old+cursor" }))
      .resolves.toEqual({ users: [user], nextCursor: "next+cursor" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/users?limit=50&q=Ada+Smith&status=active&cursor=old%2Bcursor",
      expect.objectContaining({ method: "GET", headers: { Authorization: "Bearer token" }, credentials: "same-origin" }),
    );
  });

  it("sends create, edit and deactivate requests using the backend contract", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(user), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...user, fullName: "Ada New" })))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const create = { fullName: "Ada Admin", email: "ada@example.com", role: "admin" as const, initialPassword: "password123" };
    const update = { fullName: "Ada New", role: "admin" as const, status: "active" as const };
    await createUser("token", create);
    await updateUser("token", user.id, update);
    await deactivateUser("token", user.id);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST", body: JSON.stringify(create) });
    expect(fetchMock.mock.calls[1]).toEqual([`/api/v1/users/${user.id}`, expect.objectContaining({ method: "PATCH", body: JSON.stringify(update) })]);
    expect(fetchMock.mock.calls[2]).toEqual([`/api/v1/users/${user.id}`, expect.objectContaining({ method: "DELETE" })]);
  });

  it("does not accept malformed user lists or users", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [], page: {} })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ ...user, status: "unknown" }], page: { nextCursor: null } })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(listUsers("token", { search: "", status: "", cursor: null })).rejects.toThrow("invalid user list");
    await expect(listUsers("token", { search: "", status: "", cursor: null })).rejects.toThrow("invalid user response");
  });

  it("preserves unauthorized and conflict responses", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "A user with this email already exists" } }), { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(listUsers("token", { search: "", status: "", cursor: null })).rejects.toMatchObject({ status: 401 });
    await expect(deactivateUser("token", user.id)).rejects.toThrow("already exists");
  });

  it("marks lost or malformed mutation responses as uncertain, not as success", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(new Response("not JSON", { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const input = { fullName: "Ada", email: "ada@example.com", role: "user" as const, initialPassword: "password123" };
    for (let i = 0; i < 3; i++) {
      await expect(createUser("token", input)).rejects.toMatchObject({
        message: expect.stringContaining("may have succeeded"),
        outcomeUnknown: true,
      } satisfies Partial<UserApiError>);
    }
  });
});
