"use client";

import {
  ArrowUpRight,
  CircleCheck,
  Cloud,
  FolderOpen,
  Link2,
  RefreshCw,
  Unlink,
} from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

import styles from "@/components/workspace.module.css";
import { Modal } from "@/components/modal";
import { useToast } from "@/components/toast-provider";
import { Badge, Button, EmptyState, Notice, PageHeader, Skeleton } from "@/components/ui";
import { connectionsApi } from "@/lib/api";
import { cn } from "@/lib/cn";
import { errorMessage, formatDateTime, providerLabel, providerMonogram } from "@/lib/format";
import type { CloudConnection, ProviderInfo } from "@/lib/types";

const REASON_MESSAGES: Record<string, string> = {
  access_denied:
    "The sign-in was cancelled or access was denied at the provider. Nothing was connected — you can try again whenever you are ready.",
  invalid_request:
    "The provider rejected the authorization request. Check that the redirect URI registered with the provider matches this API, then try again.",
  invalid_state:
    "That sign-in attempt expired or did not start from this app. Connection attempts are single-use for your security — start again from this page.",
  connect_failed:
    "The provider accepted the sign-in, but Northvault could not finish the token exchange. Check the API logs and the provider console credentials, then try again.",
  provider_unknown: "That cloud provider is not supported by this deployment.",
};

function isSafeAuthorizationUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

export function ConnectionsView() {
  const { toast } = useToast();
  const router = useRouter();
  const searchParams = useSearchParams();

  const resultStatus = searchParams.get("status");
  const resultProvider = searchParams.get("provider");
  const resultReason = searchParams.get("reason");
  const [bannerDismissed, setBannerDismissed] = useState(false);

  const [providers, setProviders] = useState<ProviderInfo[] | null>(null);
  const [connections, setConnections] = useState<CloudConnection[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connectionsError, setConnectionsError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [authorizing, setAuthorizing] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [disconnectTarget, setDisconnectTarget] = useState<CloudConnection | null>(null);
  const [disconnectBusy, setDisconnectBusy] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [providersResult, connectionsResult] = await Promise.allSettled([
        connectionsApi.providers(),
        connectionsApi.list(),
      ]);
      if (cancelled) return;
      if (providersResult.status === "fulfilled") {
        setProviders(providersResult.value.providers);
        setLoadError(null);
      } else {
        setProviders(null);
        setLoadError(errorMessage(providersResult.reason));
      }
      if (connectionsResult.status === "fulfilled") {
        setConnections(connectionsResult.value.connections);
        setConnectionsError(null);
      } else {
        setConnections(null);
        setConnectionsError(errorMessage(connectionsResult.reason));
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  function reload() {
    setLoading(true);
    setReloadKey((key) => key + 1);
  }

  const banner = useMemo(() => {
    if (bannerDismissed) return null;
    if (resultStatus === "connected") {
      return {
        tone: "success" as const,
        title: `${resultProvider ? providerLabel(resultProvider) : "Cloud account"} connected`,
        text: "Read-only access is ready. Open the account below to browse folders and download files.",
        showReconnect: false,
      };
    }
    if (resultStatus === "error") {
      const reason = resultReason ?? "";
      return {
        tone: "danger" as const,
        title: "Cloud account not connected",
        text:
          REASON_MESSAGES[reason] ??
          "The cloud account could not be connected. Please try again, or check the server configuration.",
        showReconnect: false,
      };
    }
    return null;
  }, [bannerDismissed, resultProvider, resultReason, resultStatus]);

  function dismissBanner() {
    setBannerDismissed(true);
    router.replace("/connections", { scroll: false });
  }

  async function startAuthorization(providerId: string) {
    if (authorizing) return;
    setActionError(null);
    setAuthorizing(providerId);
    try {
      const { authorize_url } = await connectionsApi.authorize(providerId);
      if (!isSafeAuthorizationUrl(authorize_url)) {
        throw new Error("The server returned an invalid authorization URL.");
      }
      window.location.assign(authorize_url);
      // Keep the button in its loading state while the browser leaves the page.
    } catch (error) {
      setActionError(errorMessage(error));
      setAuthorizing(null);
      toast({ tone: "error", title: `Could not start ${providerLabel(providerId)} connection`, description: errorMessage(error) });
    }
  }

  function openDisconnect(connection: CloudConnection) {
    setDisconnectTarget(connection);
    setDisconnectError(null);
  }

  function closeDisconnect() {
    if (disconnectBusy) return;
    setDisconnectTarget(null);
    setDisconnectError(null);
  }

  async function confirmDisconnect() {
    if (!disconnectTarget || disconnectBusy) return;
    setDisconnectBusy(true);
    setDisconnectError(null);
    const target = disconnectTarget;
    try {
      await connectionsApi.disconnect(target.id);
      setConnections((previous) => (previous ? previous.filter((row) => row.id !== target.id) : previous));
      setDisconnectTarget(null);
      toast({
        tone: "success",
        title: "Cloud account disconnected",
        description: `${target.account_label} was removed and its stored tokens were deleted.`,
      });
    } catch (error) {
      setDisconnectError(errorMessage(error));
    } finally {
      setDisconnectBusy(false);
    }
  }

  const providerName = disconnectTarget ? disconnectTarget.provider_name || providerLabel(disconnectTarget.provider) : "";

  return (
    <>
      <PageHeader
        eyebrow="Cloud accounts"
        title="Read-only windows into your clouds"
        description="Connect Google Drive, Dropbox or OneDrive so you can browse folders and download files from one place. Northvault requests read-only scopes and can never edit, move or delete anything in your cloud."
        actions={
          <Button variant="secondary" icon={<RefreshCw size={15} aria-hidden="true" />} onClick={reload} loading={loading && providers !== null}>
            Refresh
          </Button>
        }
      />

      {banner ? (
        <Notice
          tone={banner.tone}
          title={banner.title}
          className={styles.bannerSpaced ?? ""}
          action={
            <button type="button" className="btn btn-secondary btn-sm" onClick={dismissBanner}>
              Dismiss
            </button>
          }
        >
          {banner.text}
        </Notice>
      ) : null}

      {actionError ? (
        <Notice tone="danger" title="Connection could not start" className={styles.bannerSpaced ?? ""}>
          {actionError}
        </Notice>
      ) : null}

      <section aria-labelledby="providers-title">
        <div className={styles.sectionTitleRow}>
          <h2 id="providers-title" className={styles.sectionTitle}>
            Supported providers
          </h2>
        </div>

        {loading && providers === null && !loadError ? (
          <div className={styles.providerGrid}>
            {[0, 1, 2].map((card) => (
              <div key={card} className={styles.providerCard} aria-hidden="true">
                <Skeleton className="skeleton-round" />
                <Skeleton className="skeleton-line" />
                <Skeleton className="skeleton-line-short" />
                <Skeleton className="skeleton-line" />
              </div>
            ))}
          </div>
        ) : loadError && providers === null ? (
          <Notice
            tone="danger"
            title="Could not load providers"
            action={
              <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={reload}>
                Try again
              </Button>
            }
          >
            {loadError}
          </Notice>
        ) : (
          <div className={styles.providerGrid}>
            {(providers ?? []).map((provider) => {
              const alreadyConnected = connections?.some((connection) => connection.provider === provider.id) ?? false;
              const busy = authorizing === provider.id;
              return (
                <article
                  key={provider.id}
                  className={cn(styles.providerCard, !provider.configured && styles.providerCardMuted)}
                >
                  <div className={styles.providerCardTop}>
                    <span className={styles.providerIcon} aria-hidden="true">
                      {providerMonogram(provider.id)}
                    </span>
                    <Badge tone={provider.configured ? "success" : "neutral"}>
                      {provider.configured ? "Available" : "Not configured"}
                    </Badge>
                  </div>
                  <h3 className={styles.providerName}>{provider.name}</h3>
                  <p className={styles.providerDesc}>{provider.description}</p>
                  {provider.scopes.length > 0 ? (
                    <ul className={styles.scopeList} aria-label={`Read-only scopes requested from ${provider.name}`}>
                      {provider.scopes.map((scope) => (
                        <li key={scope} className={styles.scopeChip}>
                          {scope}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {!provider.configured ? (
                    <p className={styles.providerNote}>
                      This provider is switched off on the server. An administrator needs to add its OAuth
                      client ID and secret to the API environment before it can be connected.
                    </p>
                  ) : null}
                  <div className={styles.providerActions}>
                    <Button
                      icon={<Link2 size={16} aria-hidden="true" />}
                      loading={busy}
                      disabled={!provider.configured || (authorizing !== null && !busy)}
                      onClick={() => void startAuthorization(provider.id)}
                      title={alreadyConnected ? `Connect another ${provider.name} account` : undefined}
                    >
                      {busy ? "Redirecting…" : alreadyConnected ? "Add another account" : `Connect ${provider.name}`}
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        )}

        <div className={styles.megaCard}>
          <span className={styles.megaBadge}>Not supported</span>
          <p className={styles.megaBody}>
            <strong>Mega is deliberately not supported.</strong> Mega does not offer an official OAuth API for
            third-party apps, so integrating it would mean collecting and storing your Mega password. We will
            not do that. To keep files in your encrypted vault, download them from Mega yourself and upload
            them on the Encrypted files page.
          </p>
        </div>
      </section>

      <section aria-labelledby="connected-title">
        <div className={styles.sectionTitleRow}>
          <h2 id="connected-title" className={styles.sectionTitle}>
            {connections ? `Connected accounts (${connections.length})` : "Connected accounts"}
          </h2>
        </div>

        {loading && connections === null && !connectionsError ? (
          <div className={styles.accountList} aria-hidden="true">
            {[0, 1].map((row) => (
              <div key={row} className={styles.accountCard}>
                <Skeleton className="skeleton-round" />
                <div className={styles.accountCopy}>
                  <Skeleton className="skeleton-line" />
                  <Skeleton className="skeleton-line-short" />
                </div>
              </div>
            ))}
          </div>
        ) : connectionsError && connections === null ? (
          <Notice
            tone="danger"
            title="Could not load connected accounts"
            action={
              <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={reload}>
                Try again
              </Button>
            }
          >
            {connectionsError}
          </Notice>
        ) : connections && connections.length > 0 ? (
          <div className={styles.accountList}>
            {connections.map((connection) => {
              const healthy = connection.status === "active";
              const busy = authorizing === connection.provider;
              return (
                <article key={connection.id} className={styles.accountCard}>
                  <span className={styles.providerIcon} aria-hidden="true">
                    {providerMonogram(connection.provider)}
                  </span>
                  <div className={styles.accountCopy}>
                    <p className={styles.accountName}>
                      <span>{connection.account_label}</span>
                      <Badge tone={healthy ? "success" : "warning"} icon={healthy ? <CircleCheck size={12} /> : undefined}>
                        {healthy ? "Active" : "Needs reconnecting"}
                      </Badge>
                    </p>
                    <p className={styles.accountMeta}>
                      {connection.provider_name || providerLabel(connection.provider)}
                      {connection.account_email ? ` · ${connection.account_email}` : ""}
                      <br />
                      Connected {formatDateTime(connection.created_at)}
                      {connection.last_synced_at ? ` · Last used ${formatDateTime(connection.last_synced_at)}` : ""}
                    </p>
                  </div>
                  <div className={styles.accountActions}>
                    <Link href={`/connections/${connection.id}`} className="btn btn-primary btn-sm">
                      <FolderOpen size={15} aria-hidden="true" />
                      Browse files
                    </Link>
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={<RefreshCw size={14} aria-hidden="true" />}
                      loading={busy}
                      disabled={authorizing !== null && !busy}
                      onClick={() => void startAuthorization(connection.provider)}
                    >
                      Reconnect
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<Unlink size={14} aria-hidden="true" />}
                      onClick={() => openDisconnect(connection)}
                    >
                      Disconnect
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className={`card ${styles.cardSection}`}>
            <EmptyState
              icon={<Cloud size={24} aria-hidden="true" />}
              title="No cloud accounts connected yet"
              description="Pick a provider above and sign in with the account you want to browse. Northvault stores encrypted refresh tokens so it can list folders on your behalf; you can disconnect at any time."
              action={
                providers && providers.some((provider) => provider.configured) ? (
                  <span className={styles.toolbarInfo}>
                    Choose <strong>Connect</strong> on a provider card to begin.
                  </span>
                ) : (
                  <span className={styles.toolbarInfo}>
                    No provider is configured on this server yet. Ask the administrator to add OAuth credentials.
                  </span>
                )
              }
            />
          </div>
        )}
      </section>

      <Modal
        open={disconnectTarget !== null}
        onClose={closeDisconnect}
        tone="danger"
        title="Disconnect this cloud account?"
        description="Northvault will delete its stored tokens for this account. Your files in the cloud are not touched, and you can reconnect at any time."
        dismissible={!disconnectBusy}
        footer={
          <>
            <Button variant="secondary" onClick={closeDisconnect} disabled={disconnectBusy}>
              Keep connected
            </Button>
            <Button variant="danger" loading={disconnectBusy} onClick={() => void confirmDisconnect()}>
              {disconnectBusy ? "Disconnecting…" : "Disconnect account"}
            </Button>
          </>
        }
      >
        {disconnectError ? (
          <Notice tone="danger" title="Could not disconnect">
            {disconnectError}
          </Notice>
        ) : null}
        {disconnectTarget ? (
          <p className={styles.modalFileSummary}>
            <ArrowUpRight size={16} aria-hidden="true" />
            <span>
              <strong>{disconnectTarget.account_label}</strong> · {providerName}
              {disconnectTarget.account_email ? ` · ${disconnectTarget.account_email}` : ""}
            </span>
          </p>
        ) : null}
      </Modal>
    </>
  );
}
