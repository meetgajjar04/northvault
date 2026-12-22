import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  CloudDownload,
  Download,
  KeyRound,
  Link2,
  Lock,
  LogIn,
  LogOut,
  Monitor,
  Pencil,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Unlink,
  UploadCloud,
  User,
  Users,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import styles from "@/components/workspace.module.css";
import { cn } from "@/lib/cn";
import { activityLabel, formatBytes, formatDateTime, formatShortDate, providerLabel } from "@/lib/format";
import type { ActivityEvent } from "@/lib/types";

type Tone = "success" | "info" | "warn" | "danger" | "rust";

interface ActionDisplay {
  icon: LucideIcon;
  tone: Tone;
}

const ACTION_DISPLAY: Record<string, ActionDisplay> = {
  "user.registered": { icon: Sparkles, tone: "rust" },
  "user.login": { icon: LogIn, tone: "success" },
  "user.logout": { icon: LogOut, tone: "info" },
  "user.profile_updated": { icon: User, tone: "info" },
  "user.password_changed": { icon: Lock, tone: "warn" },
  "session.revoked": { icon: Monitor, tone: "info" },
  "session.revoked_others": { icon: Users, tone: "warn" },
  "session.refresh_reuse_detected": { icon: ShieldAlert, tone: "danger" },
  "vault.initialized": { icon: KeyRound, tone: "rust" },
  "vault.key_rotated": { icon: RefreshCw, tone: "warn" },
  "file.uploaded": { icon: UploadCloud, tone: "success" },
  "file.downloaded": { icon: Download, tone: "info" },
  "file.renamed": { icon: Pencil, tone: "info" },
  "file.deleted": { icon: Trash2, tone: "danger" },
  "connection.authorization_started": { icon: Link2, tone: "info" },
  "connection.connected": { icon: CheckCircle2, tone: "success" },
  "connection.failed": { icon: AlertTriangle, tone: "warn" },
  "connection.disconnected": { icon: Unlink, tone: "rust" },
  "cloud.file_downloaded": { icon: CloudDownload, tone: "info" },
};

const TONE_CLASS: Record<Tone, string> = {
  success: styles.toneSuccess ?? "",
  info: styles.toneInfo ?? "",
  warn: styles.toneWarn ?? "",
  danger: styles.toneDanger ?? "",
  rust: styles.toneRust ?? "",
};

const FALLBACK: ActionDisplay = { icon: Clock, tone: "info" };

function describeEvent(event: ActivityEvent): string {
  const parts: string[] = [];
  const metadata = event.metadata ?? {};

  if (typeof metadata.provider === "string" && metadata.provider) {
    parts.push(providerLabel(metadata.provider));
  }
  if (typeof metadata.ciphertext_size === "number") {
    parts.push(`ciphertext ${formatBytes(metadata.ciphertext_size)}`);
  }
  if (typeof metadata.size === "number") {
    parts.push(formatBytes(metadata.size));
  }
  if (typeof metadata.count === "number") {
    parts.push(`${metadata.count} ${metadata.count === 1 ? "session" : "sessions"}`);
  }
  if (event.resource_type) {
    const kind = event.resource_type.replace(/_/g, " ");
    const shortId = event.resource_id ? ` ${event.resource_id.slice(0, 8)}…` : "";
    parts.push(`${kind}${shortId}`);
  }
  if (event.ip_hash) {
    parts.push(`client ${event.ip_hash.slice(0, 10)}…`);
  }
  return parts.join(" · ");
}

export function ActivityRow({ event, showDate = false }: { event: ActivityEvent; showDate?: boolean }) {
  const display = ACTION_DISPLAY[event.action] ?? FALLBACK;
  const Icon = display.icon;
  const description = describeEvent(event);
  return (
    <li className={styles.activityRow}>
      <span className={cn(styles.activityIcon, TONE_CLASS[display.tone])} aria-hidden="true">
        <Icon size={16} strokeWidth={2} />
      </span>
      <div className={styles.activityBody}>
        <p className={styles.activityTitle}>{activityLabel(event.action)}</p>
        {description ? <p className={styles.activityDesc}>{description}</p> : null}
      </div>
      {showDate ? (
        <time className={styles.activityTime} dateTime={event.created_at} title={formatDateTime(event.created_at)}>
          {formatShortDate(event.created_at)}
        </time>
      ) : null}
    </li>
  );
}
