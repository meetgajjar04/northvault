"use client";

import type { ReactNode } from "react";

import { AuthProvider } from "./auth-provider";
import { ToastProvider } from "./toast-provider";
import { VaultProvider } from "./vault-provider";

/** Client-side application providers wrapped around every page. */
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <AuthProvider>
        <VaultProvider>{children}</VaultProvider>
      </AuthProvider>
    </ToastProvider>
  );
}
