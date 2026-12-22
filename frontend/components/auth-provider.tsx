"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import {
  authApi,
  clearTokens,
  loginRequest,
  logoutRequest,
  refreshSession,
  registerRequest,
  subscribeSessionExpired,
} from "@/lib/api";
import type { User } from "@/lib/types";

export type AuthStatus = "loading" | "authenticated" | "anonymous";

interface AuthContextValue {
  status: AuthStatus;
  user: User | null;
  /** Set when the initial session check could not reach the API. */
  bootstrapError: string | null;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  /** Re-fetch the current user (storage usage, vault flag). */
  refreshUser: () => Promise<User>;
  /** Replace the cached user with a fresh server response. */
  updateUser: (user: User) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [user, setUser] = useState<User | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);

  const updateUser = useCallback((next: User) => {
    setUser(next);
    setStatus("authenticated");
  }, []);

  // Initial session check: rotate the refresh cookie (if any) into a new
  // in-memory access token. This runs once when the app boots.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await refreshSession();
      if (cancelled) return;
      if (result.kind === "ok") {
        setUser(result.data.user);
        setBootstrapError(null);
        setStatus("authenticated");
      } else if (result.kind === "error") {
        setUser(null);
        setBootstrapError(result.error.message);
        setStatus("anonymous");
      } else {
        setUser(null);
        setBootstrapError(null);
        setStatus("anonymous");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // The API client tells us when a retry refresh failed and the session is gone.
  useEffect(() => {
    return subscribeSessionExpired(() => {
      setUser(null);
      setStatus("anonymous");
    });
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const data = await loginRequest(email, password);
    setUser(data.user);
    setBootstrapError(null);
    setStatus("authenticated");
  }, []);

  const register = useCallback(async (name: string, email: string, password: string) => {
    const data = await registerRequest(name, email, password);
    setUser(data.user);
    setBootstrapError(null);
    setStatus("authenticated");
  }, []);

  const logout = useCallback(async () => {
    await logoutRequest();
    clearTokens();
    setUser(null);
    setStatus("anonymous");
  }, []);

  const refreshUser = useCallback(async () => {
    const fresh = await authApi.me();
    setUser(fresh);
    return fresh;
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ status, user, bootstrapError, login, register, logout, refreshUser, updateUser }),
    [status, user, bootstrapError, login, register, logout, refreshUser, updateUser],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used inside AuthProvider");
  return context;
}
