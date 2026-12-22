import type { ReactNode } from "react";

import { AppShell } from "@/components/app-shell";

/** Authenticated area: every page inside is wrapped by the guarded app shell. */
export default function WorkspaceLayout({ children }: { children: ReactNode }) {
  return <AppShell>{children}</AppShell>;
}
