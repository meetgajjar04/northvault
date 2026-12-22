"use client";

import {
  ArrowLeft,
  ChevronRight,
  Download,
  ExternalLink,
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  FolderOpen,
  HardDriveDownload,
  KeyRound,
  Link2,
  RefreshCw,
  Search,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import styles from "@/components/workspace.module.css";
import { useToast } from "@/components/toast-provider";
import { Badge, Button, EmptyState, Notice, PageHeader, Skeleton, Spinner } from "@/components/ui";
import { ApiError, connectionsApi } from "@/lib/api";
import { cn } from "@/lib/cn";
import {
  classifyFile,
  errorMessage,
  filenameFromDisposition,
  formatBytes,
  formatDate,
  providerLabel,
  saveBlob,
  type FileCategory,
} from "@/lib/format";
import type { CloudConnection, ProviderFile } from "@/lib/types";

interface Crumb {
  id: string;
  name: string;
}

const CATEGORY_ICON: Record<FileCategory, typeof File> = {
  image: FileImage,
  pdf: FileText,
  document: FileText,
  sheet: FileSpreadsheet,
  slides: FileText,
  text: FileText,
  archive: FileArchive,
  audio: FileAudio,
  video: FileVideo,
  code: FileCode,
  file: File,
};

const CATEGORY_CLASS: Record<FileCategory, string | undefined> = {
  image: styles.catImage,
  pdf: styles.catPdf,
  document: styles.catDocument,
  sheet: styles.catSheet,
  slides: styles.catSlides,
  text: undefined,
  archive: styles.catArchive,
  audio: styles.catAudio,
  video: styles.catVideo,
  code: styles.catCode,
  file: undefined,
};

function safeExternalUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function isConnectionExpired(error: unknown): error is ApiError {
  return error instanceof ApiError && error.code === "connection_expired";
}

export function ConnectionBrowser({ connectionId }: { connectionId: string }) {
  const { toast } = useToast();

  const [connection, setConnection] = useState<CloudConnection | null>(null);
  const [connectionChecked, setConnectionChecked] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);

  const [crumbs, setCrumbs] = useState<Crumb[]>([{ id: "", name: "Root" }]);
  const [items, setItems] = useState<ProviderFile[]>([]);
  const [nextToken, setNextToken] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [needsReconnect, setNeedsReconnect] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [authorizing, setAuthorizing] = useState(false);

  const currentFolderId = crumbs[crumbs.length - 1]?.id ?? "";

  const handleListingFailure = useCallback(
    (error: unknown, providerHint?: string | null) => {
      if (isConnectionExpired(error)) {
        setNeedsReconnect(error.reconnectProvider ?? providerHint ?? null);
        setListError(null);
      } else {
        setListError(errorMessage(error));
        setNeedsReconnect(null);
      }
    },
    [],
  );

  const loadFolder = useCallback(
    async (folderId: string, providerHint?: string | null) => {
      setListLoading(true);
      setListError(null);
      setNeedsReconnect(null);
      try {
        const data = await connectionsApi.browse(connectionId, folderId, null);
        setItems(data.items);
        setNextToken(data.next_page_token);
      } catch (error) {
        setItems([]);
        setNextToken(null);
        handleListingFailure(error, providerHint);
      } finally {
        setListLoading(false);
      }
    },
    [connectionId, handleListingFailure],
  );

  // Resolve the connection label and load the root folder in parallel.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setConnectionChecked(false);
      setConnectionError(null);
      setListLoading(true);
      try {
        const list = await connectionsApi.list();
        if (cancelled) return;
        const found = list.connections.find((row) => row.id === connectionId) ?? null;
        setConnection(found);
        if (!found) {
          setItems([]);
          setNextToken(null);
          setListLoading(false);
          setConnectionChecked(true);
          return;
        }
        setConnectionChecked(true);
        await loadFolder("", found.provider);
      } catch (error) {
        if (cancelled) return;
        setConnectionError(errorMessage(error));
        setConnectionChecked(true);
        setListLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connectionId, loadFolder]);

  async function openFolder(folder: ProviderFile) {
    if (listLoading) return;
    setQuery("");
    setCrumbs((previous) => [...previous, { id: folder.id, name: folder.name }]);
    await loadFolder(folder.id, connection?.provider);
  }

  async function openCrumb(index: number) {
    if (listLoading) return;
    const target = crumbs[index];
    if (!target || index === crumbs.length - 1) return;
    setQuery("");
    setCrumbs((previous) => previous.slice(0, index + 1));
    await loadFolder(target.id, connection?.provider);
  }

  async function reloadCurrent() {
    setConnectionChecked(false);
    setConnectionError(null);
    try {
      const list = await connectionsApi.list();
      const found = list.connections.find((row) => row.id === connectionId) ?? null;
      setConnection(found);
      setConnectionChecked(true);
      if (found) await loadFolder(currentFolderId, found.provider);
    } catch (error) {
      setConnectionError(errorMessage(error));
      setConnectionChecked(true);
      setListLoading(false);
    }
  }

  async function handleLoadMore() {
    if (!nextToken || loadingMore || listLoading) return;
    setLoadingMore(true);
    try {
      const data = await connectionsApi.browse(connectionId, currentFolderId, nextToken);
      setItems((previous) => {
        const seen = new Set(previous.map((item) => item.id));
        return [...previous, ...data.items.filter((item) => !seen.has(item.id))];
      });
      setNextToken(data.next_page_token);
    } catch (error) {
      if (isConnectionExpired(error)) {
        setNeedsReconnect(error.reconnectProvider ?? connection?.provider ?? null);
      } else {
        toast({ tone: "error", title: "Could not load more items", description: errorMessage(error) });
      }
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleDownload(file: ProviderFile) {
    if (downloadingId) return;
    setDownloadingId(file.id);
    try {
      const response = await connectionsApi.downloadFile(connectionId, file.id);
      const filename = filenameFromDisposition(response.headers.get("Content-Disposition")) ?? file.name;
      const blob = await response.blob();
      saveBlob(blob, filename);
      toast({ tone: "success", title: "Download started", description: filename });
    } catch (error) {
      if (isConnectionExpired(error)) {
        setNeedsReconnect(error.reconnectProvider ?? connection?.provider ?? null);
        toast({
          tone: "error",
          title: "This connection needs to be reconnected",
          description: errorMessage(error),
        });
      } else {
        toast({ tone: "error", title: `Could not download ${file.name}`, description: errorMessage(error) });
      }
    } finally {
      setDownloadingId(null);
    }
  }

  async function handleReconnect() {
    const providerId = needsReconnect || connection?.provider;
    if (!providerId || authorizing) return;
    setAuthorizing(true);
    try {
      const { authorize_url } = await connectionsApi.authorize(providerId);
      const url = new URL(authorize_url);
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Invalid authorization URL.");
      window.location.assign(url.toString());
    } catch (error) {
      setAuthorizing(false);
      toast({ tone: "error", title: "Could not start reconnect", description: errorMessage(error) });
    }
  }

  const sortedItems = useMemo(() => {
    const list = [...items];
    list.sort((a, b) => {
      if (a.is_folder !== b.is_folder) return a.is_folder ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
    });
    return list;
  }, [items]);

  const normalizedQuery = query.trim().toLowerCase();
  const visibleItems = normalizedQuery
    ? sortedItems.filter((item) => item.name.toLowerCase().includes(normalizedQuery))
    : sortedItems;

  const providerName = connection ? connection.provider_name || providerLabel(connection.provider) : "";
  const reconnectLabel = needsReconnect ? providerLabel(needsReconnect) : providerName;
  const isNotConnected = connectionChecked && !connection && !connectionError;

  return (
    <>
      <p className={styles.backRow}>
        <Link href="/connections" className="text-link">
          <ArrowLeft size={15} aria-hidden="true" /> All cloud accounts
        </Link>
      </p>

      {connectionError && !connection ? (
        <Notice
          tone="danger"
          title="Could not open this cloud account"
          action={
            <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => void reloadCurrent()}>
              Try again
            </Button>
          }
        >
          {connectionError}
        </Notice>
      ) : isNotConnected ? (
        <div className={`card ${styles.cardSection}`}>
          <EmptyState
            icon={<HardDriveDownload size={24} aria-hidden="true" />}
            title="Cloud account not found"
            description="This connection does not exist or was disconnected. Head back to Cloud accounts to connect a provider."
            action={
              <Link href="/connections" className="btn btn-primary">
                <Link2 size={16} aria-hidden="true" /> Manage cloud accounts
              </Link>
            }
          />
        </div>
      ) : (
        <>
          <PageHeader
            eyebrow={providerName ? `${providerName} · read-only` : "Cloud account"}
            title={connection ? connection.account_label : "Opening cloud account…"}
            description={
              connection
                ? `${connection.account_email ? `${connection.account_email} · ` : ""}Browse folders and download files from ${providerName}. Northvault never modifies anything in this account.`
                : "Loading the connected account and its folders."
            }
            actions={
              connection ? (
                <>
                  <Badge tone={connection.status === "active" ? "success" : "warning"}>
                    {connection.status === "active" ? "Active" : "Needs reconnecting"}
                  </Badge>
                  <Button
                    variant="secondary"
                    icon={<RefreshCw size={15} aria-hidden="true" />}
                    onClick={() => void reloadCurrent()}
                    loading={listLoading && connectionChecked}
                  >
                    Refresh
                  </Button>
                </>
              ) : null
            }
          />

          {needsReconnect ? (
            <Notice
              tone="warning"
              title={`${reconnectLabel || "This cloud account"} needs to be reconnected`}
              className={styles.bannerSpaced ?? ""}
              action={
                <Button
                  icon={<RefreshCw size={15} aria-hidden="true" />}
                  size="sm"
                  loading={authorizing}
                  onClick={() => void handleReconnect()}
                >
                  {authorizing ? "Redirecting…" : "Reconnect"}
                </Button>
              }
            >
              The provider rejected the stored credentials — this happens when access was revoked, the
              refresh token expired, or the server&apos;s encryption key changed. Reconnect to grant
              read-only access again.
            </Notice>
          ) : null}

          <div className={styles.browserBar}>
            <nav aria-label="Folder path" className={styles.crumbs}>
              {crumbs.map((crumb, index) => {
                const isLast = index === crumbs.length - 1;
                return (
                  <span key={`${crumb.id}-${index}`} className={styles.crumbGroup}>
                    {index > 0 ? <ChevronRight size={15} className={styles.crumbSep} aria-hidden="true" /> : null}
                    {isLast ? (
                      <span className={styles.crumbCurrent} aria-current="location">
                        {index === 0 ? <Folder size={15} aria-hidden="true" /> : null}
                        {crumb.name}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className={styles.crumbBtn}
                        onClick={() => void openCrumb(index)}
                        disabled={listLoading}
                      >
                        {index === 0 ? <Folder size={15} aria-hidden="true" /> : null}
                        {crumb.name}
                      </button>
                    )}
                  </span>
                );
              })}
            </nav>

            <div className={styles.browserTools}>
              <div className={styles.searchWrap}>
                <Search size={16} className={styles.searchIcon} aria-hidden="true" />
                <label htmlFor="cloud-search" className="sr-only">
                  Filter items in this folder
                </label>
                <input
                  id="cloud-search"
                  type="search"
                  className={`input ${styles.searchInput}`}
                  placeholder="Filter this folder…"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
            </div>
          </div>

          {listError ? (
            <Notice
              tone="danger"
              title="Could not list this folder"
              action={
                <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => void loadFolder(currentFolderId, connection?.provider)}>
                  Try again
                </Button>
              }
            >
              {listError}
            </Notice>
          ) : listLoading ? (
            <div className={`${styles.tableCard}`}>
              <div className={styles.tableLoading} role="status" aria-live="polite">
                <span className={styles.toolbarInfo}>Listing folder contents from {providerName || "the provider"}…</span>
                {[0, 1, 2, 3, 4].map((row) => (
                  <div key={row} className={styles.tableLoadingRow} aria-hidden="true">
                    <Skeleton className="skeleton-round" />
                    <div className={styles.fileText}>
                      <Skeleton className="skeleton-line" />
                      <Skeleton className="skeleton-line-short" />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : needsReconnect ? null : items.length === 0 ? (
            <div className={`card ${styles.cardSection}`}>
              <EmptyState
                icon={<FolderOpen size={24} aria-hidden="true" />}
                title={currentFolderId ? "This folder is empty" : "Nothing to show at the top level"}
                description={
                  currentFolderId
                    ? "There are no files or subfolders here. Use the folder path above to go back."
                    : `${providerName || "This provider"} returned no files or folders for this account. It may be empty, or access to its contents may be restricted.`
                }
                action={
                  crumbs.length > 1 ? (
                    <Button variant="secondary" onClick={() => void openCrumb(crumbs.length - 2)}>
                      <ArrowLeft size={15} aria-hidden="true" /> Go up one folder
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <>
              <div className={`${styles.tableCard} ${styles.filesTableCard}`}>
                <div className="table-scroll">
                  <table className={`data-table ${styles.filesTable}`}>
                    <caption className="sr-only">
                      Files and folders from {providerName || "the connected cloud account"}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Name</th>
                        <th scope="col" className="col-size">
                          Size
                        </th>
                        <th scope="col" className="col-date">
                          Modified
                        </th>
                        <th scope="col" className="cell-actions">
                          Actions
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleItems.map((item) => {
                        const externalUrl = safeExternalUrl(item.web_url);
                        if (item.is_folder) {
                          return (
                            <tr key={item.id}>
                              <td>
                                <button
                                  type="button"
                                  className={styles.folderLink}
                                  onClick={() => void openFolder(item)}
                                  aria-label={`Open folder ${item.name}`}
                                >
                                  <span className={cn(styles.fileIcon, styles.catArchive)} aria-hidden="true">
                                    <Folder size={18} />
                                  </span>
                                  <span>{item.name}</span>
                                </button>
                              </td>
                              <td className="col-size num">—</td>
                              <td className="col-date">{formatDate(item.modified_at)}</td>
                              <td className="cell-actions">
                                <button
                                  type="button"
                                  className="icon-btn"
                                  onClick={() => void openFolder(item)}
                                  aria-label={`Open folder ${item.name}`}
                                  title="Open folder"
                                  disabled={listLoading}
                                >
                                  <ChevronRight size={18} aria-hidden="true" />
                                </button>
                              </td>
                            </tr>
                          );
                        }

                        const kind = classifyFile(item.name, item.mime_type);
                        const KindIcon = CATEGORY_ICON[kind.category];
                        const downloading = downloadingId === item.id;
                        return (
                          <tr key={item.id}>
                            <td>
                              <div className={styles.fileCell}>
                                <span className={cn(styles.fileIcon, CATEGORY_CLASS[kind.category])} aria-hidden="true">
                                  <KindIcon size={18} />
                                </span>
                                <div className={styles.fileText}>
                                  <span className={styles.fileName} title={item.name}>
                                    {item.name}
                                  </span>
                                  <span className={styles.fileKind}>{kind.label} · in the cloud</span>
                                </div>
                              </div>
                            </td>
                            <td className="col-size num">{item.size === null ? "—" : formatBytes(item.size)}</td>
                            <td className="col-date">{formatDate(item.modified_at)}</td>
                            <td className="cell-actions">
                              <div className={styles.rowActions}>
                                {externalUrl ? (
                                  <a
                                    href={externalUrl}
                                    className="icon-btn"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    aria-label={`Open ${item.name} in ${providerName || "the provider"}`}
                                    title={`Open in ${providerName || "provider"}`}
                                  >
                                    <ExternalLink size={16} aria-hidden="true" />
                                  </a>
                                ) : null}
                                {item.is_downloadable ? (
                                  <button
                                    type="button"
                                    className="icon-btn"
                                    onClick={() => void handleDownload(item)}
                                    disabled={downloading || (downloadingId !== null && !downloading)}
                                    aria-label={`Download ${item.name}`}
                                    title="Download from cloud account"
                                  >
                                    {downloading ? <Spinner size={16} /> : <Download size={17} aria-hidden="true" />}
                                  </button>
                                ) : (
                                  <Badge tone="neutral">Not downloadable</Badge>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                      {visibleItems.length === 0 ? (
                        <tr>
                          <td colSpan={4}>
                            <EmptyState
                              icon={<Search size={22} aria-hidden="true" />}
                              title="No items match your filter"
                              description={`Nothing in this folder contains “${query.trim()}”.`}
                              action={
                                <Button variant="secondary" size="sm" onClick={() => setQuery("")}>
                                  Clear filter
                                </Button>
                              }
                            />
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className={styles.loadMoreRow}>
                <span>
                  {visibleItems.length === items.length
                    ? `${items.length} item${items.length === 1 ? "" : "s"} in this folder${nextToken ? " · more available" : ""}`
                    : `${visibleItems.length} of ${items.length} items match`}
                </span>
                {nextToken ? (
                  <Button variant="secondary" loading={loadingMore} onClick={() => void handleLoadMore()}>
                    {loadingMore ? "Loading…" : "Load more"}
                  </Button>
                ) : null}
              </div>
            </>
          )}

          <div className={styles.providerFootnote}>
            <KeyRound size={15} aria-hidden="true" />
            <p>
              Files downloaded from a cloud account are streamed through the API as-is — they are not
              added to your encrypted vault. To seal a cloud document in your vault, download it and then
              upload it on the{" "}
              <Link href="/files" className="text-link">
                Encrypted files
              </Link>{" "}
              page.
            </p>
          </div>
        </>
      )}
    </>
  );
}
