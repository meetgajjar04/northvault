import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ApiError,
  apiFetch,
  clearTokens,
  filesApi,
  loginRequest,
  logoutRequest,
  refreshSession,
  setTokens,
  subscribeSessionExpired,
} from "@/lib/api";
import type { TokenResponse, User } from "@/lib/types";

const user: User = {
  id: "usr_1",
  email: "ada@example.com",
  name: "Ada Lovelace",
  storage_used_bytes: 10,
  storage_quota_bytes: 1000,
  vault_initialized: true,
  created_at: "2026-01-01T00:00:00Z",
};

function tokenResponse(overrides: Partial<TokenResponse> = {}): TokenResponse {
  return {
    access_token: "access-1",
    token_type: "bearer",
    expires_in: 900,
    user,
    csrf_token: "csrf-1",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("API client", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    clearTokens();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearTokens();
  });

  it("stores the access token in memory and the CSRF token via setTokens", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(tokenResponse()));
    const data = await loginRequest("ada@example.com", "correct horse battery");
    expect(data.access_token).toBe("access-1");
    expect(data.csrf_token).toBe("csrf-1");

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("http://localhost:8000/api/v1/auth/login");
    expect(init?.credentials).toBe("include");
    expect(JSON.parse(String(init?.body))).toEqual({
      email: "ada@example.com",
      password: "correct horse battery",
    });
  });

  it("attaches the bearer token and parses JSON on authenticated calls", async () => {
    setTokens("access-9", "csrf-9");
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: "f1", ciphertext_size: 3 }));

    const result = await apiFetch<{ id: string }>("/api/v1/files/f1");
    expect(result.id).toBe("f1");
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer access-9");
    expect(headers.get("Accept")).toBe("application/json");
  });

  it("returns undefined for 204 responses", async () => {
    setTokens("access-9", "csrf-9");
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(apiFetch<void>("/api/v1/auth/logout", { method: "POST" })).resolves.toBeUndefined();
  });

  it("surfaces structured API errors with code and request id", async () => {
    setTokens("access-1", "csrf-1");
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: "That email is already registered.", code: "email_taken", request_id: "req_42" }, 409),
    );

    const error = await apiFetch("/api/v1/auth/register", { method: "POST", json: {} }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApiError);
    const apiError = error as ApiError;
    expect(apiError.status).toBe(409);
    expect(apiError.code).toBe("email_taken");
    expect(apiError.requestId).toBe("req_42");
    expect(apiError.message).toBe("That email is already registered.");
  });

  it("turns network failures into status-0 errors", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    const error = (await apiFetch("/api/v1/health").catch((caught: unknown) => caught)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(0);
    expect(error.code).toBe("network_error");
  });

  it("refreshes once on 401 and retries the original request", async () => {
    setTokens("expired-access", "csrf-old");
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ detail: "Expired", code: "token_expired" }, 401))
      .mockResolvedValueOnce(jsonResponse(tokenResponse({ access_token: "fresh-access", csrf_token: "csrf-new" })))
      .mockResolvedValueOnce(jsonResponse({ items: [], total: 0, limit: 50, offset: 0, storage: { used_bytes: 0, quota_bytes: 1 } }));

    const list = await filesApi.list(50, 0);
    expect(list.total).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const refreshCall = fetchMock.mock.calls[1];
    expect(String(refreshCall?.[0])).toBe("http://localhost:8000/api/v1/auth/refresh");
    expect(refreshCall?.[1]?.credentials).toBe("include");
    expect((refreshCall?.[1]?.headers as Record<string, string>)["X-CSRF-Token"]).toBe("csrf-old");

    const retryCall = fetchMock.mock.calls[2];
    expect((retryCall?.[1]?.headers as Headers).get("Authorization")).toBe("Bearer fresh-access");
  });

  it("single-flights concurrent refreshes", async () => {
    setTokens("none", "csrf-1");
    let resolveRefresh: (response: Response) => void = () => undefined;
    fetchMock.mockImplementation((input) => {
      const url = String(input);
      if (url.endsWith("/auth/refresh")) {
        return new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ detail: "Expired", code: "token_expired" }, 401));
    });

    const first = refreshSession();
    const second = refreshSession();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveRefresh(jsonResponse(tokenResponse({ access_token: "rotated" })));
    const [a, b] = await Promise.all([first, second]);
    expect(a.kind).toBe("ok");
    expect(b.kind).toBe("ok");
    if (a.kind === "ok" && b.kind === "ok") expect(b.data.access_token).toBe("rotated");
  });

  it("clears tokens and notifies listeners when the refresh session is gone", async () => {
    setTokens("expired-access", "csrf-old");
    const listener = vi.fn();
    const unsubscribe = subscribeSessionExpired(listener);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ detail: "Expired", code: "token_expired" }, 401))
      .mockResolvedValueOnce(jsonResponse({ detail: "Session revoked", code: "session_invalid" }, 401));

    const error = (await filesApi.list(50, 0).catch((caught: unknown) => caught)) as ApiError;
    expect(error.status).toBe(401);
    expect(error.code).toBe("session_expired");
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("uses raw upload body and envelope header for file uploads", async () => {
    setTokens("access-1", "csrf-1");
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: "file_1" }, 201));
    const ciphertext = new Uint8Array([1, 2, 3, 4]);
    await filesApi.upload(ciphertext, "eyJ2IjoxfQ");

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("http://localhost:8000/api/v1/files");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(ciphertext);
    const headers = init?.headers as Headers;
    expect(headers.get("Content-Type")).toBe("application/octet-stream");
    expect(headers.get("X-Vault-Envelope")).toBe("eyJ2IjoxfQ");
  });

  it("builds encoded query strings for cloud browsing", async () => {
    setTokens("access-1", "csrf-1");
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ provider: "google_drive", connection_id: "c1", folder_id: "f 1", items: [], next_page_token: null }),
    );
    const { connectionsApi } = await import("@/lib/api");
    await connectionsApi.browse("c1", "f 1", "tok/2");
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "http://localhost:8000/api/v1/connections/c1/files?folder_id=f+1&page_token=tok%2F2",
    );
  });

  it("clears local tokens even when logout fails", async () => {
    setTokens("access-1", "csrf-1");
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await expect(logoutRequest()).resolves.toBeUndefined();
    // A follow-up authenticated call must no longer carry the old token.
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail: "Expired", code: "token_expired" }, 401));
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail: "No session", code: "session_invalid" }, 401));
    await filesApi.list(50, 0).catch(() => undefined);
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers;
    expect(headers.get("Authorization")).toBeNull();
  });
});
