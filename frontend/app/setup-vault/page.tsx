import type { Metadata } from "next";

import { SetupVaultView } from "@/components/auth/setup-vault-view";

export const metadata: Metadata = {
  title: "Set up your vault",
  description: "Choose the passphrase that encrypts your Northvault files.",
};

export default function SetupVaultPage() {
  return <SetupVaultView />;
}
