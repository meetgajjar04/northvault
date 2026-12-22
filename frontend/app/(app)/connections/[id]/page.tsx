import type { Metadata } from "next";

import { ConnectionBrowser } from "@/components/workspace/connection-browser";

export const metadata: Metadata = {
  title: "Cloud files",
  description: "Browse folders and download files from a connected read-only cloud account.",
};

export default async function ConnectionBrowserPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <ConnectionBrowser connectionId={id} />;
}
