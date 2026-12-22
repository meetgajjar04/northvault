import type { Metadata } from "next";
import { Suspense } from "react";

import { ConnectionsView } from "@/components/workspace/connections-view";

export const metadata: Metadata = {
  title: "Cloud accounts",
  description: "Connect Google Drive, Dropbox or OneDrive with read-only access and manage connected accounts.",
};

export default function ConnectionsPage() {
  return (
    <Suspense fallback={null}>
      <ConnectionsView />
    </Suspense>
  );
}
