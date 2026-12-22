import type { Metadata } from "next";

import { SettingsView } from "@/components/workspace/settings-view";

export const metadata: Metadata = {
  title: "Settings",
  description: "Manage your Northvault profile, account password, vault passphrase, sessions and account deletion.",
};

export default function SettingsPage() {
  return <SettingsView />;
}
