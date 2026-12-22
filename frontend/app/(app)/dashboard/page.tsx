import type { Metadata } from "next";

import { DashboardView } from "@/components/workspace/dashboard-view";

export const metadata: Metadata = {
  title: "Overview",
  description: "Your encrypted vault at a glance: storage, cloud accounts and recent activity.",
};

export default function DashboardPage() {
  return <DashboardView />;
}
