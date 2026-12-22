"use client";

import {
  Activity,
  Cloud,
  Files,
  LayoutDashboard,
  Lock,
  LogOut,
  Menu,
  Settings,
  ShieldCheck,
  Unlock,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";

import styles from "@/components/workspace.module.css";
import { useAuth } from "@/components/auth-provider";
import { Brand } from "@/components/brand";
import { Spinner } from "@/components/ui";
import { useVault } from "@/components/vault-provider";
import { cn } from "@/lib/cn";
import { errorMessage, initials } from "@/lib/format";

const NAV_ITEMS = [
  { href: "/dashboard", label: "Overview", icon: LayoutDashboard },
  { href: "/files", label: "Encrypted files", icon: Files },
  { href: "/connections", label: "Cloud accounts", icon: Cloud },
  { href: "/activity", label: "Activity", icon: Activity },
  { href: "/settings", label: "Settings", icon: Settings },
] as const;

function sectionLabel(pathname: string): string {
  if (pathname.startsWith("/connections/")) return "Cloud files";
  const match = NAV_ITEMS.find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`));
  return match ? match.label : "Workspace";
}

/** Full-screen status for moments when the workspace cannot render yet. */
export function WorkspaceLoading({ label = "Opening your workspace…" }: { label?: string }) {
  return (
    <div className={styles.loadingScreen} role="status" aria-live="polite">
      <Brand markSize={34} showTagline />
      <span className={styles.loadingRow}>
        <Spinner size={18} />
        {label}
      </span>
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname() || "/";
  const auth = useAuth();
  const vault = useVault();

  const [navOpenPath, setNavOpenPath] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const mainRef = useRef<HTMLElement>(null);
  // The drawer is tied to the route it was opened on, so navigating closes it
  // without an effect.
  const navOpen = navOpenPath === pathname;
  const setNavOpen = (open: boolean) => setNavOpenPath(open ? pathname : null);

  // Route guard: bounce anonymous visitors to sign in, and send signed-in
  // users without a vault through the one-time setup first.
  useEffect(() => {
    if (auth.status === "anonymous") {
      router.replace(`/login?next=${encodeURIComponent(pathname)}`);
    } else if (auth.status === "authenticated" && auth.user && !auth.user.vault_initialized) {
      router.replace("/setup-vault");
    }
  }, [auth.status, auth.user, pathname, router]);

  useEffect(() => {
    if (!navOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setNavOpenPath(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);

  // Move focus to the main region on client-side navigation.
  useEffect(() => {
    mainRef.current?.focus({ preventScroll: true });
  }, [pathname]);

  if (auth.status === "loading") return <WorkspaceLoading label="Checking your session…" />;
  if (auth.status === "anonymous" || !auth.user) return <WorkspaceLoading label="Redirecting to sign in…" />;
  if (!auth.user.vault_initialized) return <WorkspaceLoading label="Finishing account setup…" />;

  const { user } = auth;

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try {
      await auth.logout();
      router.replace("/login");
    } catch (error) {
      setSignOutError(errorMessage(error));
      setSigningOut(false);
    }
  }

  return (
    <div className={styles.shell}>
      <a className="skip-link" href="#main">
        Skip to content
      </a>

      <aside className={cn(styles.sidebar, navOpen && styles.sidebarOpen)} aria-label="Workspace navigation">
        <div className={styles.sidebarTop}>
          <Link href="/dashboard" className={styles.sidebarBrand} aria-label="Northvault overview">
            <Brand markSize={30} />
          </Link>
          <button
            type="button"
            className={styles.sidebarClose}
            onClick={() => setNavOpen(false)}
            aria-label="Close navigation"
          >
            <X size={19} aria-hidden="true" />
          </button>
        </div>

        <p className={styles.navLabel}>Workspace</p>
        <nav className={styles.nav} aria-label="Sections">
          {NAV_ITEMS.map((item) => {
            const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={cn(styles.navLink, active && styles.navLinkActive)}
                aria-current={active ? "page" : undefined}
              >
                <Icon size={18} aria-hidden="true" strokeWidth={1.9} />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>

        <div className={styles.sidebarFoot}>
          <div className={styles.sidebarSeal}>
            <ShieldCheck size={17} aria-hidden="true" />
            <p>
              <strong>Keys stay in this tab.</strong> Files are sealed with AES-256-GCM before they leave
              your browser.
            </p>
          </div>
          <p className={styles.sidebarVersion}>Northvault · zero-knowledge vault</p>
        </div>
      </aside>

      {navOpen ? (
        <button
          type="button"
          className={styles.overlay}
          onClick={() => setNavOpen(false)}
          aria-label="Close navigation"
          tabIndex={-1}
        />
      ) : null}

      <div className={styles.main}>
        <header className={styles.topbar}>
          <button
            type="button"
            className={styles.menuBtn}
            onClick={() => setNavOpen(true)}
            aria-label="Open navigation"
          >
            <Menu size={20} aria-hidden="true" />
          </button>
          <span className={styles.topbarSection}>{sectionLabel(pathname)}</span>
          <span className={styles.topbarSpacer} />
          <div className={styles.topbarActions}>
            {vault.status === "unlocked" ? (
              <button
                type="button"
                className={cn("btn btn-secondary btn-sm", styles.lockBtn)}
                onClick={() => vault.lock()}
                title="Discard the vault key from this tab"
              >
                <Lock size={15} aria-hidden="true" />
                Lock vault
              </button>
            ) : vault.status === "locked" ? (
              <Link href="/files" className={cn("btn btn-secondary btn-sm", styles.lockBtn)}>
                <Unlock size={15} aria-hidden="true" />
                Unlock vault
              </Link>
            ) : null}

            <div className={styles.userChip} title={`${user.name} · ${user.email}`}>
              <span className={styles.avatar} aria-hidden="true">
                {initials(user.name)}
              </span>
              <span className={styles.userCopy}>
                <span className={styles.userName}>{user.name}</span>
                <span className={styles.userEmail}>{user.email}</span>
              </span>
            </div>

            <button
              type="button"
              className="icon-btn"
              onClick={handleSignOut}
              disabled={signingOut}
              aria-label="Sign out"
              title={signOutError ?? "Sign out"}
            >
              {signingOut ? <Spinner size={17} /> : <LogOut size={18} aria-hidden="true" />}
            </button>
          </div>
        </header>

        <main id="main" ref={mainRef} tabIndex={-1} className={styles.content}>
          {signOutError ? (
            <p className={styles.signOutError} role="alert">
              {signOutError}
            </p>
          ) : null}
          {children}
        </main>
      </div>
    </div>
  );
}
