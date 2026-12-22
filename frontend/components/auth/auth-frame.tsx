import Link from "next/link";
import type { ReactNode } from "react";

import styles from "@/app/auth.module.css";
import { Brand } from "@/components/brand";

type AuthVariant = "signin" | "signup" | "vault";

const COPY: Record<
  AuthVariant,
  { kicker: string; quote: ReactNode; points: [string, string][]; foot: string }
> = {
  signin: {
    kicker: "Private document vault",
    quote: (
      <>
        The server keeps the box. <em>You keep the key.</em>
      </>
    ),
    points: [
      ["01", "Files are sealed with AES-256-GCM in your browser before anything is uploaded."],
      ["02", "Your vault passphrase never leaves this device — not even as a hash."],
      ["03", "Cloud accounts connect read-only, so Northvault can look but never touch."],
    ],
    foot: "Zero-knowledge by design · AES-256-GCM · PBKDF2-SHA256",
  },
  signup: {
    kicker: "Open a vault",
    quote: (
      <>
        Some documents deserve a <em>quieter</em> room.
      </>
    ),
    points: [
      ["01", "Create an account, then choose a separate vault passphrase for encryption."],
      ["02", "Every file gets its own random key, wrapped by your vault key."],
      ["03", "File names, types and contents stay encrypted at rest and in transit."],
    ],
    foot: "Your keys never leave your browser",
  },
  vault: {
    kicker: "One last step",
    quote: (
      <>
        This passphrase is the <em>only</em> way in.
      </>
    ),
    points: [
      ["01", "It derives the key that wraps your vault master key — nowhere is it stored."],
      ["02", "Northvault staff, or anyone with the database, cannot decrypt your files."],
      ["03", "If you forget it, the encrypted files cannot be recovered. No reset exists."],
    ],
    foot: "Write it down and keep it somewhere safe",
  },
};

/** Compass-dial ornament for the dark editorial panel. */
function SealDial() {
  const ticks = Array.from({ length: 48 }, (_, index) => index * 7.5);
  return (
    <svg className={styles.seal} viewBox="0 0 400 400" fill="none" aria-hidden="true" focusable="false">
      <circle cx="200" cy="200" r="190" stroke="currentColor" strokeWidth="1" />
      <circle cx="200" cy="200" r="164" stroke="currentColor" strokeWidth="1" strokeDasharray="2 7" />
      <circle cx="200" cy="200" r="122" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="200" cy="200" r="54" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="200" cy="200" r="7" fill="currentColor" />
      {ticks.map((angle) => {
        const major = angle % 45 === 0;
        const radians = (angle * Math.PI) / 180;
        const inner = major ? 160 : 170;
        const x1 = 200 + Math.sin(radians) * inner;
        const y1 = 200 - Math.cos(radians) * inner;
        const x2 = 200 + Math.sin(radians) * 188;
        const y2 = 200 - Math.cos(radians) * 188;
        return (
          <line
            key={angle}
            x1={x1}
            y1={y1}
            x2={x2}
            y2={y2}
            stroke="currentColor"
            strokeWidth={major ? 1.6 : 0.8}
          />
        );
      })}
      <path
        d="M200 60 220.5 165.5 318 122 246 200 318 278 220.5 234.5 200 340 179.5 234.5 82 278 154 200 82 122 179.5 165.5Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function AuthFrame({
  variant,
  eyebrow,
  title,
  subtitle,
  children,
}: {
  variant: AuthVariant;
  eyebrow: string;
  title: string;
  subtitle: ReactNode;
  children: ReactNode;
}) {
  const copy = COPY[variant];
  return (
    <div className={styles.page}>
      <aside className={styles.aside}>
        <Link href="/" className={`brand ${styles.asideBrand}`} aria-label="Northvault home">
          <Brand markSize={30} showTagline />
        </Link>
        <div className={styles.asideBody}>
          <p className={styles.asideKicker}>{copy.kicker}</p>
          <p className={styles.asideQuote}>{copy.quote}</p>
          <ul className={styles.asidePoints}>
            {copy.points.map(([num, text]) => (
              <li key={num}>
                <span className={styles.pointNum}>{num}</span>
                <span>{text}</span>
              </li>
            ))}
          </ul>
        </div>
        <p className={styles.asideFoot}>{copy.foot}</p>
        <SealDial />
      </aside>
      <main id="main" className={styles.main}>
        <div className={styles.card}>
          <p className="eyebrow">{eyebrow}</p>
          <h1 className={styles.title}>{title}</h1>
          <p className={styles.subtitle}>{subtitle}</p>
          {children}
        </div>
      </main>
    </div>
  );
}
