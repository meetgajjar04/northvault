"use client";

import {
  ArrowRight,
  ArrowUpRight,
  Cloud,
  Files,
  HardDrive,
  KeyRound,
  Lock,
  RefreshCw,
  Settings,
  ShieldCheck,
  UploadCloud,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

import styles from "@/components/workspace.module.css";
import { ActivityRow } from "@/components/activity-row";
import { useAuth } from "@/components/auth-provider";
import { Badge, Button, Notice, PageHeader, Skeleton } from "@/components/ui";
import { useVault } from "@/components/vault-provider";
import { activityApi, connectionsApi, filesApi } from "@/lib/api";
import {
  errorMessage,
  firstName,
  formatBytes,
  formatDate,
  formatDateTime,
  percent,
  providerLabel,
  providerMonogram,
} from "@/lib/format";
import type { ActivityEvent, CloudConnection, StorageUsage } from "@/lib/types";

interface Snapshot {
  storage: StorageUsage | null;
  fileCount: number | null;
  filesError: string | null;
  connections: CloudConnection[] | null;
  connectionsError: string | null;
  events: ActivityEvent[] | null;
  activityError: string | null;
}

const EMPTY_SNAPSHOT: Snapshot = {
  storage: null,
  fileCount: null,
  filesError: null,
  connections: null,
  connectionsError: null,
  events: null,
  activityError: null,
};

export function DashboardView() {
  const { user, refreshUser } = useAuth();
  const vault = useVault();
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY_SNAPSHOT);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [filesResult, connectionsResult, activityResult] = await Promise.allSettled([
        filesApi.list(1, 0),
        connectionsApi.list(),
        activityApi.list(5, 0),
      ]);
      // Best-effort refresh of the cached user (storage + vault flag).
      void refreshUser().catch(() => undefined);
      if (cancelled) return;
      setSnapshot({
        storage: filesResult.status === "fulfilled" ? filesResult.value.storage : null,
        fileCount: filesResult.status === "fulfilled" ? filesResult.value.total : null,
        filesError: filesResult.status === "rejected" ? errorMessage(filesResult.reason) : null,
        connections: connectionsResult.status === "fulfilled" ? connectionsResult.value.connections : null,
        connectionsError:
          connectionsResult.status === "rejected" ? errorMessage(connectionsResult.reason) : null,
        events: activityResult.status === "fulfilled" ? activityResult.value.items : null,
        activityError: activityResult.status === "rejected" ? errorMessage(activityResult.reason) : null,
      });
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshUser, reloadKey]);

  function retry() {
    setLoading(true);
    setReloadKey((key) => key + 1);
  }

  if (!user) return null;

  const usedBytes = snapshot.storage?.used_bytes ?? user.storage_used_bytes;
  const quotaBytes = snapshot.storage?.quota_bytes ?? user.storage_quota_bytes;
  const usedPercent = percent(usedBytes, quotaBytes);
  const activeConnections = snapshot.connections?.filter((item) => item.status === "active").length ?? 0;
  const erroredConnections = snapshot.connections?.filter((item) => item.status !== "active").length ?? 0;
  const vaultUnlocked = vault.status === "unlocked";
  const vaultUpdatedAt = vault.info?.updated_at;

  return (
    <>
      <PageHeader
        eyebrow="Overview"
        title={`Welcome back, ${firstName(user.name)}.`}
        description="Your encrypted vault, the clouds you have connected and the latest account activity — all in one quiet place."
        actions={
          <>
            <Link href="/files" className="btn btn-primary">
              <Files size={16} aria-hidden="true" />
              Open encrypted files
            </Link>
            <Link href="/connections" className="btn btn-secondary">
              <Cloud size={16} aria-hidden="true" />
              Cloud accounts
            </Link>
          </>
        }
      />

      <div className={styles.statGrid}>
        <article className={styles.statCard}>
          <p className={styles.statTop}>
            <HardDrive size={14} aria-hidden="true" /> Storage used
          </p>
          {loading && !snapshot.storage ? (
            <Skeleton className="skeleton-title" />
          ) : (
            <p className={styles.statValue}>{formatBytes(usedBytes)}</p>
          )}
          <p className={styles.statHint}>
            {usedPercent}% of your {formatBytes(quotaBytes)} quota · {formatBytes(Math.max(quotaBytes - usedBytes, 0))} free
          </p>
          <div className={styles.statFoot}>
            <progress
              className="nv-progress nv-progress-thin"
              value={usedPercent}
              max={100}
              aria-label="Storage used"
            />
          </div>
        </article>

        <article className={styles.statCard}>
          <p className={styles.statTop}>
            <Files size={14} aria-hidden="true" /> Sealed files
          </p>
          {loading && snapshot.fileCount === null ? (
            <Skeleton className="skeleton-title" />
          ) : (
            <p className={styles.statValue}>{snapshot.fileCount ?? "—"}</p>
          )}
          <p className={styles.statHint}>
            {snapshot.filesError
              ? snapshot.filesError
              : "Every file is encrypted in this browser with its own random 256-bit key."}
          </p>
        </article>

        <article className={styles.statCard}>
          <p className={styles.statTop}>
            <Cloud size={14} aria-hidden="true" /> Cloud accounts
          </p>
          {loading && snapshot.connections === null ? (
            <Skeleton className="skeleton-title" />
          ) : (
            <p className={styles.statValue}>
              {snapshot.connections ? activeConnections : "—"}
              {erroredConnections > 0 ? (
                <span> · {erroredConnections} needs attention</span>
              ) : null}
            </p>
          )}
          <p className={styles.statHint}>
            {snapshot.connectionsError
              ? snapshot.connectionsError
              : "Read-only connections. Northvault can browse and download, never edit or delete."}
          </p>
        </article>
      </div>

      <div className={styles.twoCol}>
        <section className={`${styles.vaultPanel}`} aria-labelledby="vault-panel-title">
          <p className={styles.vaultKicker}>
            <ShieldCheck size={15} aria-hidden="true" /> Vault status
          </p>
          <h2 id="vault-panel-title" className={styles.vaultPanelTitle}>
            {vaultUnlocked
              ? "Your vault is unlocked in this tab."
              : vault.status === "loading"
                ? "Checking your vault…"
                : vault.status === "uninitialized"
                  ? "Your vault is not set up yet."
                  : "Your vault is locked."}
          </h2>
          <p className={styles.vaultPanelText}>
            {vaultUnlocked
              ? "The vault key lives only in this tab's memory. Uploads, downloads and renames are sealed locally before anything reaches the server."
              : "The wrapped vault key is stored on the server, but only your passphrase can unwrap it. Enter it on the files page to unlock your documents."}
          </p>
          <ul className={styles.vaultFacts}>
            <li>
              <KeyRound size={14} aria-hidden="true" />
              <span>
                Cipher <strong>AES-256-GCM</strong> · KDF <strong>PBKDF2-SHA256</strong> (
                {vault.info?.kdf_iterations?.toLocaleString("en-US") ?? "600,000"} iterations)
              </span>
            </li>
            <li>
              <Lock size={14} aria-hidden="true" />
              <span>
                {vaultUpdatedAt
                  ? `Key material last changed ${formatDate(vaultUpdatedAt)}`
                  : "Keys are generated in your browser and never sent in the clear"}
              </span>
            </li>
          </ul>
          <div className={styles.vaultPanelActions}>
            {vaultUnlocked ? (
              <>
                <Link href="/files" className={`btn ${styles.vaultLightBtn}`}>
                  <UploadCloud size={16} aria-hidden="true" />
                  Upload or download
                </Link>
                <button type="button" className={`btn ${styles.vaultGhostBtn}`} onClick={() => vault.lock()}>
                  <Lock size={15} aria-hidden="true" />
                  Lock now
                </button>
              </>
            ) : vault.status === "locked" ? (
              <Link href="/files" className={`btn ${styles.vaultLightBtn}`}>
                <KeyRound size={16} aria-hidden="true" />
                Unlock vault
              </Link>
            ) : vault.status === "error" ? (
              <Button variant="secondary" size="sm" icon={<RefreshCw size={15} />} onClick={() => vault.reload()}>
                Retry
              </Button>
            ) : vault.status === "uninitialized" ? (
              <Link href="/setup-vault" className={`btn ${styles.vaultLightBtn}`}>
                Set up vault
              </Link>
            ) : null}
          </div>
        </section>

        <section className={`card ${styles.cardSection}`} aria-labelledby="recent-activity-title">
          <div className={styles.sectionTitleRow}>
            <h2 id="recent-activity-title" className={styles.sectionTitle}>
              Recent activity
            </h2>
            <Link href="/activity" className="text-link">
              View all <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </div>

          {loading && snapshot.events === null && !snapshot.activityError ? (
            <div className={styles.activityList} aria-hidden="true">
              {[0, 1, 2, 3].map((row) => (
                <div key={row} className={styles.activityRow}>
                  <Skeleton className="skeleton-round" />
                  <div className={styles.activityBody}>
                    <Skeleton className="skeleton-line" />
                    <Skeleton className="skeleton-line-short" />
                  </div>
                </div>
              ))}
            </div>
          ) : snapshot.activityError ? (
            <Notice tone="warning" title="Activity feed unavailable">
              {snapshot.activityError}
            </Notice>
          ) : snapshot.events && snapshot.events.length > 0 ? (
            <ul className={styles.activityList}>
              {snapshot.events.slice(0, 5).map((event) => (
                <ActivityRow key={event.id} event={event} showDate />
              ))}
            </ul>
          ) : (
            <div className={styles.emptyInline}>
              <p className={styles.emptyInlineTitle}>No activity yet</p>
              <p className={styles.emptyInlineText}>
                Uploads, downloads, sign-ins and cloud connections will appear here as they happen.
              </p>
            </div>
          )}
        </section>
      </div>

      <div className={styles.twoCol}>
        <section className={`card ${styles.cardSection}`} aria-labelledby="connections-snapshot-title">
          <div className={styles.sectionTitleRow}>
            <h2 id="connections-snapshot-title" className={styles.sectionTitle}>
              Connected clouds
            </h2>
            <Link href="/connections" className="text-link">
              Manage <ArrowUpRight size={14} aria-hidden="true" />
            </Link>
          </div>

          {loading && snapshot.connections === null && !snapshot.connectionsError ? (
            <div className={styles.miniList} aria-hidden="true">
              {[0, 1].map((row) => (
                <div key={row} className={styles.miniRow}>
                  <Skeleton className="skeleton-round" />
                  <div className={styles.miniBody}>
                    <Skeleton className="skeleton-line" />
                    <Skeleton className="skeleton-line-short" />
                  </div>
                </div>
              ))}
            </div>
          ) : snapshot.connectionsError ? (
            <Notice tone="warning" title="Could not load connections">
              {snapshot.connectionsError}
            </Notice>
          ) : snapshot.connections && snapshot.connections.length > 0 ? (
            <div className={styles.miniList}>
              {snapshot.connections.slice(0, 3).map((connection) => (
                <Link
                  key={connection.id}
                  href={`/connections/${connection.id}`}
                  className={styles.miniRow}
                >
                  <span className={styles.miniIcon} aria-hidden="true">
                    {providerMonogram(connection.provider)}
                  </span>
                  <span className={styles.miniBody}>
                    <span className={styles.miniName}>{connection.account_label}</span>
                    <span className={styles.miniMeta}>
                      {connection.provider_name || providerLabel(connection.provider)}
                      {connection.account_email ? ` · ${connection.account_email}` : ""}
                    </span>
                  </span>
                  <Badge tone={connection.status === "active" ? "success" : "warning"}>
                    {connection.status === "active" ? "Active" : "Reconnect"}
                  </Badge>
                </Link>
              ))}
            </div>
          ) : (
            <div className={styles.emptyInline}>
              <p className={styles.emptyInlineTitle}>No cloud accounts connected</p>
              <p className={styles.emptyInlineText}>
                Link Google Drive, Dropbox or OneDrive with read-only access to browse and download
                documents without leaving Northvault.
              </p>
            </div>
          )}
        </section>

        <section className={`card ${styles.cardSection}`} aria-labelledby="shortcuts-title">
          <div className={styles.sectionTitleRow}>
            <h2 id="shortcuts-title" className={styles.sectionTitle}>
              Shortcuts
            </h2>
          </div>
          <div className={styles.miniList}>
            <Link href="/files" className={styles.miniRow}>
              <span className={styles.miniIcon} aria-hidden="true">
                <UploadCloud size={18} />
              </span>
              <span className={styles.miniBody}>
                <span className={styles.miniName}>Seal and upload a file</span>
                <span className={styles.miniMeta}>Encrypted on this device before upload · up to 100 MB</span>
              </span>
            </Link>
            <Link href="/connections" className={styles.miniRow}>
              <span className={styles.miniIcon} aria-hidden="true">
                <Cloud size={18} />
              </span>
              <span className={styles.miniBody}>
                <span className={styles.miniName}>Connect a cloud account</span>
                <span className={styles.miniMeta}>Google Drive, Dropbox or OneDrive · read-only</span>
              </span>
            </Link>
            <Link href="/settings" className={styles.miniRow}>
              <span className={styles.miniIcon} aria-hidden="true">
                <Settings size={18} />
              </span>
              <span className={styles.miniBody}>
                <span className={styles.miniName}>Rotate passphrase or review sessions</span>
                <span className={styles.miniMeta}>
                  {vaultUpdatedAt ? `Vault updated ${formatDateTime(vaultUpdatedAt)}` : "Security settings and active devices"}
                </span>
              </span>
            </Link>
          </div>
        </section>
      </div>

      {snapshot.filesError || snapshot.connectionsError || snapshot.activityError ? (
        <Notice
          tone="warning"
          title="Some dashboard data could not be loaded"
          action={
            <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={retry}>
              Retry
            </Button>
          }
        >
          The API returned an error for one or more sections. Your vault and files are unaffected.
        </Notice>
      ) : null}
    </>
  );
}
