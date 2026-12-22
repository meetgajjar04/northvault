/** Formatting helpers shared by the UI. All output is locale-stable English. */

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Human readable binary size, e.g. 1536 -> "1.5 KB". */
export function formatBytes(bytes: number, fractionDigits = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), BYTE_UNITS.length - 1);
  const value = bytes / 1024 ** exponent;
  const digits = exponent === 0 ? 0 : fractionDigits;
  return `${value.toFixed(digits)} ${BYTE_UNITS[exponent]}`;
}

export function formatCount(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}

const dateFormatter = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

const dateTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const shortDateFormatter = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
});

/** Parse an API timestamp; returns null for invalid/empty input. */
export function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDate(value: string | null | undefined, fallback = "—"): string {
  const date = parseDate(value);
  return date ? dateFormatter.format(date) : fallback;
}

export function formatDateTime(value: string | null | undefined, fallback = "—"): string {
  const date = parseDate(value);
  return date ? dateTimeFormatter.format(date) : fallback;
}

export function formatShortDate(value: string | null | undefined, fallback = "—"): string {
  const date = parseDate(value);
  return date ? shortDateFormatter.format(date) : fallback;
}

/** Calendar day label for grouping (e.g. "Today", "Yesterday", "12 Mar 2026"). */
export function formatDayGroup(value: string | null | undefined): string {
  const date = parseDate(value);
  if (!date) return "Unknown date";
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayMs = 86_400_000;
  if (startOfDate === startOfToday) return "Today";
  if (startOfDate === startOfToday - dayMs) return "Yesterday";
  return dateFormatter.format(date);
}

/** Initials for avatars, max two letters. */
export function initials(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0]?.[0] ?? "";
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "";
  return (first + last).toUpperCase() || "?";
}

export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}

/** Whole-number percentage (0-100) without ever dividing by zero. */
export function percent(used: number, total: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
}

export type FileCategory =
  | "image"
  | "pdf"
  | "document"
  | "sheet"
  | "slides"
  | "text"
  | "archive"
  | "audio"
  | "video"
  | "code"
  | "file";

const EXTENSION_LABELS: [RegExp, FileCategory, string][] = [
  [/^(png|jpe?g|gif|webp|svg|bmp|tiff?|heic|avif)$/i, "image", "Image"],
  [/^pdf$/i, "pdf", "PDF"],
  [/^(docx?|odt|rtf|pages)$/i, "document", "Document"],
  [/^(xlsx?|csv|ods|numbers)$/i, "sheet", "Spreadsheet"],
  [/^(pptx?|odp|key)$/i, "slides", "Presentation"],
  [/^(txt|md|markdown|log)$/i, "text", "Text"],
  [/^(zip|rar|7z|tar|gz|bz2|xz)$/i, "archive", "Archive"],
  [/^(mp3|wav|flac|aac|ogg|m4a)$/i, "audio", "Audio"],
  [/^(mp4|mov|mkv|webm|avi|m4v)$/i, "video", "Video"],
  [/^(js|mjs|cjs|ts|tsx|jsx|json|html|css|py|rb|go|rs|java|c|cpp|sh|sql|yml|yaml|xml)$/i, "code", "Code"],
];

/** Classify a file by MIME type (preferred) or extension, for display only. */
export function classifyFile(name: string, mime: string): { category: FileCategory; label: string } {
  const type = mime.toLowerCase();
  if (type.startsWith("image/")) return { category: "image", label: "Image" };
  if (type === "application/pdf") return { category: "pdf", label: "PDF" };
  if (type.startsWith("audio/")) return { category: "audio", label: "Audio" };
  if (type.startsWith("video/")) return { category: "video", label: "Video" };
  if (/spreadsheet|excel|csv/.test(type)) return { category: "sheet", label: "Spreadsheet" };
  if (/presentation|powerpoint/.test(type)) return { category: "slides", label: "Presentation" };
  if (/word|document|opendocument\.text/.test(type)) return { category: "document", label: "Document" };
  if (type.startsWith("text/")) {
    const ext = extensionOf(name);
    for (const [pattern, category, label] of EXTENSION_LABELS) {
      if (pattern.test(ext)) return { category, label };
    }
    return { category: "text", label: "Text" };
  }
  if (/zip|compressed|tar|gzip|7z|rar/.test(type)) return { category: "archive", label: "Archive" };
  if (/spreadsheet|excel|csv/.test(type)) return { category: "sheet", label: "Spreadsheet" };
  if (/presentation|powerpoint/.test(type)) return { category: "slides", label: "Presentation" };
  if (/word|document|opendocument\.text/.test(type)) return { category: "document", label: "Document" };

  const ext = extensionOf(name);
  for (const [pattern, category, label] of EXTENSION_LABELS) {
    if (pattern.test(ext)) return { category, label };
  }
  return { category: "file", label: "File" };
}

export function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  if (index <= 0 || index === name.length - 1) return "";
  return name.slice(index + 1);
}

/** Short label for an activity event action code. */
export function activityLabel(action: string): string {
  const labels: Record<string, string> = {
    "user.registered": "Account created",
    "user.login": "Signed in",
    "user.logout": "Signed out",
    "user.profile_updated": "Profile updated",
    "user.password_changed": "Account password changed",
    "session.revoked": "Session revoked",
    "session.revoked_others": "Other sessions signed out",
    "session.refresh_reuse_detected": "Suspicious session reuse blocked",
    "vault.initialized": "Vault created",
    "vault.key_rotated": "Vault passphrase changed",
    "file.uploaded": "Encrypted file uploaded",
    "file.downloaded": "Encrypted file downloaded",
    "file.renamed": "File renamed",
    "file.deleted": "File deleted",
    "connection.authorization_started": "Cloud connection started",
    "connection.connected": "Cloud account connected",
    "connection.failed": "Cloud connection failed",
    "connection.disconnected": "Cloud account disconnected",
    "cloud.file_downloaded": "File downloaded from cloud account",
  };
  return (
    labels[action] ??
    action
      .split(".")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1).replace(/_/g, " "))
      .join(" ")
  );
}

/** Short readable label for a raw user-agent string. */
export function describeUserAgent(userAgent: string | null): string {
  if (!userAgent) return "Unknown browser";
  const ua = userAgent;
  let browser = "Browser";
  if (/Edg\//.test(ua)) browser = "Edge";
  else if (/OPR\//.test(ua)) browser = "Opera";
  else if (/Firefox\//.test(ua)) browser = "Firefox";
  else if (/Chrome\//.test(ua) && !/Chromium\//.test(ua)) browser = "Chrome";
  else if (/Safari\//.test(ua) && /Version\//.test(ua)) browser = "Safari";
  else if (/curl\//i.test(ua)) browser = "curl";

  let platform = "";
  if (/iPhone|iPad|iPod/.test(ua)) platform = "iOS";
  else if (/Android/.test(ua)) platform = "Android";
  else if (/Windows/.test(ua)) platform = "Windows";
  else if (/Mac OS X|Macintosh/.test(ua)) platform = "macOS";
  else if (/Linux/.test(ua)) platform = "Linux";

  return platform ? `${browser} on ${platform}` : browser;
}

/** Convert an unknown thrown value into a user-facing message. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "Something went wrong. Please try again.";
}

/** Human name for a cloud provider id from the API. */
export function providerLabel(id: string): string {
  const labels: Record<string, string> = {
    google_drive: "Google Drive",
    dropbox: "Dropbox",
    onedrive: "OneDrive",
    mega: "Mega",
  };
  return labels[id] ?? id;
}

/** Single-letter monogram for provider marks. */
export function providerMonogram(id: string): string {
  const marks: Record<string, string> = {
    google_drive: "G",
    dropbox: "D",
    onedrive: "O",
    mega: "M",
  };
  return marks[id] ?? (id.charAt(0).toUpperCase() || "?");
}

/** Extract the filename from a Content-Disposition header (RFC 5987 + quoted). */
export function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (utf8?.[1]) {
    try {
      return decodeURIComponent(utf8[1].trim());
    } catch {
      /* fall through */
    }
  }
  const quoted = /filename="((?:[^"\\]|\\.)*)"/i.exec(header);
  if (quoted?.[1]) return quoted[1].replace(/\\(.)/g, "$1");
  const plain = /filename=([^;]+)/i.exec(header);
  if (plain?.[1]) return plain[1].trim();
  return null;
}

/** Save bytes as a file using a temporary object URL. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Give the browser a moment to start the download before revoking.
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
