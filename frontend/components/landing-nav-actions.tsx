"use client";

import Link from "next/link";

import { useAuth } from "@/components/auth-provider";

/** Landing-page calls to action that adapt when a session already exists. */
export function LandingNavActions({ compact = false }: { compact?: boolean }) {
  const { status, user } = useAuth();

  if (status === "loading") {
    return <span className="skeleton landing-nav-skeleton" aria-hidden="true" />;
  }

  if (status === "authenticated" && user) {
    return (
      <Link href={user.vault_initialized ? "/dashboard" : "/setup-vault"} className={`btn btn-primary ${compact ? "btn-sm" : "btn-md"}`}>
        {user.vault_initialized ? "Open your workspace" : "Finish vault setup"}
      </Link>
    );
  }

  return (
    <>
      <Link href="/login" className={`btn btn-ghost ${compact ? "btn-sm" : ""}`}>
        Sign in
      </Link>
      <Link href="/register" className={`btn btn-primary ${compact ? "btn-sm" : ""}`}>
        Create a vault
      </Link>
    </>
  );
}
