import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";

import { AppProviders } from "@/components/providers";

import "@fontsource-variable/fraunces/full.css";
import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/jetbrains-mono";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "Northvault — your files, sealed end to end",
    template: "%s · Northvault",
  },
  description:
    "Northvault is a zero-knowledge document vault. Files are encrypted in your browser before they are stored, and Google Drive, Dropbox and OneDrive connect read-only.",
  applicationName: "Northvault",
  keywords: ["encrypted file storage", "zero-knowledge vault", "end-to-end encryption", "document management"],
  robots: { index: false, follow: false },
  formatDetection: { telephone: false, email: false, address: false },
};

export const viewport: Viewport = {
  themeColor: "#103128",
  colorScheme: "light",
  width: "device-width",
  initialScale: 1,
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Reading the request is required so every page renders dynamically with a
  // fresh CSP nonce from proxy.ts (static HTML cannot carry a per-request nonce).
  await connection();

  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
