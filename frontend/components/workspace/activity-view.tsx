"use client";

import { Activity, RefreshCw, ShieldCheck } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import styles from "@/components/workspace.module.css";
import { ActivityRow } from "@/components/activity-row";
import { Button, EmptyState, Notice, PageHeader, Skeleton } from "@/components/ui";
import { activityApi, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { errorMessage, formatDayGroup } from "@/lib/format";
import type { ActivityEvent } from "@/lib/types";

const PAGE_SIZE = 50;

type FilterKey = "all" | "files" | "security" | "cloud";

const FILTERS: { key: FilterKey; label: string; matches: (action: string) => boolean }[] = [
  { key: "all", label: "All events", matches: () => true },
  { key: "files", label: "Files", matches: (action) => action.startsWith("file.") },
  {
    key: "security",
    label: "Account & vault",
    matches: (action) =>
      action.startsWith("user.") || action.startsWith("session.") || action.startsWith("vault."),
  },
  {
    key: "cloud",
    label: "Cloud accounts",
    matches: (action) => action.startsWith("connection.") || action.startsWith("cloud."),
  },
];

export function ActivityView() {
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [filter, setFilter] = useState<FilterKey>("all");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await activityApi.list(PAGE_SIZE, 0);
        if (cancelled) return;
        setEvents(data.items);
        setTotal(data.total);
        setError(null);
        setUnavailable(false);
      } catch (caught) {
        if (cancelled) return;
        setEvents([]);
        setTotal(0);
        setError(errorMessage(caught));
        setUnavailable(caught instanceof ApiError && caught.code === "audit_unavailable");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  function reload() {
    setLoading(true);
    setError(null);
    setUnavailable(false);
    setReloadKey((key) => key + 1);
  }

  async function loadMore() {
    if (loadingMore) return;
    setLoadingMore(true);
    try {
      const data = await activityApi.list(PAGE_SIZE, events.length);
      setEvents((previous) => {
        const seen = new Set(previous.map((event) => event.id));
        return [...previous, ...data.items.filter((event) => !seen.has(event.id))];
      });
      setTotal(data.total);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoadingMore(false);
    }
  }

  const activeFilter = FILTERS.find((entry) => entry.key === filter) ?? FILTERS[0];

  const visible = useMemo(
    () => events.filter((event) => activeFilter?.matches(event.action) ?? true),
    [events, activeFilter],
  );

  const groups = useMemo(() => {
    const map = new Map<string, ActivityEvent[]>();
    for (const event of visible) {
      const key = formatDayGroup(event.created_at);
      const bucket = map.get(key);
      if (bucket) bucket.push(event);
      else map.set(key, [event]);
    }
    return Array.from(map.entries());
  }, [visible]);

  return (
    <>
      <PageHeader
        eyebrow="Account activity"
        title="A record of what happened"
        description="Sign-ins, vault changes, encrypted file actions and cloud account events are logged with timestamps and a hashed client address. Activity is retained for 180 days; it never contains file names or contents."
        actions={
          <Button
            variant="secondary"
            icon={<RefreshCw size={15} aria-hidden="true" />}
            loading={loading}
            onClick={reload}
          >
            Refresh
          </Button>
        }
      />

      {loading ? (
        <div className={`card ${styles.cardSection}`} role="status" aria-live="polite">
          <span className={styles.toolbarInfo}>Loading your activity…</span>
          <div className={styles.activityList} aria-hidden="true">
            {[0, 1, 2, 3, 4].map((row) => (
              <div key={row} className={styles.activityRow}>
                <Skeleton className="skeleton-round" />
                <div className={styles.activityBody}>
                  <Skeleton className="skeleton-line" />
                  <Skeleton className="skeleton-line-short" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : unavailable ? (
        <Notice
          tone="warning"
          title="The activity feed is temporarily unavailable"
          action={
            <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={reload}>
              Try again
            </Button>
          }
        >
          {error ?? "Northvault could not reach the audit log right now."} Your vault, files and cloud
          connections are not affected by this outage.
        </Notice>
      ) : error && events.length === 0 ? (
        <Notice
          tone="danger"
          title="Could not load activity"
          action={
            <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={reload}>
              Try again
            </Button>
          }
        >
          {error}
        </Notice>
      ) : events.length === 0 ? (
        <div className={`card ${styles.cardSection}`}>
          <EmptyState
            icon={<Activity size={24} aria-hidden="true" />}
            title="No activity recorded yet"
            description="As you sign in, set up your vault, upload files and connect cloud accounts, each event will be listed here."
          />
        </div>
      ) : (
        <>
          <div className={styles.activityToolbar}>
            <div className={styles.segmented} role="group" aria-label="Filter activity by type">
              {FILTERS.map((entry) => (
                <button
                  key={entry.key}
                  type="button"
                  className={cn(styles.segButton, filter === entry.key && styles.segButtonActive)}
                  aria-pressed={filter === entry.key}
                  onClick={() => setFilter(entry.key)}
                >
                  {entry.label}
                </button>
              ))}
            </div>
            <p className={styles.toolbarInfo}>
              {filter === "all" ? (
                <>
                  Showing <strong>{events.length}</strong> of <strong>{total}</strong> events
                </>
              ) : (
                <>
                  <strong>{visible.length}</strong> matching of {events.length} loaded
                </>
              )}
            </p>
          </div>

          {error ? (
            <Notice tone="warning" title="Could not load more activity" className={styles.bannerSpaced ?? ""}>
              {error}
            </Notice>
          ) : null}

          {visible.length === 0 ? (
            <div className={`card ${styles.cardSection}`}>
              <EmptyState
                icon={<ShieldCheck size={24} aria-hidden="true" />}
                title="Nothing in this category yet"
                description="No loaded events match this filter. Try another category or refresh to fetch the latest activity."
                action={
                  <Button variant="secondary" size="sm" onClick={() => setFilter("all")}>
                    Show all events
                  </Button>
                }
              />
            </div>
          ) : (
            <div className={`card ${styles.cardSection}`}>
              {groups.map(([day, dayEvents]) => (
                <div key={day} className={styles.dayGroup}>
                  <h2 className={styles.dayLabel}>
                    {day} · {dayEvents.length} event{dayEvents.length === 1 ? "" : "s"}
                  </h2>
                  <ul className={styles.activityList}>
                    {dayEvents.map((event) => (
                      <ActivityRow key={event.id} event={event} />
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}

          <div className={styles.loadMoreRow}>
            <span>
              {events.length < total
                ? `${events.length} of ${total} events loaded · audit log retained for 180 days`
                : `All ${total} event${total === 1 ? "" : "s"} loaded · audit log retained for 180 days`}
            </span>
            {events.length < total ? (
              <Button variant="secondary" loading={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? "Loading…" : `Load ${Math.min(PAGE_SIZE, total - events.length)} more`}
              </Button>
            ) : null}
          </div>
        </>
      )}
    </>
  );
}
