"use client";

import {
  Check,
  CircleAlert,
  KeyRound,
  Lock,
  Monitor,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  UserRound,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState, type FormEvent } from "react";

import { useAuth } from "@/components/auth-provider";
import { Modal } from "@/components/modal";
import { useToast } from "@/components/toast-provider";
import { Badge, Button, FieldShell, Notice, PageHeader, PasswordInput, Skeleton, Spinner } from "@/components/ui";
import { useVault } from "@/components/vault-provider";
import styles from "@/components/workspace.module.css";
import { ApiError, authApi, clearTokens } from "@/lib/api";
import { cn } from "@/lib/cn";
import { describeUserAgent, errorMessage, formatDateTime, initials } from "@/lib/format";
import type { SessionInfo } from "@/lib/types";
import {
  accountPasswordChecks,
  MIN_VAULT_PASSPHRASE_LENGTH,
  passphraseStrength,
  validateAccountPassword,
} from "@/lib/validation";

/* ---------------------------------------------------------------- profile */

function ProfileCard() {
  const { user, updateUser } = useAuth();
  const { toast } = useToast();
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!user) return null;

  const name = nameDraft ?? user.name;
  const clean = name.trim().replace(/\s+/g, " ");
  const dirty = clean !== user.name;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setError(null);
    if (!clean) {
      setError("Enter your name.");
      return;
    }
    if (clean.length > 80) {
      setError("Keep your name under 80 characters.");
      return;
    }
    if (!dirty) return;
    setSaving(true);
    try {
      const updated = await authApi.updateProfile(clean);
      updateUser(updated);
      setNameDraft(null);
      toast({ tone: "success", title: "Profile updated", description: "Your display name has been saved." });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={cn("card", styles.settingsCard)} aria-labelledby="profile-title">
      <div className={styles.settingsCardHead}>
        <h2 id="profile-title" className={styles.settingsCardTitle}>
          <UserRound size={18} aria-hidden="true" />
          Profile
        </h2>
        <p className={styles.settingsCardText}>
          How Northvault addresses you across the workspace. Your name is stored with your account, not
          inside your encrypted vault.
        </p>
      </div>

      <div className={styles.settingsIdentity}>
        <span className={styles.settingsAvatar} aria-hidden="true">
          {initials(user.name)}
        </span>
        <div className={styles.settingsIdentityCopy}>
          <p className={styles.settingsIdentityName}>{user.name}</p>
          <p className={styles.settingsIdentityMeta}>
            {user.email} · Member since {formatDateTime(user.created_at)}
          </p>
        </div>
      </div>

      <form className={styles.formStack} onSubmit={handleSubmit} noValidate>
        {error ? (
          <Notice tone="danger" title="Could not save profile">
            {error}
          </Notice>
        ) : null}

        <FieldShell id="settings-name" label="Display name" hint="Shown in the sidebar header and activity summaries.">
          <input
            id="settings-name"
            name="name"
            type="text"
            className="input"
            value={name}
            onChange={(event) => setNameDraft(event.target.value)}
            maxLength={80}
            autoComplete="name"
            disabled={saving}
            required
          />
        </FieldShell>

        <FieldShell id="settings-email" label="Email address" hint="Used to sign in. Email changes are not available from settings.">
          <input
            id="settings-email"
            type="email"
            className="input"
            value={user.email}
            readOnly
            disabled
            aria-readonly="true"
          />
        </FieldShell>

        <div className={styles.formActions}>
          <Button
            type="submit"
            loading={saving}
            disabled={!dirty || !clean}
            icon={saving ? undefined : <Check size={16} aria-hidden="true" />}
          >
            {saving ? "Saving…" : "Save profile"}
          </Button>
          {dirty ? (
            <Button variant="ghost" onClick={() => setNameDraft(null)} disabled={saving}>
              Reset
            </Button>
          ) : null}
        </div>
      </form>
    </section>
  );
}

/* ------------------------------------------------------- account password */

function PasswordCard() {
  const { toast } = useToast();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const checks = useMemo(() => accountPasswordChecks(next), [next]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!current) {
      setError("Enter your current account password.");
      return;
    }
    const problem = validateAccountPassword(next);
    if (problem) {
      setError(problem);
      return;
    }
    if (next === current) {
      setError("Choose a password that is different from your current one.");
      return;
    }
    if (next !== confirm) {
      setError("The two new passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      await authApi.changePassword(current, next);
      setCurrent("");
      setNext("");
      setConfirm("");
      toast({
        tone: "success",
        title: "Account password changed",
        description: "Every other signed-in session was revoked. Your vault passphrase is unchanged.",
      });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={cn("card", styles.settingsCard)} aria-labelledby="password-title">
      <div className={styles.settingsCardHead}>
        <h2 id="password-title" className={styles.settingsCardTitle}>
          <Lock size={18} aria-hidden="true" />
          Account password
        </h2>
        <p className={styles.settingsCardText}>
          This password signs you in and protects your session. It does not encrypt your files — changing
          it revokes every other session and leaves your vault passphrase untouched.
        </p>
      </div>

      <form className={styles.formStack} onSubmit={handleSubmit} noValidate>
        {error ? (
          <Notice tone="danger" title="Could not change password">
            {error}
          </Notice>
        ) : null}

        <FieldShell id="password-current" label="Current account password">
          <PasswordInput
            id="password-current"
            name="current-password"
            placeholder="Your current password"
            autoComplete="current-password"
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
            disabled={busy}
          />
        </FieldShell>

        <FieldShell
          id="password-new"
          label="New account password"
          hint="At least 12 characters. A long passphrase of several words is easiest to remember."
        >
          <PasswordInput
            id="password-new"
            name="new-password"
            placeholder="At least 12 characters"
            autoComplete="new-password"
            value={next}
            onChange={(event) => setNext(event.target.value)}
            disabled={busy}
            aria-describedby="password-new-rules"
          />
          <ul className={styles.checklist} id="password-new-rules">
            {checks.map((item) => (
              <li key={item.label} className={item.met ? styles.checkMet : undefined}>
                <Check size={13} aria-hidden="true" />
                {item.label}
              </li>
            ))}
          </ul>
        </FieldShell>

        <FieldShell id="password-confirm" label="Confirm new account password">
          <PasswordInput
            id="password-confirm"
            name="confirm-password"
            placeholder="Type the new password again"
            autoComplete="new-password"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            disabled={busy}
          />
        </FieldShell>

        <div className={styles.formActions}>
          <Button type="submit" loading={busy} icon={busy ? undefined : <ShieldCheck size={16} aria-hidden="true" />}>
            {busy ? "Updating…" : "Change account password"}
          </Button>
        </div>
      </form>
    </section>
  );
}

/* -------------------------------------------------------- vault passphrase */

function VaultPassphraseCard() {
  const vault = useVault();
  const { toast } = useToast();

  const [currentPassword, setCurrentPassword] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const strength = useMemo(() => passphraseStrength(passphrase), [passphrase]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (vault.status !== "unlocked" || !vault.key) {
      setError("Unlock your vault before changing its passphrase.");
      return;
    }
    if (!currentPassword) {
      setError("Enter your account password to authorise this change.");
      return;
    }
    if (passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH) {
      setError(`Use a vault passphrase of at least ${MIN_VAULT_PASSPHRASE_LENGTH} characters.`);
      return;
    }
    if (passphrase === currentPassword) {
      setError("Your vault passphrase must be different from your account password.");
      return;
    }
    if (passphrase !== confirm) {
      setError("The two vault passphrases do not match.");
      return;
    }
    setBusy(true);
    try {
      await vault.changePassphrase(currentPassword, passphrase);
      setCurrentPassword("");
      setPassphrase("");
      setConfirm("");
      toast({
        tone: "success",
        title: "Vault passphrase changed",
        description:
          "Your vault key was re-wrapped in this browser. The vault is now locked — unlock it with your new passphrase.",
      });
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "vault_not_initialized") {
        vault.reload();
      }
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={cn("card", styles.settingsCard)} aria-labelledby="vault-passphrase-title">
      <div className={styles.settingsCardHead}>
        <h2 id="vault-passphrase-title" className={styles.settingsCardTitle}>
          <KeyRound size={18} aria-hidden="true" />
          Vault passphrase
        </h2>
        <p className={styles.settingsCardText}>
          Changing the passphrase re-wraps your existing vault key under a new key derived in this
          browser. Files are not re-uploaded, and the old passphrase stops working immediately.
        </p>
      </div>

      {vault.status === "loading" ? (
        <p className={styles.inlineNote} role="status">
          <Spinner size={15} /> Checking vault state…
        </p>
      ) : vault.status === "error" ? (
        <Notice
          tone="danger"
          title="Could not load vault state"
          action={
            <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => vault.reload()}>
              Retry
            </Button>
          }
        >
          {vault.error ?? "The vault service did not respond."}
        </Notice>
      ) : vault.status === "uninitialized" ? (
        <div className={styles.keyNote}>
          <p>
            <strong>No vault exists yet.</strong> Choose a passphrase on the setup page to generate your
            encryption keys.
          </p>
          <div className={styles.noteActions}>
            <Link href="/setup-vault" className="btn btn-secondary btn-sm">
              Set up vault
            </Link>
          </div>
        </div>
      ) : vault.status === "locked" ? (
        <div className={styles.keyNote}>
          <p>
            <strong>Your vault is locked in this tab.</strong> Unlock it on the Encrypted files page first —
            re-wrapping the vault key has to happen in your browser with the key in memory.
          </p>
          <div className={styles.noteActions}>
            <Link href="/files" className="btn btn-secondary btn-sm">
              <KeyRound size={15} aria-hidden="true" />
              Unlock vault
            </Link>
          </div>
        </div>
      ) : (
        <form className={styles.formStack} onSubmit={handleSubmit} noValidate>
          {error ? (
            <Notice tone="danger" title="Could not change vault passphrase">
              {error}
            </Notice>
          ) : null}

          <FieldShell
            id="vault-current-password"
            label="Account password"
            hint="Proves this change is really you before the server accepts the new wrapped key."
          >
            <PasswordInput
              id="vault-current-password"
              name="current-password"
              placeholder="Your account password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              disabled={busy}
            />
          </FieldShell>

          <FieldShell
            id="vault-new-passphrase"
            label="New vault passphrase"
            hint="Pick something new — at least 12 characters. A multi-word phrase works best."
          >
            <PasswordInput
              id="vault-new-passphrase"
              name="new-vault-passphrase"
              placeholder="At least 12 characters"
              autoComplete="new-password"
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
              disabled={busy}
            />
            {passphrase ? (
              <div className={styles.strengthBlock}>
                <div className={styles.strengthRow}>
                  <progress
                    className="nv-progress nv-progress-thin nv-progress-rust"
                    max={4}
                    value={strength.score}
                    aria-label="New passphrase strength"
                  />
                  <span className={styles.strengthLabel}>{strength.label}</span>
                </div>
                <p className={styles.strengthHint}>{strength.hint}</p>
              </div>
            ) : null}
          </FieldShell>

          <FieldShell id="vault-confirm-passphrase" label="Confirm new vault passphrase">
            <PasswordInput
              id="vault-confirm-passphrase"
              name="confirm-vault-passphrase"
              placeholder="Type the new passphrase again"
              autoComplete="new-password"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              disabled={busy}
            />
          </FieldShell>

          <p className={styles.keyNote}>
            <strong>There is no recovery.</strong> If you forget the new passphrase, no one — including
            Northvault — can decrypt your files. Store it in a password manager before you confirm.
          </p>

          <div className={styles.formActions}>
            <Button
              type="submit"
              loading={busy}
              icon={busy ? undefined : <KeyRound size={16} aria-hidden="true" />}
            >
              {busy ? "Re-wrapping key…" : "Change vault passphrase"}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

/* --------------------------------------------------------------- sessions */

function SessionsCard() {
  const { toast } = useToast();
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await authApi.sessions();
        if (cancelled) return;
        setSessions(data.sessions);
        setError(null);
      } catch (caught) {
        if (!cancelled) setError(errorMessage(caught));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  function refreshSessions() {
    setLoading(true);
    setReloadKey((key) => key + 1);
  }

  const others = useMemo(() => (sessions ?? []).filter((session) => !session.current), [sessions]);

  async function revokeOne(session: SessionInfo) {
    if (busyId) return;
    setBusyId(session.id);
    try {
      await authApi.revokeSession(session.id);
      setSessions((previous) => (previous ? previous.filter((row) => row.id !== session.id) : previous));
      toast({
        tone: "success",
        title: "Session signed out",
        description: `${describeUserAgent(session.user_agent)} can no longer use this account.`,
      });
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "session_not_found") {
        setSessions((previous) => (previous ? previous.filter((row) => row.id !== session.id) : previous));
      } else {
        toast({ tone: "error", title: "Could not revoke session", description: errorMessage(caught) });
      }
    } finally {
      setBusyId(null);
    }
  }

  async function revokeOthers() {
    if (busyId) return;
    const count = others.length;
    if (count === 0) return;
    setBusyId("others");
    try {
      await authApi.revokeOtherSessions();
      setSessions((previous) => (previous ? previous.filter((row) => row.current) : previous));
      toast({
        tone: "success",
        title: "Other sessions signed out",
        description: `${count} other session${count === 1 ? "" : "s"} revoked. This device stays signed in.`,
      });
    } catch (caught) {
      toast({ tone: "error", title: "Could not sign out other sessions", description: errorMessage(caught) });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className={cn("card", styles.settingsCard)} aria-labelledby="sessions-title">
      <div className={styles.settingsCardHead}>
        <h2 id="sessions-title" className={styles.settingsCardTitle}>
          <Monitor size={18} aria-hidden="true" />
          Active sessions
        </h2>
        <p className={styles.settingsCardText}>
          Every browser or device with a valid refresh token for your account. Sign out anything you do
          not recognise — changing your account password also revokes all other sessions.
        </p>
      </div>

      <div className={styles.settingsHeadActions}>
        <Button
          variant="secondary"
          size="sm"
          icon={<RefreshCw size={14} aria-hidden="true" />}
          loading={loading}
          onClick={refreshSessions}
        >
          Refresh
        </Button>
        <Button
          variant="secondary"
          size="sm"
          loading={busyId === "others"}
          disabled={loading || others.length === 0 || (busyId !== null && busyId !== "others")}
          onClick={() => void revokeOthers()}
        >
          {busyId === "others"
            ? "Signing out…"
            : `Sign out other sessions${others.length > 0 ? ` (${others.length})` : ""}`}
        </Button>
      </div>

      {loading && sessions === null ? (
        <ul className={styles.sessionList} aria-hidden="true">
          {[0, 1].map((row) => (
            <li key={row} className={styles.sessionRow}>
              <Skeleton className="skeleton-round" />
              <div className={styles.sessionBody}>
                <Skeleton className="skeleton-line" />
                <Skeleton className="skeleton-line-short" />
              </div>
            </li>
          ))}
        </ul>
      ) : error && sessions === null ? (
        <Notice
          tone="danger"
          title="Could not load sessions"
          action={
            <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={refreshSessions}>
              Try again
            </Button>
          }
        >
          {error}
        </Notice>
      ) : sessions && sessions.length > 0 ? (
        <ul className={styles.sessionList}>
          {sessions.map((session) => {
            const mobile = /iPhone|iPad|iPod|Android|Mobile/i.test(session.user_agent ?? "");
            const label = describeUserAgent(session.user_agent);
            const revoking = busyId === session.id;
            const anyBusy = busyId !== null;
            return (
              <li key={session.id} className={styles.sessionRow}>
                <span className={styles.sessionIcon} aria-hidden="true">
                  {mobile ? <Smartphone size={17} /> : <Monitor size={17} />}
                </span>
                <div className={styles.sessionBody}>
                  <p className={styles.sessionTitle}>
                    <span>{label}</span>
                    {session.current ? <Badge tone="success">This device</Badge> : null}
                  </p>
                  <p className={styles.sessionMeta}>
                    Signed in {formatDateTime(session.created_at)} · Last active{" "}
                    {formatDateTime(session.last_used_at, "just now")} · Expires{" "}
                    {formatDateTime(session.expires_at)}
                    {session.ip_hash ? (
                      <>
                        <br />
                        Client fingerprint {session.ip_hash.slice(0, 14)}…
                      </>
                    ) : null}
                  </p>
                </div>
                {session.current ? null : (
                  <Button
                    variant="ghost"
                    size="sm"
                    loading={revoking}
                    disabled={anyBusy && !revoking}
                    onClick={() => void revokeOne(session)}
                    aria-label={`Sign out ${label} session`}
                  >
                    {revoking ? "Revoking…" : "Revoke"}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className={styles.keyNote}>No active sessions were returned. Refresh to check again.</p>
      )}
    </section>
  );
}

/* ------------------------------------------------------------ danger zone */

function DangerCard() {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function openModal() {
    setPassword("");
    setAcknowledged(false);
    setError(null);
    setOpen(true);
  }

  function closeModal() {
    if (busy) return;
    setOpen(false);
    setPassword("");
    setError(null);
  }

  async function handleDelete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!password) {
      setError("Enter your account password to confirm.");
      return;
    }
    if (!acknowledged) {
      setError("Tick the box to confirm you understand this cannot be undone.");
      return;
    }
    setBusy(true);
    try {
      await authApi.deleteAccount(password);
      clearTokens();
      toast({
        tone: "success",
        title: "Account deleted",
        description: "Your encrypted files, keys and cloud connections have been removed.",
      });
      // Full navigation drops all in-memory state (including any unlocked vault key).
      window.location.replace("/login");
    } catch (caught) {
      setError(errorMessage(caught));
      setBusy(false);
    }
  }

  return (
    <section className={cn("card", styles.settingsCard, styles.settingsDanger)} aria-labelledby="danger-title">
      <div className={styles.settingsCardHead}>
        <h2 id="danger-title" className={styles.settingsCardTitle}>
          <Trash2 size={18} aria-hidden="true" />
          Delete account
        </h2>
        <p className={styles.settingsCardText}>
          Permanently removes your account, every encrypted file and its key, your vault, cloud
          connections and audit history. Because your files are end-to-end encrypted, nothing here can
          be restored afterwards.
        </p>
      </div>

      <div className={styles.formActions}>
        <Button variant="danger" icon={<Trash2 size={16} aria-hidden="true" />} onClick={openModal}>
          Delete my account…
        </Button>
      </div>

      <Modal
        open={open}
        onClose={closeModal}
        tone="danger"
        title="Delete your account permanently?"
        description="This deletes your vault, all encrypted files, connected cloud accounts, active sessions and activity history. Cloud files themselves are untouched, but nothing stored in Northvault can be recovered."
        dismissible={!busy}
        footer={
          <>
            <Button variant="secondary" onClick={closeModal} disabled={busy}>
              Keep my account
            </Button>
            <Button type="submit" form="delete-account-form" variant="danger" loading={busy}>
              {busy ? "Deleting…" : "Delete account forever"}
            </Button>
          </>
        }
      >
        <form id="delete-account-form" className={styles.modalForm} onSubmit={handleDelete} noValidate>
          {error ? (
            <Notice tone="danger" title="Could not delete account">
              {error}
            </Notice>
          ) : null}
          <p className={styles.keyNote}>
            <strong>This cannot be undone.</strong> Confirm with your account password. Your vault
            passphrase cannot decrypt anything once the wrapped keys are gone.
          </p>
          <FieldShell id="delete-account-password" label="Account password">
            <PasswordInput
              id="delete-account-password"
              name="delete-account-password"
              placeholder="Your account password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={busy}
            />
          </FieldShell>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(event) => setAcknowledged(event.target.checked)}
              disabled={busy}
            />
            <span>
              I understand that my encrypted files and vault key will be permanently deleted and cannot
              be recovered.
            </span>
          </label>
        </form>
      </Modal>
    </section>
  );
}

/* ------------------------------------------------------------------- page */

export function SettingsView() {
  const { user } = useAuth();
  if (!user) return null;

  return (
    <>
      <PageHeader
        eyebrow="Settings"
        title="Account, vault and sessions"
        description="Manage how you sign in, how your vault key is wrapped, which devices stay signed in and what happens to your data if you leave."
      />

      <div className={styles.settingsGrid}>
        <div className={styles.settingsStack}>
          <ProfileCard />
          <PasswordCard />
        </div>
        <div className={styles.settingsStack}>
          <VaultPassphraseCard />
          <DangerCard />
        </div>
      </div>

      <SessionsCard />

      <p className={styles.settingsFootnote}>
        <CircleAlert size={14} aria-hidden="true" />
        Northvault staff cannot reset your vault passphrase or decrypt your files. Keep an offline copy of
        your passphrase somewhere safe.
      </p>
    </>
  );
}
