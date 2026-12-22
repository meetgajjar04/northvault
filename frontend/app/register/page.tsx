import type { Metadata } from "next";
import { Suspense } from "react";

import { RegisterView } from "@/components/auth/register-view";

export const metadata: Metadata = {
  title: "Create account",
  description: "Create a Northvault account and start your encrypted vault.",
};

export default function RegisterPage() {
  return (
    <Suspense fallback={null}>
      <RegisterView />
    </Suspense>
  );
}
