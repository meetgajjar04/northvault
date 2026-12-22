"use client";

import { CircleAlert, Lock, LogOut, RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, type FormEvent } from "react";

import styles from "@/app/auth.module.css";
import { AuthFrame } from "@/components/auth/auth-frame";
import { useAuth } from "@/components/auth-provider";
import { Button, FieldShell, Notice, PasswordInput, Spinner } from "@/components/ui";
import { useVault } from "@/components/vault-provider";
import { ApiError } from "@/lib/api";
import { errorMessage, initials } from "@/lib/format";
import { MIN_VAULT_PASSPHRASE_LENGTH, passphraseStrength } from "@/lib/validation";

export function SetupVaultView() {
  const router = useRouter();
  const { status, user, logout } = useAuth();
  const vault = useVault();

  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [justCreated, setJustCreated] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  // Send visitors to the right place based on real auth + vault state.
  useEffect(() => {
    if (status === "anonymous") {
      router.replace("/login");
      return;
    }
    if (status !== "authenticated") return;
    if (vault.status === "unlocked" || vault.status === "locked") {
      router.replace(justCreated ? "/files?welcome=1" : "/files");
    }
  }, [status, vault.status, justCreated, router]);

  const strength = useMemo(() => passphraseStrength(passphrase), [passphrase]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setFormError(null);

    if (passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH) {
      setFormError(`Use a vault passphrase of at least ${MIN_VAULT_PASSPHRASE_LENGTH} characters.`);
      return;
    }
    if (passphrase !== confirm) {
      setFormError("The two passphrases do not match.");
      return;
    }
    if (!acknowledged) {
      setFormError("Confirm that you understand the passphrase cannot be recovered.");
      return;
    }

    setSubmitting(true);
    try {
      await vault.setup(passphrase);
      setJustCreated(true);
      setPassphrase("");
      setConfirm("");
      // The effect above redirects as soon as the vault reports unlocked.
    } catch (error) {
      if (error instanceof ApiError && error.code === "vault_exists") {
        vault.reload();
      }
      setFormError(errorMessage(error));
      setSubmitting(false);
    }
  }

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await logout();
      router.replace("/login");
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <AuthFrame
      variant="vault"
      eyebrow="Vault setup"
      title="Choose your vault passphrase"
      subtitle="This passphrase encrypts the key to your files. It is separate from your account password and is never sent to Northvault — not even in hashed form."
    >
      {user ? (
        <div className={styles.identity}>
          <span className={styles.identityMark} aria-hidden="true">
            {initials(user.name)}
          </span>
          <span>
            Signed in as <strong>{user.name}</strong> · {user.email}
          </span>
        </div>
      ) : null}

      {vault.status === "error" ? (
        <div className={styles.form}>
          <Notice tone="danger" title="Could not load your vault">
            {vault.error ?? "The vault service did not respond."}
          </Notice>
          <Button variant="secondary" icon={<RefreshCw size={16} />} onClick={() => vault.reload()}>
            Try again
          </Button>
        </div>
      ) : vault.status === "loading" ? (
        <div className={styles.loadingBlock} role="status">
          <Spinner size={18} />
          Checking your vault…
        </div>
      ) : vault.status === "uninitialized" ? (
        <form className={styles.form} onSubmit={handleSubmit} noValidate>
          {formError ? (
            <div className={styles.formError} role="alert">
              <CircleAlert size={17} aria-hidden="true" />
              <span>{formError}</span>
            </div>
          ) : null}

          <FieldShell
            id="setup-passphrase"
            label="Vault passphrase"
            hint="A phrase of three or four unrelated words, or 16+ mixed characters, works well."
          >
            <PasswordInput
              id="setup-passphrase"
              name="vault-passphrase"
              placeholder="At least 12 characters"
              autoComplete="new-password"
              required
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
              disabled={submitting}
            />
            {passphrase ? (
              <div>
                <div className={styles.strength}>
                  <progress
                    className="nv-progress nv-progress-thin nv-progress-rust"
                    max={4}
                    value={strength.score}
                    aria-label="Passphrase strength"
                  />
                  <span className={styles.strengthLabel}>{strength.label}</span>
                </div>
                <p className={styles.strengthHint}>{strength.hint}</p>
              </div>
            ) : null}
          </FieldShell>

          <FieldShell id="setup-confirm" label="Confirm vault passphrase">
            <PasswordInput
              id="setup-confirm"
              name="vault-passphrase-confirm"
              placeholder="Type it again"
              autoComplete="new-password"
              required
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              disabled={submitting}
            />
          </FieldShell>

          <div className={styles.ack}>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(event) => setAcknowledged(event.target.checked)}
                disabled={submitting}
              />
              <span>
                I understand that <strong>Northvault cannot recover this passphrase</strong>. If I forget
                it, my encrypted files cannot be decrypted by anyone, including support.
              </span>
            </label>
          </div>

          <Button
            type="submit"
            size="lg"
            block
            loading={submitting}
            icon={submitting ? undefined : <Lock size={17} aria-hidden="true" />}
          >
            {submitting ? "Generating your keys…" : "Create encrypted vault"}
          </Button>

          <p className={styles.strengthHint}>
            Your browser generates a random 256-bit vault key, wraps it with a key derived from your
            passphrase (PBKDF2-SHA256, 600,000 iterations) and stores only the wrapped result.
          </p>
        </form>
      ) : (
        <div className={styles.loadingBlock} role="status">
          <Spinner size={18} />
          Opening your vault…
        </div>
      )}

      <div className={styles.footerRow}>
        <span className={styles.strengthHint}>Wrong account?</span>
        <Button
          variant="ghost"
          size="sm"
          icon={<LogOut size={15} aria-hidden="true" />}
          loading={signingOut}
          onClick={handleSignOut}
        >
          Sign out
        </Button>
      </div>
    </AuthFrame>
  );
}
