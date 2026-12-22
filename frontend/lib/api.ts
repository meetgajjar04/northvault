/**
 * Northvault API client.
 *
 * - The short-lived access token lives only in module memory (never storage).
 * - The refresh token is an HttpOnly cookie set by the API and sent with
 *   `credentials: "include"` on auth endpoints only.
 * - The CSRF token is kept in localStorage (and mirrored to the readable
 *   `nv_csrf` cookie by the API) so a cross-origin frontend that cannot read
 *   API cookies can still echo it in `X-CSRF-Token`.
 * - A 401 on an authenticated call triggers one single-flight refresh + retry.
 */

import type {
  ActivityList,
  AuthorizeUrl,
  CloudConnection,
  ConnectionList,
  FileList,
  ProviderInfo,
  ProviderList,
  ProviderListing,
  RenamePayload,
  SessionList,
  TokenResponse,
  User,
  VaultFile,
  VaultInfo,
  VaultKeyPayload,
  VaultRewrapPayload,
} from "./types";

const AUTH_PREFIX = "/api/v1/auth";
const CSRF_STORAGE_KEY = "northvault.csrf";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  /** Set on `connection_expired` so the UI can offer a one-click reconnect. */
  readonly reconnectProvider: string | null;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string | null,
    reconnectProvider?: string | null,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId ?? null;
    this.reconnectProvider = reconnectProvider ?? null;
  }

  get isNetworkError(): boolean {
    return this.status === 0;
  }
}

/* ---------------------------------------------------------- configuration */

function resolveBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_API_URL?.trim() ?? "";
  if (!raw) {
    if (process.env.NODE_ENV !== "production") return "http://localhost:8000";
    return "";
  }
  return raw.replace(/\/+$/, "");
}

/** Public API origin baked in at build time. Empty string means misconfigured. */
export const API_BASE_URL: string = resolveBaseUrl();

export function apiUrl(path: string): string {
  return `${API_BASE_URL}${path}`;
}

/* ------------------------------------------------------------ token state */

let accessToken: string | null = null;
let csrfToken: string | null = null;
let csrfLoaded = false;
const sessionExpiredListeners = new Set<() => void>();

function readStoredCsrf(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(CSRF_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredCsrf(value: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (value) window.localStorage.setItem(CSRF_STORAGE_KEY, value);
    else window.localStorage.removeItem(CSRF_STORAGE_KEY);
  } catch {
    /* Storage can be unavailable (private mode); the token stays in memory. */
  }
}

function getCsrfToken(): string | null {
  if (!csrfLoaded) {
    csrfToken = readStoredCsrf();
    csrfLoaded = true;
  }
  return csrfToken;
}

export function setTokens(access: string, csrf: string): void {
  accessToken = access;
  csrfToken = csrf;
  csrfLoaded = true;
  writeStoredCsrf(csrf);
}

export function clearTokens(): void {
  accessToken = null;
  csrfToken = null;
  csrfLoaded = true;
  writeStoredCsrf(null);
}

export function hasAccessToken(): boolean {
  return accessToken !== null;
}

/** Subscribe to "refresh failed, user must sign in again" events. */
export function subscribeSessionExpired(listener: () => void): () => void {
  sessionExpiredListeners.add(listener);
  return () => {
    sessionExpiredListeners.delete(listener);
  };
}

function notifySessionExpired(): void {
  sessionExpiredListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      /* Listener failures must not break the request path. */
    }
  });
}

/* ---------------------------------------------------------------- errors */

const NETWORK_MESSAGE =
  "Could not reach the Northvault API. Check your connection and try again.";
const NOT_CONFIGURED_MESSAGE =
  "This deployment is missing NEXT_PUBLIC_API_URL. Set it in the frontend environment and redeploy.";

function networkError(): ApiError {
  if (!API_BASE_URL) return new ApiError(0, "not_configured", NOT_CONFIGURED_MESSAGE);
  return new ApiError(0, "network_error", NETWORK_MESSAGE);
}

async function toApiError(response: Response): Promise<ApiError> {
  let detail = "";
  let code = `http_${response.status}`;
  let requestId: string | null = null;
  try {
    const text = await response.text();
    if (text) {
      const data = JSON.parse(text) as { detail?: unknown; code?: unknown; request_id?: unknown };
      if (typeof data.detail === "string" && data.detail) detail = data.detail;
      if (typeof data.code === "string" && data.code) code = data.code;
      if (typeof data.request_id === "string") requestId = data.request_id;
    }
  } catch {
    /* Non-JSON error body (proxy error page etc.). */
  }
  if (!detail) {
    detail =
      response.status >= 500
        ? "The Northvault API ran into a problem. Try again in a moment."
        : "The request could not be completed.";
  }
  const reconnectProvider = response.headers.get("X-Reconnect-Provider");
  return new ApiError(response.status, code, detail, requestId, reconnectProvider);
}

/* --------------------------------------------------------------- refresh */

export type RefreshResult =
  | { kind: "ok"; data: TokenResponse }
  | { kind: "unauthenticated" }
  | { kind: "error"; error: ApiError };

let refreshInFlight: Promise<RefreshResult> | null = null;

async function performRefresh(): Promise<RefreshResult> {
  if (!API_BASE_URL) return { kind: "error", error: networkError() };
  const headers: Record<string, string> = {};
  const csrf = getCsrfToken();
  if (csrf) headers["X-CSRF-Token"] = csrf;

  let response: Response;
  try {
    response = await fetch(apiUrl(`${AUTH_PREFIX}/refresh`), {
      method: "POST",
      credentials: "include",
      headers,
      cache: "no-store",
    });
  } catch {
    return { kind: "error", error: networkError() };
  }

  if (response.ok) {
    try {
      const data = (await response.json()) as TokenResponse;
      setTokens(data.access_token, data.csrf_token);
      return { kind: "ok", data };
    } catch {
      return { kind: "error", error: new ApiError(502, "bad_response", "The API returned an unexpected response.") };
    }
  }

  if (response.status === 401 || response.status === 403) {
    clearTokens();
    return { kind: "unauthenticated" };
  }
  return { kind: "error", error: await toApiError(response) };
}

/**
 * Rotate the refresh session. Concurrent callers share a single request.
 * Never throws; inspect the returned discriminated union.
 */
export function refreshSession(): Promise<RefreshResult> {
  if (!refreshInFlight) {
    refreshInFlight = performRefresh().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

/* -------------------------------------------------------- authenticated IO */

export interface ApiRequestOptions {
  method?: string;
  /** JSON request body (sets Content-Type: application/json). */
  json?: unknown;
  /** Raw request body (e.g. a Blob of ciphertext). */
  body?: BodyInit | null;
  headers?: HeadersInit;
  /** Attach the bearer token and auto-refresh on 401. Defaults to true. */
  auth?: boolean;
  credentials?: RequestCredentials;
  signal?: AbortSignal;
}

function buildHeaders(options: ApiRequestOptions, withAuth: boolean, jsonBody: boolean): Headers {
  const headers = new Headers(options.headers);
  if (jsonBody && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  if (withAuth && accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  return headers;
}

async function send(options: ApiRequestOptions, path: string): Promise<{ response: Response; refreshed: boolean }> {
  const useAuth = options.auth !== false;
  const jsonBody = options.json !== undefined;
  const body = jsonBody ? JSON.stringify(options.json) : (options.body ?? null);

  const attempt = async (): Promise<Response> => {
    const headers = buildHeaders(options, useAuth, jsonBody);
    if (jsonBody) headers.set("Content-Type", "application/json");
    return fetch(apiUrl(path), {
      method: options.method ?? (body !== null ? "POST" : "GET"),
      headers,
      body,
      credentials: options.credentials ?? "same-origin",
      cache: "no-store",
      signal: options.signal,
    });
  };

  let response: Response;
  try {
    response = await attempt();
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw networkError();
  }
  if (response.status !== 401 || !useAuth) return { response, refreshed: false };

  // Access token missing/expired: refresh once, then retry once.
  const refresh = await refreshSession();
  if (refresh.kind === "unauthenticated") {
    notifySessionExpired();
    throw new ApiError(401, "session_expired", "Your session has ended. Sign in again.");
  }
  if (refresh.kind === "error") throw refresh.error;

  try {
    response = await attempt();
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw networkError();
  }
  return { response, refreshed: true };
}

/** Perform an API request and return the raw Response (errors thrown for non-2xx). */
export async function apiFetchRaw(path: string, options: ApiRequestOptions = {}): Promise<Response> {
  if (!API_BASE_URL) throw networkError();
  const { response } = await send(options, path);
  if (!response.ok) throw await toApiError(response);
  return response;
}

/** Perform an API request and parse the JSON body (undefined for 204). */
export async function apiFetch<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const response = await apiFetchRaw(path, options);
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(502, "bad_response", "The API returned an unexpected response.");
  }
}

/* ------------------------------------------------------------ auth calls */

async function submitCredentials(path: string, payload: unknown): Promise<TokenResponse> {
  if (!API_BASE_URL) throw networkError();
  let response: Response;
  try {
    response = await fetch(apiUrl(path), {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
    });
  } catch {
    throw networkError();
  }
  if (!response.ok) throw await toApiError(response);
  let data: TokenResponse;
  try {
    data = (await response.json()) as TokenResponse;
  } catch {
    throw new ApiError(502, "bad_response", "The API returned an unexpected response.");
  }
  setTokens(data.access_token, data.csrf_token);
  return data;
}

export function loginRequest(email: string, password: string): Promise<TokenResponse> {
  return submitCredentials(`${AUTH_PREFIX}/login`, { email, password });
}

export function registerRequest(name: string, email: string, password: string): Promise<TokenResponse> {
  return submitCredentials(`${AUTH_PREFIX}/register`, { name, email, password });
}

/** Best-effort server logout. Local tokens are always cleared. */
export async function logoutRequest(): Promise<void> {
  try {
    if (API_BASE_URL) {
      const headers: Record<string, string> = {};
      const csrf = getCsrfToken();
      if (csrf) headers["X-CSRF-Token"] = csrf;
      if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
      await fetch(apiUrl(`${AUTH_PREFIX}/logout`), {
        method: "POST",
        credentials: "include",
        headers,
        cache: "no-store",
      });
    }
  } catch {
    /* Offline: the refresh cookie will simply expire. */
  } finally {
    clearTokens();
  }
}

/* ------------------------------------------------------- typed endpoints */

export const authApi = {
  me: () => apiFetch<User>(`${AUTH_PREFIX}/me`),
  updateProfile: (name: string) =>
    apiFetch<User>(`${AUTH_PREFIX}/me`, { method: "PATCH", json: { name } }),
  changePassword: (currentPassword: string, newPassword: string) =>
    apiFetch<void>(`${AUTH_PREFIX}/change-password`, {
      method: "POST",
      json: { current_password: currentPassword, new_password: newPassword },
    }),
  sessions: () => apiFetch<SessionList>(`${AUTH_PREFIX}/sessions`),
  revokeSession: (sessionId: string) =>
    apiFetch<void>(`${AUTH_PREFIX}/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),
  revokeOtherSessions: () =>
    apiFetch<void>(`${AUTH_PREFIX}/sessions/revoke-others`, { method: "POST" }),
  deleteAccount: (password: string) =>
    apiFetch<void>(`${AUTH_PREFIX}/account`, { method: "DELETE", json: { password } }),
};

export const vaultApi = {
  get: () => apiFetch<VaultInfo>("/api/v1/vault"),
  initialize: (payload: VaultKeyPayload) =>
    apiFetch<VaultInfo>("/api/v1/vault/initialize", { method: "POST", json: payload }),
  rewrap: (payload: VaultRewrapPayload) =>
    apiFetch<VaultInfo>("/api/v1/vault", { method: "PUT", json: payload }),
};

export const filesApi = {
  list: (limit: number, offset: number) =>
    apiFetch<FileList>(`/api/v1/files?limit=${limit}&offset=${offset}`),
  upload: (ciphertext: Uint8Array, envelopeHeader: string) =>
    apiFetch<VaultFile>("/api/v1/files", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Vault-Envelope": envelopeHeader,
      },
      body: ciphertext as unknown as BodyInit,
    }),
  download: (fileId: string) =>
    apiFetchRaw(`/api/v1/files/${encodeURIComponent(fileId)}/download`),
  rename: (fileId: string, payload: RenamePayload) =>
    apiFetch<VaultFile>(`/api/v1/files/${encodeURIComponent(fileId)}`, {
      method: "PATCH",
      json: payload,
    }),
  remove: (fileId: string) =>
    apiFetch<void>(`/api/v1/files/${encodeURIComponent(fileId)}`, { method: "DELETE" }),
};

export const connectionsApi = {
  providers: () => apiFetch<ProviderList>("/api/v1/connections/providers"),
  list: () => apiFetch<ConnectionList>("/api/v1/connections"),
  authorize: (providerId: string) =>
    apiFetch<AuthorizeUrl>(`/api/v1/connections/${encodeURIComponent(providerId)}/authorize`, {
      method: "POST",
    }),
  disconnect: (connectionId: string) =>
    apiFetch<void>(`/api/v1/connections/${encodeURIComponent(connectionId)}`, { method: "DELETE" }),
  browse: (connectionId: string, folderId: string, pageToken: string | null) => {
    const params = new URLSearchParams();
    if (folderId) params.set("folder_id", folderId);
    if (pageToken) params.set("page_token", pageToken);
    const query = params.toString();
    return apiFetch<ProviderListing>(
      `/api/v1/connections/${encodeURIComponent(connectionId)}/files${query ? `?${query}` : ""}`,
    );
  },
  downloadFile: (connectionId: string, fileId: string) =>
    apiFetchRaw(
      `/api/v1/connections/${encodeURIComponent(connectionId)}/files/${encodeURIComponent(fileId)}/download`,
    ),
};

export const activityApi = {
  list: (limit: number, offset: number) =>
    apiFetch<ActivityList>(`/api/v1/activity?limit=${limit}&offset=${offset}`),
};

export type { ProviderInfo, CloudConnection };
