import type { Metadata } from "next";
import { Suspense } from "react";

import { FilesView } from "@/components/workspace/files-view";

export const metadata: Metadata = {
  title: "Encrypted files",
  description: "Upload, browse, rename and download client-side encrypted files in your Northvault vault.",
};

export default function FilesPage() {
  return (
    <Suspense fallback={null}>
      <FilesView />
    </Suspense>
  );
}
