"use client";

import { Check, CircleAlert } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";

import styles from "@/app/auth.module.css";
import { AuthFrame } from "@/components/auth/auth-frame";
import { useAuth } from "@/components/auth-provider";
import { Button, FieldShell, PasswordInput } from "@/components/ui";
import { errorMessage } from "@/lib/format";
import { safeNextPath } from "@/lib/navigation";
import { accountPasswordChecks, validateAccountPassword, validateEmail } from "@/lib/validation";

export function RegisterView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = safeNextPath(searchParams.get("next"));
  const { status, user, register } = useAuth();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (status !== "authenticated" || !user) return;
    if (user.vault_initialized) {
      router.replace(nextPath ?? "/dashboard");
    } else {
      router.replace("/setup-vault");
    }
  }, [status, user, nextPath, router]);

  const checks = accountPasswordChecks(password);
  const loginHref = nextPath ? `/login?next=${encodeURIComponent(nextPath)}` : "/login";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setFormError(null);

    const cleanName = name.trim().replace(/\s+/g, " ");
    const trimmedEmail = email.trim();
    if (!cleanName) {
      setFormError("Enter your name.");
      return;
    }
    if (cleanName.length > 80) {
      setFormError("Keep your name under 80 characters.");
      return;
    }
    const emailProblem = validateEmail(trimmedEmail);
    if (emailProblem) {
      setFormError(emailProblem);
      return;
    }
    const passwordProblem = validateAccountPassword(password);
    if (passwordProblem) {
      setFormError(passwordProblem);
      return;
    }
    if (password !== confirm) {
      setFormError("The two passwords do not match.");
      return;
    }

    setSubmitting(true);
    try {
      await register(cleanName, trimmedEmail, password);
      // Redirect to vault setup is handled by the effect above.
    } catch (error) {
      setFormError(errorMessage(error));
      setSubmitting(false);
    }
  }

  return (
    <AuthFrame
      variant="signup"
      eyebrow="Create an account"
      title="Start your private vault"
      subtitle="Step one is an account password for signing in. Step two is a separate vault passphrase that encrypts your files — only you will know it."
    >
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        {formError ? (
          <div className={styles.formError} role="alert">
            <CircleAlert size={17} aria-hidden="true" />
            <span>{formError}</span>
          </div>
        ) : null}

        <FieldShell id="register-name" label="Full name">
          <input
            id="register-name"
            name="name"
            type="text"
            className="input"
            placeholder="Ada Lovelace"
            autoComplete="name"
            maxLength={80}
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={submitting}
          />
        </FieldShell>

        <FieldShell id="register-email" label="Email address">
          <input
            id="register-email"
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

        <FieldShell
          id="register-password"
          label="Account password"
          hint="Used only to sign in. It does not encrypt your files."
        >
          <PasswordInput
            id="register-password"
            name="password"
            placeholder="At least 12 characters"
            autoComplete="new-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={submitting}
            aria-describedby="register-password-rules"
          />
          <ul className={styles.checklist} id="register-password-rules">
            {checks.map((check) => (
              <li key={check.label} className={check.met ? styles.checkMet : undefined}>
                <Check size={13} aria-hidden="true" />
                {check.label}
              </li>
            ))}
          </ul>
        </FieldShell>

        <FieldShell id="register-confirm" label="Confirm account password">
          <PasswordInput
            id="register-confirm"
            name="confirm-password"
            placeholder="Repeat your password"
            autoComplete="new-password"
            required
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            disabled={submitting}
          />
        </FieldShell>

        <Button type="submit" size="lg" block loading={submitting}>
          {submitting ? "Creating account…" : "Create account"}
        </Button>
      </form>

      <p className={styles.alt}>
        Already have an account? <Link href={loginHref}>Sign in</Link>
      </p>

      <p className={styles.fine}>
        We store your email and display name to run your account. File names, file types and file
        contents are encrypted in your browser before they ever reach our servers.
      </p>
    </AuthFrame>
  );
}
