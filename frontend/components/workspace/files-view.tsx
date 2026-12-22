"use client";

import {
  CheckCircle2,
  CircleAlert,
  Download,
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  FolderLock,
  Pencil,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  UploadCloud,
  X,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from "react";

import styles from "@/components/workspace.module.css";
import { Modal } from "@/components/modal";
import { useToast } from "@/components/toast-provider";
import { Badge, Button, EmptyState, FieldShell, Notice, PageHeader, Skeleton, Spinner } from "@/components/ui";
import { VaultGate } from "@/components/vault-gate";
import { useVault } from "@/components/vault-provider";
import { filesApi } from "@/lib/api";
import { cn } from "@/lib/cn";
import {
  decodeEnvelopeHeader,
  decryptFile,
  encodeEnvelopeHeader,
  encryptFile,
  MAX_VAULT_FILE_BYTES,
  openEnvelope,
  sealFileMetadata,
} from "@/lib/crypto";
import {
  errorMessage,
  formatBytes,
  formatDate,
  saveBlob,
  type FileCategory,
} from "@/lib/format";
import { MAX_FILENAME_LENGTH } from "@/lib/validation";
import type { StorageUsage, VaultFile, VaultFileMetadata } from "@/lib/types";

const PAGE_SIZE = 24;

type DecryptedEntry =
  | { state: "ok"; metadata: VaultFileMetadata }
  | { state: "error"; message: string };

interface UploadTask {
  id: number;
  name: string;
  size: number;
  phase: "encrypting" | "uploading" | "done" | "error";
  error?: string;
}

type ActionKind = "download" | "delete";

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

const CATEGORY_LABEL: Record<FileCategory, string> = {
  image: "Image",
  pdf: "PDF",
  document: "Document",
  sheet: "Spreadsheet",
  slides: "Presentation",
  text: "Text",
  archive: "Archive",
  audio: "Audio",
  video: "Video",
  code: "Code",
  file: "File",
};

function classify(metadata: VaultFileMetadata): { category: FileCategory; label: string } {
  const type = metadata.type.toLowerCase();
  if (type.startsWith("image/")) return { category: "image", label: "Image" };
  if (type === "application/pdf") return { category: "pdf", label: "PDF" };
  if (type.startsWith("audio/")) return { category: "audio", label: "Audio" };
  if (type.startsWith("video/")) return { category: "video", label: "Video" };
  if (/spreadsheet|excel|csv/.test(type)) return { category: "sheet", label: "Spreadsheet" };
  if (/presentation|powerpoint/.test(type)) return { category: "slides", label: "Presentation" };
  if (/word|document|opendocument\.text/.test(type)) return { category: "document", label: "Document" };
  const ext = metadata.name.includes(".") ? metadata.name.split(".").pop()?.toLowerCase() ?? "" : "";
  const byExtension: [RegExp, FileCategory][] = [
    [/^(zip|rar|7z|tar|gz|bz2|xz)$/, "archive"],
    [/^(png|jpe?g|gif|webp|svg|bmp|heic|avif)$/, "image"],
    [/^(mp3|wav|flac|aac|ogg|m4a)$/, "audio"],
    [/^(mp4|mov|mkv|webm|avi|m4v)$/, "video"],
    [/^(xlsx?|ods|csv)$/, "sheet"],
    [/^(pptx?|odp)$/, "slides"],
    [/^(docx?|odt|rtf|pages)$/, "document"],
    [/^(js|mjs|cjs|ts|tsx|jsx|json|html|css|py|rb|go|rs|java|c|cpp|sh|sql|yml|yaml|xml)$/, "code"],
  ];
  for (const [pattern, category] of byExtension) {
    if (pattern.test(ext)) return { category, label: CATEGORY_LABEL[category] };
  }
  return { category: "file", label: "File" };
}

/** Outer component: wraps the workspace in the unlock gate. */
export function FilesView() {
  const vault = useVault();
  return (
    <VaultGate
      title="Your vault is locked"
      description="Enter your vault passphrase to unwrap your file keys. Decryption happens entirely in this browser tab — your passphrase is never sent to the server."
    >
      {vault.key ? <FilesWorkspace vaultKey={vault.key} /> : null}
    </VaultGate>
  );
}

function FilesWorkspace({ vaultKey }: { vaultKey: CryptoKey }) {
  const { toast } = useToast();
  const router = useRouter();
  const searchParams = useSearchParams();

  const [items, setItems] = useState<VaultFile[]>([]);
  const [total, setTotal] = useState(0);
  const [storage, setStorage] = useState<StorageUsage | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [entries, setEntries] = useState<Record<string, DecryptedEntry>>({});

  const [query, setQuery] = useState("");
  const [showWelcome, setShowWelcome] = useState(() => searchParams.get("welcome") === "1");

  const [tasks, setTasks] = useState<UploadTask[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const nextTaskId = useRef(1);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [activeAction, setActiveAction] = useState<{ id: string; kind: ActionKind } | null>(null);

  const [renameTarget, setRenameTarget] = useState<VaultFile | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<VaultFile | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  /* ------------------------------------------------------------- loading */

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await filesApi.list(PAGE_SIZE, 0);
        if (cancelled) return;
        setItems(data.items);
        setTotal(data.total);
        setStorage(data.storage);
        setLoadError(null);
        const ids = new Set(data.items.map((item) => item.id));
        setEntries((previous) => {
          const next: Record<string, DecryptedEntry> = {};
          for (const [id, entry] of Object.entries(previous)) {
            if (ids.has(id)) next[id] = entry;
          }
          return next;
        });
      } catch (error) {
        if (!cancelled) setLoadError(errorMessage(error));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  /** Re-fetch the most recent page (after an upload or delete). */
  function reloadList() {
    setLoading(true);
    setReloadKey((key) => key + 1);
  }

  async function handleLoadMore() {
    if (loadingMore) return;
    setLoadingMore(true);
    try {
      const data = await filesApi.list(PAGE_SIZE, items.length);
      setItems((previous) => {
        const seen = new Set(previous.map((item) => item.id));
        return [...previous, ...data.items.filter((item) => !seen.has(item.id))];
      });
      setTotal(data.total);
      setStorage(data.storage);
    } catch (error) {
      toast({ tone: "error", title: "Could not load more files", description: errorMessage(error) });
    } finally {
      setLoadingMore(false);
    }
  }

  /* ----------------------------------------------------- metadata decrypt */

  useEffect(() => {
    let cancelled = false;
    const pending = items.filter((item) => !(item.id in entries));
    if (pending.length === 0) return;
    (async () => {
      const results = await Promise.all(
        pending.map(async (item): Promise<[string, DecryptedEntry]> => {
          try {
            const opened = await openEnvelope(vaultKey, item.envelope);
            return [item.id, { state: "ok", metadata: opened.metadata }];
          } catch (error) {
            return [item.id, { state: "error", message: errorMessage(error) }];
          }
        }),
      );
      if (cancelled) return;
      setEntries((previous) => {
        const next = { ...previous };
        for (const [id, entry] of results) {
          // Do not overwrite an entry that arrived after this batch started.
          if (!(id in next)) next[id] = entry;
        }
        return next;
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [items, entries, vaultKey]);

  /* ------------------------------------------------------------- uploads */

  function openPicker() {
    fileInputRef.current?.click();
  }

  function updateTask(id: number, patch: Partial<UploadTask>) {
    setTasks((previous) => previous.map((task) => (task.id === id ? { ...task, ...patch } : task)));
  }

  async function uploadFiles(files: File[]) {
    if (files.length === 0) return;
    if (uploading) {
      toast({ tone: "info", title: "Uploads in progress", description: "Wait for the current batch to finish, then add more files." });
      return;
    }
    setUploading(true);
    if (query) setQuery("");

    let uploaded = 0;
    let failed = 0;

    for (const file of files) {
      const id = nextTaskId.current;
      nextTaskId.current += 1;
      const task: UploadTask = { id, name: file.name || "Untitled file", size: file.size, phase: "encrypting" };
      setTasks((previous) => [...previous.slice(-11), task]);

      if (file.size > MAX_VAULT_FILE_BYTES) {
        updateTask(id, {
          phase: "error",
          error: `Exceeds the ${formatBytes(MAX_VAULT_FILE_BYTES, 0)} per-file limit for in-browser encryption.`,
        });
        failed += 1;
        continue;
      }

      try {
        const buffer = await file.arrayBuffer();
        const encrypted = await encryptFile(vaultKey, new Uint8Array(buffer), {
          name: file.name || "Untitled file",
          type: file.type || "application/octet-stream",
        });
        updateTask(id, { phase: "uploading" });
        await filesApi.upload(encrypted.ciphertext, encodeEnvelopeHeader(encrypted.envelope));
        updateTask(id, { phase: "done" });
        uploaded += 1;
      } catch (error) {
        updateTask(id, { phase: "error", error: errorMessage(error) });
        failed += 1;
      }
    }

    setUploading(false);
    if (fileInputRef.current) fileInputRef.current.value = "";

    if (uploaded > 0) {
      toast({
        tone: "success",
        title: uploaded === 1 ? "File sealed and uploaded" : `${uploaded} files sealed and uploaded`,
        description: "Encrypted on this device before leaving your browser.",
      });
      reloadList();
    }
    if (failed > 0) {
      toast({
        tone: uploaded > 0 ? "info" : "error",
        title: uploaded > 0 ? `${failed} file${failed === 1 ? "" : "s"} could not be uploaded` : "Upload failed",
        description: "See the upload queue above the file list for details.",
      });
    }
  }

  function handleFileInput(event: ChangeEvent<HTMLInputElement>) {
    const files = event.target.files ? Array.from(event.target.files) : [];
    void uploadFiles(files);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    if (!dragActive) setDragActive(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragActive(false);
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragActive(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    void uploadFiles(files);
  }

  const pendingTasks = tasks.filter((task) => task.phase === "encrypting" || task.phase === "uploading").length;

  /* ------------------------------------------------------------ downloads */

  async function handleDownload(item: VaultFile) {
    if (activeAction) return;
    const entry = entries[item.id];
    if (!entry || entry.state !== "ok") return;

    setActiveAction({ id: item.id, kind: "download" });
    try {
      const response = await filesApi.download(item.id);
      const envelope = decodeEnvelopeHeader(response.headers.get("X-Vault-Envelope"));
      const ciphertext = new Uint8Array(await response.arrayBuffer());
      const { data, metadata } = await decryptFile(vaultKey, envelope, ciphertext);
      const blob = new Blob([data], { type: metadata.type || "application/octet-stream" });
      saveBlob(blob, metadata.name);
      toast({ tone: "success", title: "File decrypted and saved", description: metadata.name });
    } catch (error) {
      toast({ tone: "error", title: "Could not download file", description: errorMessage(error) });
    } finally {
      setActiveAction(null);
    }
  }

  /* --------------------------------------------------------------- rename */

  function openRename(item: VaultFile) {
    const entry = entries[item.id];
    if (!entry || entry.state !== "ok") return;
    setRenameTarget(item);
    setRenameValue(entry.metadata.name);
    setRenameError(null);
  }

  function closeRename() {
    if (renameBusy) return;
    setRenameTarget(null);
    setRenameError(null);
  }

  async function handleRenameSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!renameTarget || renameBusy) return;
    const clean = renameValue.trim();
    const entry = entries[renameTarget.id];
    if (!clean) {
      setRenameError("Enter a file name.");
      return;
    }
    if (clean.length > MAX_FILENAME_LENGTH) {
      setRenameError(`Keep the file name under ${MAX_FILENAME_LENGTH} characters.`);
      return;
    }
    if (entry && entry.state === "ok" && clean === entry.metadata.name) {
      closeRename();
      return;
    }

    setRenameBusy(true);
    setRenameError(null);
    try {
      const opened = await openEnvelope(vaultKey, renameTarget.envelope);
      const sealed = await sealFileMetadata(opened.fileKey, {
        name: clean,
        type: opened.metadata.type,
        size: opened.metadata.size,
      });
      const updated = await filesApi.rename(renameTarget.id, sealed);
      const nextMetadata: VaultFileMetadata = { ...opened.metadata, name: clean };
      setItems((previous) => previous.map((row) => (row.id === updated.id ? updated : row)));
      setEntries((previous) => ({ ...previous, [updated.id]: { state: "ok", metadata: nextMetadata } }));
      toast({ tone: "success", title: "File renamed", description: `Now called “${clean}”. New metadata is re-encrypted.` });
      setRenameTarget(null);
    } catch (error) {
      setRenameError(errorMessage(error));
    } finally {
      setRenameBusy(false);
    }
  }

  /* --------------------------------------------------------------- delete */

  function openDelete(item: VaultFile) {
    setDeleteTarget(item);
    setDeleteError(null);
  }

  function closeDelete() {
    if (deleteBusy) return;
    setDeleteTarget(null);
    setDeleteError(null);
  }

  async function handleDeleteConfirm() {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    const target = deleteTarget;
    const entry = entries[target.id];
    const label = entry && entry.state === "ok" ? entry.metadata.name : "the file";
    try {
      await filesApi.remove(target.id);
      setItems((previous) => previous.filter((row) => row.id !== target.id));
      setTotal((previous) => Math.max(previous - 1, 0));
      setDeleteTarget(null);
      toast({ tone: "success", title: "File deleted", description: `“${label}” and its encrypted key were removed.` });
      reloadList();
    } catch (error) {
      setDeleteError(errorMessage(error));
    } finally {
      setDeleteBusy(false);
    }
  }

  /* ---------------------------------------------------------- derived view */

  const decryptedCount = useMemo(
    () => Object.values(entries).filter((entry) => entry.state === "ok").length,
    [entries],
  );
  const errorCount = useMemo(
    () => Object.values(entries).filter((entry) => entry.state === "error").length,
    [entries],
  );
  const stillDecrypting = items.length > 0 && Object.keys(entries).length < items.length;

  const normalizedQuery = query.trim().toLowerCase();
  const visibleItems = normalizedQuery
    ? items.filter((item) => {
        const entry = entries[item.id];
        return entry && entry.state === "ok" && entry.metadata.name.toLowerCase().includes(normalizedQuery);
      })
    : items;

  const usedPercent =
    storage && storage.quota_bytes > 0
      ? Math.min(100, Math.max(0, Math.round((storage.used_bytes / storage.quota_bytes) * 100)))
      : 0;

  return (
    <>
      <PageHeader
        eyebrow="Encrypted files"
        title="Your sealed archive"
        description="Every file below was encrypted in a browser tab before it was uploaded. Names and contents are decrypted locally, only while your vault is unlocked."
        actions={
          <Button icon={<UploadCloud size={17} aria-hidden="true" />} onClick={openPicker} loading={uploading}>
            {uploading ? "Sealing files…" : "Upload files"}
          </Button>
        }
      />

      {showWelcome ? (
        <Notice
          tone="success"
          title="Your vault is ready"
          className={styles.welcomeNotice ?? ""}
          action={
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss welcome message"
              onClick={() => {
                setShowWelcome(false);
                router.replace("/files", { scroll: false });
              }}
            >
              <X size={16} aria-hidden="true" />
            </button>
          }
        >
          Drop a file below or choose one from your device. It is encrypted here, in this tab, before a
          single byte is sent to the server.
        </Notice>
      ) : null}

      {storage ? (
        <div className={styles.storageStrip}>
          <div className={styles.storageStripRow}>
            <span>
              <strong>{formatBytes(storage.used_bytes)}</strong> of {formatBytes(storage.quota_bytes)} stored ·{" "}
              {total} sealed file{total === 1 ? "" : "s"}
            </span>
            <span>{usedPercent}% used</span>
          </div>
          <progress
            className="nv-progress nv-progress-thin"
            value={usedPercent}
            max={100}
            aria-label="Storage quota used"
          />
        </div>
      ) : null}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        className={styles.hiddenInput}
        onChange={handleFileInput}
        tabIndex={-1}
        aria-hidden="true"
      />

      <div
        className={cn(styles.dropZone, dragActive && styles.dropZoneActive, styles.uploadPanel)}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <span className={styles.dropIcon} aria-hidden="true">
          {uploading ? <Spinner size={22} /> : <UploadCloud size={22} />}
        </span>
        <div className={styles.dropCopy}>
          <p className={styles.dropTitle}>
            {dragActive ? "Release to seal and upload" : "Drop files here to encrypt and store"}
          </p>
          <p className={styles.dropText}>
            Or choose files from your device. Up to {formatBytes(MAX_VAULT_FILE_BYTES, 0)} per file · AES-256-GCM in your browser ·
            server receives ciphertext only.
          </p>
        </div>
        <div className={styles.dropActions}>
          <Button
            variant="secondary"
            onClick={openPicker}
            loading={uploading}
            icon={uploading ? undefined : <UploadCloud size={16} aria-hidden="true" />}
          >
            {uploading ? "Uploading…" : "Choose files"}
          </Button>
        </div>
      </div>

      {tasks.length > 0 ? (
        <section className={styles.uploadQueue} aria-label="Upload queue">
          <div className={styles.queueHead}>
            <span>
              Upload queue · {tasks.filter((task) => task.phase === "done").length} of {tasks.length} sealed
              {pendingTasks > 0 ? " · working…" : ""}
            </span>
            {pendingTasks === 0 ? (
              <button type="button" className="text-link" onClick={() => setTasks([])}>
                Dismiss
              </button>
            ) : null}
          </div>
          <ul className={styles.queueList}>
            {tasks.map((task) => (
              <li key={task.id} className={styles.queueRow}>
                <span
                  className={cn(
                    styles.queueIcon,
                    task.phase === "done" && styles.toneSuccess,
                    task.phase === "error" && styles.toneDanger,
                    (task.phase === "encrypting" || task.phase === "uploading") && styles.toneInfo,
                  )}
                  aria-hidden="true"
                >
                  {task.phase === "done" ? (
                    <CheckCircle2 size={15} />
                  ) : task.phase === "error" ? (
                    <CircleAlert size={15} />
                  ) : (
                    <Spinner size={15} />
                  )}
                </span>
                <div className={styles.queueBody}>
                  <p className={styles.queueName}>{task.name}</p>
                  <p className={styles.queueMeta}>{formatBytes(task.size)}</p>
                  {task.error ? (
                    <p className={styles.queueError} role="alert">
                      {task.error}
                    </p>
                  ) : null}
                </div>
                <span className={styles.queuePhase}>
                  {task.phase === "encrypting"
                    ? "Encrypting"
                    : task.phase === "uploading"
                      ? "Uploading"
                      : task.phase === "done"
                        ? "Sealed"
                        : "Failed"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {loadError && items.length === 0 ? (
        <div className={styles.errorPanel}>
          <Notice
            tone="danger"
            title="Could not load your files"
            action={
              <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={reloadList}>
                Try again
              </Button>
            }
          >
            {loadError}
          </Notice>
        </div>
      ) : loading ? (
        <div className={styles.tableCard}>
          <div className={styles.tableLoading} role="status" aria-live="polite">
            <span className={styles.toolbarInfo}>Fetching and decrypting your file list…</span>
            {[0, 1, 2, 3].map((row) => (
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
      ) : items.length === 0 ? (
        <div className={styles.tableCard}>
          <EmptyState
            icon={<FolderLock size={24} aria-hidden="true" />}
            title="Nothing sealed yet"
            description="Upload your first document. It will be encrypted on this device with a fresh 256-bit key before it is stored — we will never be able to read it."
            action={
              <Button icon={<UploadCloud size={16} aria-hidden="true" />} onClick={openPicker}>
                Seal your first file
              </Button>
            }
          />
        </div>
      ) : (
        <>
          <div className={styles.fileToolbar}>
            <div className={styles.searchWrap}>
              <Search size={16} className={styles.searchIcon} aria-hidden="true" />
              <label htmlFor="file-search" className="sr-only">
                Search decrypted file names
              </label>
              <input
                id="file-search"
                type="search"
                className={`input ${styles.searchInput}`}
                placeholder="Search decrypted names…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            <p className={styles.toolbarInfo}>
              {stillDecrypting ? (
                <span className={styles.decryptingNote}>
                  <Spinner size={13} /> Decrypting names…
                </span>
              ) : (
                <>
                  Showing <strong>{visibleItems.length}</strong> of <strong>{total}</strong> sealed file
                  {total === 1 ? "" : "s"}
                  {normalizedQuery ? ` · ${visibleItems.length} match “${query.trim()}”` : ""}
                </>
              )}
            </p>
          </div>

          {errorCount > 0 ? (
            <Notice tone="warning" title={`${errorCount} file${errorCount === 1 ? "" : "s"} could not be decrypted`}>
              Metadata for these entries failed its integrity check or was encrypted with another key. They
              are listed but cannot be opened from this vault.
            </Notice>
          ) : null}

          <div className={`${styles.tableCard} ${styles.filesTableCard}`}>
            <div className="table-scroll">
              <table className={`data-table ${styles.filesTable}`}>
                <caption className="sr-only">Encrypted files in your vault, decrypted locally for display</caption>
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col" className="col-size">
                      Size
                    </th>
                    <th scope="col" className="col-date">
                      Uploaded
                    </th>
                    <th scope="col" className="cell-actions">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleItems.map((item) => {
                    const entry = entries[item.id];
                    const downloading = activeAction?.id === item.id && activeAction.kind === "download";
                    const busy = activeAction?.id === item.id;
                    if (!entry) {
                      return (
                        <tr key={item.id}>
                          <td>
                            <div className={styles.fileCell} aria-hidden="true">
                              <Skeleton className="skeleton-round" />
                              <div className={styles.fileText}>
                                <Skeleton className="skeleton-line" />
                                <Skeleton className="skeleton-line-short" />
                              </div>
                            </div>
                          </td>
                          <td className="col-size">
                            <Skeleton className="skeleton-line-short" />
                          </td>
                          <td className="col-date">
                            <Skeleton className="skeleton-line-short" />
                          </td>
                          <td className="cell-actions">
                            <Spinner size={15} />
                          </td>
                        </tr>
                      );
                    }
                    if (entry.state === "error") {
                      return (
                        <tr key={item.id}>
                          <td>
                            <div className={styles.fileCell}>
                              <span className={`${styles.fileIcon} ${styles.toneDanger ?? ""}`} aria-hidden="true">
                                <CircleAlert size={18} />
                              </span>
                              <div className={styles.fileText}>
                                <span className={styles.fileName}>Unreadable encrypted file</span>
                                <span className={styles.fileKind}>
                                  ID {item.id.slice(0, 8)}… · {entry.message}
                                </span>
                              </div>
                            </div>
                          </td>
                          <td className="col-size num">{formatBytes(Math.max(item.ciphertext_size - 16, 0))}</td>
                          <td className="col-date">{formatDate(item.created_at)}</td>
                          <td className="cell-actions">
                            <Badge tone="danger">Undecryptable</Badge>
                          </td>
                        </tr>
                      );
                    }

                    const { metadata } = entry;
                    const kind = classify(metadata);
                    const CategoryIcon = CATEGORY_ICON[kind.category];
                    return (
                      <tr key={item.id}>
                        <td>
                          <div className={styles.fileCell}>
                            <span
                              className={cn(styles.fileIcon, CATEGORY_CLASS[kind.category])}
                              aria-hidden="true"
                            >
                              <CategoryIcon size={18} />
                            </span>
                            <div className={styles.fileText}>
                              <span className={styles.fileName} title={metadata.name}>
                                {metadata.name}
                              </span>
                              <span className={styles.fileKind} title={metadata.type}>
                                {kind.label} · encrypted
                              </span>
                            </div>
                          </div>
                        </td>
                        <td className="col-size num">{formatBytes(metadata.size)}</td>
                        <td className="col-date">{formatDate(item.created_at)}</td>
                        <td className="cell-actions">
                          <div className={styles.rowActions}>
                            <button
                              type="button"
                              className="icon-btn"
                              onClick={() => void handleDownload(item)}
                              disabled={busy || uploading}
                              aria-label={`Download and decrypt ${metadata.name}`}
                              title="Decrypt and download"
                            >
                              {downloading ? <Spinner size={16} /> : <Download size={17} aria-hidden="true" />}
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              onClick={() => openRename(item)}
                              disabled={busy || uploading}
                              aria-label={`Rename ${metadata.name}`}
                              title="Rename (re-encrypts metadata)"
                            >
                              <Pencil size={16} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="icon-btn icon-btn-danger"
                              onClick={() => openDelete(item)}
                              disabled={busy || uploading}
                              aria-label={`Delete ${metadata.name}`}
                              title="Delete permanently"
                            >
                              <Trash2 size={16} aria-hidden="true" />
                            </button>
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
                          title="No files match your search"
                          description={`None of the decrypted file names contain “${query.trim()}”.`}
                          action={
                            <Button variant="secondary" size="sm" onClick={() => setQuery("")}>
                              Clear search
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
              {items.length < total
                ? `${items.length} of ${total} files loaded${decryptedCount > 0 ? " · names decrypted locally" : ""}`
                : `All ${total} sealed file${total === 1 ? "" : "s"} loaded · ${formatBytes(storage?.used_bytes ?? 0)} encrypted`}
            </span>
            {items.length < total ? (
              <Button variant="secondary" loading={loadingMore} onClick={() => void handleLoadMore()}>
                {loadingMore ? "Loading…" : `Load ${Math.min(PAGE_SIZE, total - items.length)} more`}
              </Button>
            ) : null}
          </div>
        </>
      )}

      

      {/* ---------------------------------------------------------- modals */}

      <Modal
        open={renameTarget !== null}
        onClose={closeRename}
        title="Rename file"
        description="The new name is encrypted with this file's key before it is sent. The encrypted contents are not touched."
        dismissible={!renameBusy}
        footer={
          <>
            <Button variant="secondary" onClick={closeRename} disabled={renameBusy}>
              Cancel
            </Button>
            <Button type="submit" form="rename-form" loading={renameBusy}>
              {renameBusy ? "Encrypting…" : "Save name"}
            </Button>
          </>
        }
      >
        <form id="rename-form" className={styles.modalForm} onSubmit={handleRenameSubmit} noValidate>
          {renameError ? (
            <Notice tone="danger" title="Could not rename">
              {renameError}
            </Notice>
          ) : null}
          <FieldShell id="rename-input" label="File name" hint="Up to 180 characters. The extension is kept as part of the name.">
            <input
              id="rename-input"
              className="input"
              type="text"
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              maxLength={MAX_FILENAME_LENGTH}
              autoComplete="off"
              spellCheck={false}
              disabled={renameBusy}
              autoFocus
            />
          </FieldShell>
        </form>
      </Modal>

      <Modal
        open={deleteTarget !== null}
        onClose={closeDelete}
        tone="danger"
        title="Delete this file permanently?"
        description="This removes the ciphertext and its wrapped key from the server. It cannot be undone, and nobody — including Northvault — can recover it afterwards."
        dismissible={!deleteBusy}
        footer={
          <>
            <Button variant="secondary" onClick={closeDelete} disabled={deleteBusy}>
              Keep file
            </Button>
            <Button variant="danger" loading={deleteBusy} onClick={() => void handleDeleteConfirm()}>
              {deleteBusy ? "Deleting…" : "Delete permanently"}
            </Button>
          </>
        }
      >
        {deleteError ? (
          <Notice tone="danger" title="Could not delete">
            {deleteError}
          </Notice>
        ) : null}
        {deleteTarget ? (
          <p className={styles.modalFileSummary}>
            <ShieldCheck size={16} aria-hidden="true" />
            <span>
              You are about to delete{" "}
              <strong>
                {entries[deleteTarget.id]?.state === "ok"
                  ? (entries[deleteTarget.id] as { state: "ok"; metadata: VaultFileMetadata }).metadata.name
                  : "this encrypted file"}
              </strong>
              .
            </span>
          </p>
        ) : null}
      </Modal>
    </>
  );
}
