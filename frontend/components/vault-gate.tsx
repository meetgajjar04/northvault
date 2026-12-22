"use client";

import { CircleAlert, KeyRound, Link2, LockKeyhole, RefreshCw, Unlock } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent, type ReactNode } from "react";

import styles from "@/components/workspace.module.css";
import { Button, FieldShell, Notice, PasswordInput, Spinner } from "@/components/ui";
import { useVault } from "@/components/vault-provider";
import { errorMessage } from "@/lib/format";

/**
 * Renders children only while the vault is unlocked. Otherwise shows the
 * right next step: finish setup, retry loading, or enter the vault passphrase.
 */
export function VaultGate({
  children,
  title = "Your vault is locked",
  description = "Enter your vault passphrase to derive the key that unwraps your files. It is verified right here in your browser and never sent to the server.",
}: {
  children: ReactNode;
  title?: string;
  description?: string;
}) {
  const vault = useVault();
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (vault.status === "unlocked" && vault.key) {
    return <>{children}</>;
  }

  if (vault.status === "loading") {
    return (
      <div className={styles.gateCard} role="status">
        <div className={styles.gateIcon}>
          <Spinner size={22} />
        </div>
        <p className={styles.gateTitle}>Checking your vault…</p>
        <p className={styles.gateText}>Fetching your wrapped key material from the server.</p>
      </div>
    );
  }

  if (vault.status === "error") {
    return (
      <div className={styles.gateCard}>
        <div className={styles.gateIcon}>
          <CircleAlert size={24} aria-hidden="true" />
        </div>
        <h2 className={styles.gateTitle}>Could not load your vault</h2>
        <p className={styles.gateText}>
          {vault.error ?? "The vault service did not respond. Check your connection and try again."}
        </p>
        <div className={styles.gateActions}>
          <Button variant="secondary" icon={<RefreshCw size={16} />} onClick={() => vault.reload()}>
            Try again
          </Button>
        </div>
      </div>
    );
  }

  if (vault.status === "uninitialized") {
    return (
      <div className={styles.gateCard}>
        <div className={styles.gateIcon}>
          <KeyRound size={24} aria-hidden="true" />
        </div>
        <h2 className={styles.gateTitle}>Set up your vault first</h2>
        <p className={styles.gateText}>
          Choose a vault passphrase to generate your encryption keys. It takes about ten seconds and
          only happens once.
        </p>
        <div className={styles.gateActions}>
          <Link href="/setup-vault" className="btn btn-primary">
            <KeyRound size={16} aria-hidden="true" />
            Set up vault
          </Link>
        </div>
      </div>
    );
  }

  async function handleUnlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!passphrase) {
      setError("Enter your vault passphrase.");
      return;
    }
    setBusy(true);
    try {
      await vault.unlock(passphrase);
      setPassphrase("");
      // VaultProvider re-renders this component into the unlocked branch.
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.gateCard}>
      <div className={styles.gateIcon}>
        <LockKeyhole size={26} aria-hidden="true" />
      </div>
      <p className="eyebrow eyebrow-plain">Vault locked</p>
      <h2 className={styles.gateTitle}>{title}</h2>
      <p className={styles.gateText}>{description}</p>

      <form className={styles.gateForm} onSubmit={handleUnlock} noValidate>
        {error ? (
          <Notice tone="danger" title="Could not unlock">
            {error}
          </Notice>
        ) : null}
        <FieldShell id="vault-unlock-passphrase" label="Vault passphrase">
          <PasswordInput
            id="vault-unlock-passphrase"
            name="vault-passphrase"
            placeholder="Your vault passphrase"
            autoComplete="current-password"
            autoFocus
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
            disabled={busy}
          />
        </FieldShell>
        <Button type="submit" size="lg" block loading={busy} icon={busy ? undefined : <Unlock size={17} aria-hidden="true" />}>
          {busy ? "Deriving key…" : "Unlock vault"}
        </Button>
      </form>

      <ul className={styles.gatePoints}>
        <li>
          <Link2 size={15} aria-hidden="true" />
          <span>
            This passphrase is different from your account password and is never transmitted.
          </span>
        </li>
        <li>
          <LockKeyhole size={15} aria-hidden="true" />
          <span>
            The vault locks automatically after 15 minutes of inactivity and whenever this tab is
            reloaded or closed.
          </span>
        </li>
      </ul>
    </div>
  );
}
