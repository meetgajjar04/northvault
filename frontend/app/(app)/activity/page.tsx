import type { Metadata } from "next";

import { ActivityView } from "@/components/workspace/activity-view";

export const metadata: Metadata = {
  title: "Activity",
  description: "Review sign-ins, vault changes, encrypted file actions and cloud account events.",
};

export default function ActivityPage() {
  return <ActivityView />;
}
