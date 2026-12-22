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

import { vaultApi } from "@/lib/api";
import {
  createVault,
  DEFAULT_KDF_ITERATIONS,
  unlockVault,
  VaultCryptoError,
  wrapVaultKey,
} from "@/lib/crypto";
import { errorMessage } from "@/lib/format";
import type { VaultInfo } from "@/lib/types";

import { useAuth } from "./auth-provider";

export type VaultStatus = "loading" | "uninitialized" | "locked" | "unlocked" | "error";

interface StoredVaultState {
  ownerId: string | null;
  status: "loading" | "uninitialized" | "locked" | "error";
  info: VaultInfo | null;
  error: string | null;
}

const INITIAL_STATE: StoredVaultState = { ownerId: null, status: "loading", info: null, error: null };

/** Idle time after which the in-memory vault key is discarded. */
export const VAULT_IDLE_LOCK_MS = 15 * 60 * 1000;

interface VaultContextValue {
  status: VaultStatus;
  /** Unwrapped vault master key. Present only while status === "unlocked". */
  key: CryptoKey | null;
  info: VaultInfo | null;
  error: string | null;
  /** Create a brand new vault (first-time setup) and leave it unlocked. */
  setup: (passphrase: string) => Promise<void>;
  /** Derive the KEK from the passphrase and unwrap the vault key into memory. */
  unlock: (passphrase: string) => Promise<void>;
  /** Discard the vault key from memory. */
  lock: () => void;
  /** Re-wrap the vault key under a new passphrase. Requires an unlocked vault. */
  changePassphrase: (currentAccountPassword: string, newPassphrase: string) => Promise<void>;
  /** Retry loading vault metadata after a network error. */
  reload: () => void;
}

const VaultContext = createContext<VaultContextValue | null>(null);

export function VaultProvider({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const ownerId = auth.status === "authenticated" ? (auth.user?.id ?? null) : null;

  const [state, setState] = useState<StoredVaultState>(INITIAL_STATE);
  const [keyState, setKeyState] = useState<{ ownerId: string; key: CryptoKey } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Load the vault's public key material whenever the signed-in user changes.
  useEffect(() => {
    if (auth.status !== "authenticated" || !ownerId) return;
    let cancelled = false;
    (async () => {
      try {
        const info = await vaultApi.get();
        if (cancelled) return;
        setState({
          ownerId,
          status: info.initialized ? "locked" : "uninitialized",
          info,
          error: null,
        });
      } catch (error) {
        if (cancelled) return;
        setState({ ownerId, status: "error", info: null, error: errorMessage(error) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [auth.status, ownerId, reloadNonce]);

  // Derive the effective view from the signed-in owner so a stale key from a
  // previous account can never be used after a logout or account switch.
  const key = keyState && ownerId && keyState.ownerId === ownerId ? keyState.key : null;
  const current = ownerId && state.ownerId === ownerId ? state : INITIAL_STATE;
  const status: VaultStatus = !ownerId
    ? "loading"
    : state.ownerId !== ownerId
      ? "loading"
      : key
        ? "unlocked"
        : current.status;

  const refreshUser = auth.refreshUser;

  const setup = useCallback(
    async (passphrase: string) => {
      if (!ownerId) throw new VaultCryptoError("Sign in before setting up your vault.");
      const created = await createVault(passphrase, DEFAULT_KDF_ITERATIONS);
      const info = await vaultApi.initialize(created.envelope);
      setKeyState({ ownerId, key: created.vaultKey });
      setState({ ownerId, status: "locked", info, error: null });
      // Keep the cached user's `vault_initialized` flag in sync. A failure
      // here is non-fatal: the vault itself is already created and unlocked.
      try {
        await refreshUser();
      } catch {
        /* ignore */
      }
    },
    [ownerId, refreshUser],
  );

  const unlock = useCallback(
    async (passphrase: string) => {
      if (!ownerId) throw new VaultCryptoError("Sign in before unlocking your vault.");
      const info = current.info;
      if (!info || !info.initialized) {
        throw new VaultCryptoError("Your vault has not been set up yet.");
      }
      const unlockedKey = await unlockVault(passphrase, info);
      setKeyState({ ownerId, key: unlockedKey });
    },
    [ownerId, current.info],
  );

  const lock = useCallback(() => {
    setKeyState((previous) => (previous && previous.ownerId === ownerId ? null : previous));
  }, [ownerId]);

  const changePassphrase = useCallback(
    async (currentAccountPassword: string, newPassphrase: string) => {
      if (!ownerId) throw new VaultCryptoError("Sign in again to change your vault passphrase.");
      if (!key || !keyState || keyState.ownerId !== ownerId) {
        throw new VaultCryptoError("Unlock your vault before changing its passphrase.");
      }
      const payload = await wrapVaultKey(key, newPassphrase, DEFAULT_KDF_ITERATIONS);
      const info = await vaultApi.rewrap({ ...payload, current_password: currentAccountPassword });
      setState({ ownerId, status: "locked", info, error: null });
    },
    [ownerId, key, keyState],
  );

  const reload = useCallback(() => {
    setReloadNonce((nonce) => nonce + 1);
  }, []);

  // Discard the vault key after a period of inactivity.
  useEffect(() => {
    if (!key) return;
    let timer = window.setTimeout(lock, VAULT_IDLE_LOCK_MS);
    const reset = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(lock, VAULT_IDLE_LOCK_MS);
    };
    const events: (keyof WindowEventMap)[] = ["pointerdown", "keydown", "wheel", "touchstart"];
    events.forEach((name) => window.addEventListener(name, reset, { passive: true }));
    return () => {
      window.clearTimeout(timer);
      events.forEach((name) => window.removeEventListener(name, reset));
    };
  }, [key, lock]);

  const value = useMemo<VaultContextValue>(
    () => ({
      status,
      key,
      info: current.info,
      error: current.error,
      setup,
      unlock,
      lock,
      changePassphrase,
      reload,
    }),
    [status, key, current.info, current.error, setup, unlock, lock, changePassphrase, reload],
  );

  return <VaultContext.Provider value={value}>{children}</VaultContext.Provider>;
}

export function useVault(): VaultContextValue {
  const context = useContext(VaultContext);
  if (!context) throw new Error("useVault must be used inside VaultProvider");
  return context;
}
