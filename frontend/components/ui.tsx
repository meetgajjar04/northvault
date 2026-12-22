"use client";

import { AlertTriangle, Eye, EyeOff, Info, LoaderCircle } from "lucide-react";
import type { ComponentPropsWithRef, ReactNode } from "react";
import { useState } from "react";

import { cn } from "@/lib/cn";

/* --------------------------------------------------------------- spinner */

export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return <LoaderCircle className={cn("spin", className)} size={size} aria-hidden="true" />;
}

/* ---------------------------------------------------------------- button */

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "quiet";
type ButtonSize = "sm" | "md" | "lg";

interface ButtonProps extends ComponentPropsWithRef<"button"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  block?: boolean;
  icon?: ReactNode;
  iconAfter?: ReactNode;
}

export function Button({
  variant = "primary",
  size = "md",
  loading = false,
  block = false,
  icon,
  iconAfter,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn("btn", `btn-${variant}`, `btn-${size}`, block && "btn-block", loading && "is-loading", className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Spinner size={size === "sm" ? 14 : 16} /> : icon ? <span className="btn-icon">{icon}</span> : null}
      <span className="btn-label">{children}</span>
      {iconAfter && !loading ? <span className="btn-icon">{iconAfter}</span> : null}
    </button>
  );
}

/* ----------------------------------------------------------------- badge */

type BadgeTone = "neutral" | "success" | "warning" | "danger" | "forest" | "rust";

export function Badge({
  tone = "neutral",
  children,
  icon,
  className,
}: {
  tone?: BadgeTone;
  children: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <span className={cn("badge", `badge-${tone}`, className)}>
      {icon ? <span className="badge-icon">{icon}</span> : null}
      {children}
    </span>
  );
}

/* ---------------------------------------------------------------- notice */

type NoticeTone = "info" | "success" | "warning" | "danger";

const NOTICE_ICON = {
  info: Info,
  success: Info,
  warning: AlertTriangle,
  danger: AlertTriangle,
} as const;

export function Notice({
  tone = "info",
  title,
  children,
  action,
  className,
}: {
  tone?: NoticeTone;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const Icon = NOTICE_ICON[tone];
  return (
    <div
      className={cn("notice", `notice-${tone}`, className)}
      role={tone === "danger" ? "alert" : "note"}
    >
      <Icon size={18} className="notice-icon" aria-hidden="true" />
      <div className="notice-content">
        {title ? <p className="notice-title">{title}</p> : null}
        {children ? <div className="notice-text">{children}</div> : null}
      </div>
      {action ? <div className="notice-action">{action}</div> : null}
    </div>
  );
}

/* ------------------------------------------------------------ form parts */

interface FieldShellProps {
  id: string;
  label: string;
  hint?: ReactNode;
  error?: string | null;
  optional?: boolean;
  children: ReactNode;
  className?: string;
}

export function FieldShell({ id, label, hint, error, optional, children, className }: FieldShellProps) {
  return (
    <div className={cn("field", error && "field-invalid", className)}>
      <label htmlFor={id} className="field-label">
        {label}
        {optional ? <span className="field-optional">Optional</span> : null}
      </label>
      {children}
      {error ? (
        <p className="field-error" id={`${id}-error`} role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="field-hint" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

interface PasswordInputProps extends Omit<ComponentPropsWithRef<"input">, "type"> {
  invalid?: boolean;
  describedBy?: string;
}

/** Password input with a show/hide toggle. */
export function PasswordInput({ invalid, describedBy, className, id, ...rest }: PasswordInputProps) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="input-affix">
      <input
        id={id}
        {...rest}
        type={visible ? "text" : "password"}
        className={cn("input input-with-action", className)}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
      />
      <button
        type="button"
        className="input-affix-btn"
        onClick={() => setVisible((value) => !value)}
        aria-label={visible ? "Hide password" : "Show password"}
        aria-pressed={visible}
        title={visible ? "Hide" : "Show"}
      >
        {visible ? <EyeOff size={17} aria-hidden="true" /> : <Eye size={17} aria-hidden="true" />}
      </button>
    </div>
  );
}

/* ------------------------------------------------------------- page bits */

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-head">
      <div className="page-head-copy">
        {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
        <h1 className="page-title">{title}</h1>
        {description ? <p className="page-description">{description}</p> : null}
      </div>
      {actions ? <div className="page-head-actions">{actions}</div> : null}
    </header>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("empty-state", className)}>
      <div className="empty-icon" aria-hidden="true">
        {icon}
      </div>
      <h3 className="empty-title">{title}</h3>
      {description ? <p className="empty-description">{description}</p> : null}
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <span className={cn("skeleton", className)} aria-hidden="true" />;
}
