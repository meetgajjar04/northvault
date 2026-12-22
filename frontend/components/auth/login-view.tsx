"use client";

import { CircleAlert } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";

import styles from "@/app/auth.module.css";
import { AuthFrame } from "@/components/auth/auth-frame";
import { Button, FieldShell, Notice, PasswordInput } from "@/components/ui";
import { useAuth } from "@/components/auth-provider";
import { errorMessage } from "@/lib/format";
import { safeNextPath } from "@/lib/navigation";
import { validateEmail } from "@/lib/validation";

export function LoginView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = safeNextPath(searchParams.get("next"));
  const { status, user, bootstrapError, login } = useAuth();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Redirect once authenticated (including users who already have a session).
  useEffect(() => {
    if (status !== "authenticated" || !user) return;
    if (nextPath) {
      router.replace(nextPath);
    } else {
      router.replace(user.vault_initialized ? "/dashboard" : "/setup-vault");
    }
  }, [status, user, nextPath, router]);

  const registerHref = nextPath ? `/register?next=${encodeURIComponent(nextPath)}` : "/register";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setFormError(null);

    const trimmedEmail = email.trim();
    const emailProblem = validateEmail(trimmedEmail);
    if (emailProblem) {
      setFormError(emailProblem);
      return;
    }
    if (!password) {
      setFormError("Enter your password.");
      return;
    }

    setSubmitting(true);
    try {
      await login(trimmedEmail, password);
      // Navigation is handled by the effect above once auth state updates.
    } catch (error) {
      setFormError(errorMessage(error));
      setSubmitting(false);
    }
  }

  return (
    <AuthFrame
      variant="signin"
      eyebrow="Welcome back"
      title="Unlock your workspace"
      subtitle="Sign in with your account password. Your vault passphrase is only needed to decrypt files, and it is never sent to the server."
    >
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        {formError ? (
          <div className={styles.formError} role="alert">
            <CircleAlert size={17} aria-hidden="true" />
            <span>{formError}</span>
          </div>
        ) : bootstrapError ? (
          <Notice tone="warning" title="Could not reach the Northvault API">
            {bootstrapError} You can still try signing in below.
          </Notice>
        ) : null}

        <FieldShell id="login-email" label="Email address">
          <input
            id="login-email"
            name="email"
            type="email"
            className="input"
            placeholder="you@example.com"
            autoComplete="email"
            inputMode="email"
            autoCapitalize="none"
            spellCheck={false}
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            disabled={submitting}
          />
        </FieldShell>

        <FieldShell id="login-password" label="Account password">
          <PasswordInput
            id="login-password"
            name="password"
            placeholder="Your account password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={submitting}
          />
        </FieldShell>

        <Button type="submit" size="lg" block loading={submitting}>
          {submitting ? "Signing in…" : "Sign in"}
        </Button>
      </form>

      <p className={styles.alt}>
        New to Northvault? <Link href={registerHref}>Create an account</Link>
      </p>

      <p className={styles.fine}>
        Five failed attempts in a row temporarily lock sign-in for 15 minutes. Sessions expire after a
        period of inactivity and can be revoked from Settings.
      </p>
    </AuthFrame>
  );
}
