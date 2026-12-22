import {
  ArrowRight,
  Fingerprint,
  KeyRound,
  LockKeyhole,
  Server,
  ShieldCheck,
} from "lucide-react";
import Link from "next/link";

import styles from "./landing.module.css";
import { Brand } from "@/components/brand";
import { LandingNavActions } from "@/components/landing-nav-actions";

/** Engraved compass rose used on the hero plate. */
function CompassDial() {
  const ticks = Array.from({ length: 72 }, (_, index) => index * 5);
  return (
    <svg viewBox="0 0 320 320" fill="none" aria-hidden="true" focusable="false">
      <circle cx="160" cy="160" r="150" stroke="currentColor" strokeWidth="1" />
      <circle cx="160" cy="160" r="138" stroke="currentColor" strokeWidth="1" strokeDasharray="1.5 5" />
      <circle cx="160" cy="160" r="96" stroke="currentColor" strokeWidth="1" />
      <circle cx="160" cy="160" r="42" stroke="currentColor" strokeWidth="1.2" />
      {ticks.map((angle) => {
        const major = angle % 45 === 0;
        const median = angle % 15 === 0;
        const radians = (angle * Math.PI) / 180;
        const inner = major ? 122 : median ? 131 : 137;
        const outer = 149;
        return (
          <line
            key={angle}
            x1={160 + Math.sin(radians) * inner}
            y1={160 - Math.cos(radians) * inner}
            x2={160 + Math.sin(radians) * outer}
            y2={160 - Math.cos(radians) * outer}
            stroke="currentColor"
            strokeWidth={major ? 1.8 : median ? 1 : 0.6}
          />
        );
      })}
      <path
        d="M160 26 184.4 135.6 294 160 184.4 184.4 160 294 135.6 184.4 26 160 135.6 135.6Z"
        fill="#163f33"
        fillOpacity="0.08"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M160 60 173.2 146.8 160 160 146.8 146.8Z" fill="currentColor" />
      <path d="M160 260 146.8 173.2 160 160 173.2 173.2Z" fill="currentColor" fillOpacity="0.28" />
      <path d="M100 160 160 160 160 148 89 160Z" fill="currentColor" fillOpacity="0.2" />
      <circle cx="160" cy="160" r="5.5" fill="#fbf7ee" stroke="currentColor" strokeWidth="1.6" />
      <text
        x="160"
        y="21"
        textAnchor="middle"
        fontSize="9"
        fontFamily="var(--font-mono)"
        letterSpacing="1.5"
        fill="currentColor"
      >
        N
      </text>
    </svg>
  );
}

function CompassStamp() {
  return (
    <svg className={styles.stamp} viewBox="0 0 120 120" aria-hidden="true" focusable="false">
      <circle className={styles.stampRing} cx="60" cy="60" r="54" />
      <circle className={styles.stampRingInner} cx="60" cy="60" r="45" />
      <text className={styles.stampTitle} x="60" y="57" textAnchor="middle">
        SEALED
      </text>
      <text className={styles.stampText} x="60" y="75" textAnchor="middle">
        END TO END
      </text>
    </svg>
  );
}

const STEPS = [
  {
    number: "01",
    title: "Sign in, then choose a vault passphrase",
    body: "Your account password guards the door. A second, separate passphrase derives the key that wraps your vault's master key — and it is never transmitted, not even as a hash.",
    code: "PBKDF2-SHA256 · 600,000 iterations",
  },
  {
    number: "02",
    title: "Files are sealed before they leave your browser",
    body: "Every upload gets a fresh random 256-bit key. The file's name, type and bytes are encrypted with AES-256-GCM in this tab. The server stores only ciphertext and a wrapped key it cannot open.",
    code: "AES-256-GCM · per-file keys",
  },
  {
    number: "03",
    title: "Connect the clouds you already use, read-only",
    body: "Google Drive, Dropbox and OneDrive connect with read-only OAuth scopes. Browse folders and pull documents across without ever giving Northvault permission to edit or delete them.",
    code: "Read-only OAuth 2.0 + PKCE",
  },
];

const SECURITY_ITEMS = [
  {
    icon: LockKeyhole,
    title: "Zero-knowledge storage",
    body: "Files arrive as authenticated ciphertext. File names and MIME types are encrypted inside each file's envelope, so the database only ever sees opaque blobs.",
  },
  {
    icon: Fingerprint,
    title: "Two secrets, two jobs",
    body: "Your account password is verified server-side with Argon2id. Your vault passphrase stays in your browser and only ever unlocks your own key material.",
  },
  {
    icon: ShieldCheck,
    title: "Sessions that fight back",
    body: "Short-lived access tokens live in memory. Refresh tokens rotate in HttpOnly cookies, reuse is detected and revokes the session, and five bad sign-ins trigger a lockout.",
  },
  {
    icon: KeyRound,
    title: "Change your passphrase safely",
    body: "Rotating your vault passphrase re-wraps the same vault key under a freshly derived one. Existing files stay readable; nothing needs re-uploading.",
  },
];

const PROVIDERS = [
  {
    monogram: "G",
    name: "Google Drive",
    body: "Browse My Drive and shared folders with the drive.readonly scope. Download documents straight into your vault or to your device.",
    tag: "drive.readonly",
  },
  {
    monogram: "D",
    name: "Dropbox",
    body: "Walk your Dropbox folders via the read-only files metadata scopes and pull individual files for download.",
    tag: "files.metadata.read · files.content.read",
  },
  {
    monogram: "O",
    name: "OneDrive",
    body: "Connect a personal, work or school Microsoft account with read-only Files scopes. Browse and download without write access.",
    tag: "Files.Read · offline_access",
  },
];

const FAQS = [
  {
    question: "Can Northvault read my files or see their names?",
    answer:
      "No. Encryption happens in your browser with the Web Crypto API before anything is uploaded. File contents, names and types are encrypted with a per-file key, and that key is wrapped by your vault key. We store ciphertext, sizes and timestamps — nothing that identifies what a document is or contains.",
  },
  {
    question: "What happens if I forget my vault passphrase?",
    answer:
      "It cannot be reset. Your vault key is wrapped with a key derived from the passphrase, and Northvault never receives the passphrase or the unwrapped key. Without it, the encrypted files are unrecoverable. Keep the passphrase somewhere safe, such as a password manager.",
  },
  {
    question: "Why is Mega not supported?",
    answer:
      "Mega does not offer an official OAuth 2.0 API for third-party apps. The only way to automate Mega logins today is to collect a user's Mega email and password, which would break our security model and expose your primary Mega credentials. Northvault deliberately leaves Mega out rather than ask for that.",
  },
  {
    question: "What can connected cloud accounts do?",
    answer:
      "Only browse folders and read or download files, using read-only scopes. Northvault cannot upload to, rename, edit or delete anything in your Google Drive, Dropbox or OneDrive. You can disconnect any account at any time, which deletes the stored tokens.",
  },
  {
    question: "Is there a file size limit?",
    answer:
      "Each encrypted file can be up to 100 MB, because encryption runs in one authenticated pass in the browser. Vault storage depends on your plan's quota shown in the dashboard. Very large media libraries are better kept in the source cloud account and streamed on demand.",
  },
  {
    question: "How do I recover my account if I lose my account password?",
    answer:
      "Your account password only protects sign-in and can be changed from Settings after you sign in. It is separate from your vault passphrase. If you are signed out and have lost the account password, no one can sign in for you — contact your deployment administrator if this is a self-hosted instance.",
  },
];

export default function LandingPage() {
  return (
    <div className={styles.page}>
      <header className={styles.nav}>
        <div className={styles.navInner}>
          <Link href="/" className={styles.brandLink} aria-label="Northvault home">
            <Brand markSize={30} />
          </Link>
          <nav className={styles.navLinks} aria-label="Primary">
            <a href="#how-it-works">How it works</a>
            <a href="#security">Security model</a>
            <a href="#providers">Cloud accounts</a>
            <a href="#faq">Questions</a>
          </nav>
          <div className={styles.navActions}>
            <LandingNavActions />
          </div>
        </div>
      </header>

      <main id="main">
        <section className={styles.hero} aria-labelledby="hero-title">
          <div>
            <p className="eyebrow">Private document vault</p>
            <h1 id="hero-title" className={styles.heroTitle}>
              Your files, under seal. <em>Even from us.</em>
            </h1>
            <p className={styles.heroLede}>
              Northvault is a zero-knowledge file vault for the documents that matter. Everything is
              encrypted in your browser before it is stored — and your existing cloud drives stay
              within reach, read-only.
            </p>
            <div className={styles.heroActions}>
              <Link href="/register" className="btn btn-primary btn-lg">
                Create your vault
                <ArrowRight size={17} aria-hidden="true" />
              </Link>
              <a href="#security" className="btn btn-secondary btn-lg">
                Read the security model
              </a>
            </div>
            <ul className={styles.heroFacts} aria-label="At a glance">
              <li>
                <strong>AES-256-GCM</strong>
                <span>Authenticated encryption</span>
              </li>
              <li>
                <strong>600k</strong>
                <span>PBKDF2 iterations</span>
              </li>
              <li>
                <strong>3 clouds</strong>
                <span>Read-only access</span>
              </li>
              <li>
                <strong>0</strong>
                <span>Plaintext files held</span>
              </li>
            </ul>
          </div>

          <div className={styles.heroVisual} aria-hidden="true">
            <div className={styles.plateBackdrop} />
            <div className={styles.plate}>
              <CompassStamp />
              <div className={styles.plateInner}>
                <div className={styles.plateTop}>
                  <span>Northvault</span>
                  <span>№ 001</span>
                </div>
                <div className={styles.plateDial}>
                  <CompassDial />
                </div>
                <p className={styles.plateTitle}>Deed of Custody</p>
                <p className={styles.plateSub}>Encrypted in the browser</p>
                <div className={styles.plateRows}>
                  <div className={styles.plateRow}>
                    <span>cipher</span>
                    <b>AES-256-GCM</b>
                  </div>
                  <div className={styles.plateRow}>
                    <span>key wrap</span>
                    <b>PBKDF2 → AES-GCM</b>
                  </div>
                  <div className={styles.plateRow}>
                    <span>scope</span>
                    <b>vault &amp; read-only clouds</b>
                  </div>
                  <div className={styles.plateRow}>
                    <span>server visibility</span>
                    <b>ciphertext only</b>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className={styles.section} id="how-it-works" aria-labelledby="how-title">
          <div className={styles.sectionHead}>
            <p className="eyebrow">How it works</p>
            <h2 id="how-title">Three steps between a file and the vault.</h2>
            <p className={styles.sectionLede}>
              No browser extensions, no desktop agents, no plaintext staging bucket. The encryption
              boundary is this page.
            </p>
          </div>
          <ol className={styles.steps}>
            {STEPS.map((step) => (
              <li key={step.number} className={styles.step}>
                <span className={styles.stepNum}>{step.number}</span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
                <code className={styles.stepCode}>{step.code}</code>
              </li>
            ))}
          </ol>
        </section>

        <section className={styles.securityBand} id="security" aria-labelledby="security-title">
          <div className={styles.securityInner}>
            <div>
              <p className={styles.securityKicker}>Security model</p>
              <h2 id="security-title" className={styles.securityTitle}>
                The server keeps the box. <em>You keep the key.</em>
              </h2>
              <p className={styles.securityLede}>
                Northvault is built so that a database dump, a misconfigured storage bucket or a
                curious operator yields nothing readable. The only party who can open your files is
                you, inside an unlocked tab.
              </p>
              <p className={styles.securityNote}>
                <Server size={14} aria-hidden="true" /> Stores: ciphertext, wrapped keys, sizes,
                timestamps
              </p>
            </div>
            <div className={styles.securityGrid}>
              {SECURITY_ITEMS.map((item) => (
                <div key={item.title} className={styles.securityItem}>
                  <p className={styles.securityItemHead}>
                    <item.icon size={17} aria-hidden="true" />
                    {item.title}
                  </p>
                  <p>{item.body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className={styles.section} id="providers" aria-labelledby="providers-title">
          <div className={styles.sectionHead}>
            <p className="eyebrow">Cloud accounts</p>
            <h2 id="providers-title">Look across your clouds. Change nothing in them.</h2>
            <p className={styles.sectionLede}>
              Connect a cloud account to browse its folders and download files straight from the
              source. Every scope we request is read-only, and each connection can be revoked from
              the app or from the provider&apos;s own security page.
            </p>
          </div>
          <div className={styles.providerGrid}>
            {PROVIDERS.map((provider) => (
              <article key={provider.name} className={styles.providerCard}>
                <span className={styles.providerMonogram} aria-hidden="true">
                  {provider.monogram}
                </span>
                <h3>{provider.name}</h3>
                <p>{provider.body}</p>
                <span className={styles.providerTag}>{provider.tag}</span>
              </article>
            ))}
          </div>
          <div className={styles.megaNote}>
            <span className={styles.megaBadge}>Not supported</span>
            <p>
              <strong>Mega is intentionally unsupported.</strong> Mega has no official OAuth API for
              third-party apps, so the only way to sign in on your behalf would be to collect your
              Mega password. Northvault will never ask for it. If you use Mega, download files from
              Mega yourself and upload them to your encrypted vault.{" "}
              <Link href="/connections">See supported accounts</Link>.
            </p>
          </div>
        </section>

        <section className={styles.section} id="faq" aria-labelledby="faq-title">
          <div className={styles.faqLayout}>
            <div className={styles.sectionHead}>
              <p className="eyebrow">Questions</p>
              <h2 id="faq-title">Straight answers about a vault nobody else can open.</h2>
            </div>
            <div className={styles.faqList}>
              {FAQS.map((faq) => (
                <details key={faq.question} className={styles.faqItem}>
                  <summary>{faq.question}</summary>
                  <p className={styles.faqAnswer}>{faq.answer}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        <section className={styles.ctaWrap} aria-labelledby="cta-title">
          <div className={styles.ctaCard}>
            <div className={styles.ctaCopy}>
              <p className={styles.ctaKicker}>Open a vault</p>
              <h2 id="cta-title" className={styles.ctaTitle}>
                Give your documents a room with <em>no spare key.</em>
              </h2>
              <p className={styles.ctaText}>
                Create an account in under a minute, choose a vault passphrase, and seal your first
                file. Nothing to install; your keys are generated on your device.
              </p>
            </div>
            <div className={styles.ctaActions}>
              <Link href="/register" className={`btn btn-lg ${styles.ctaButton}`}>
                Create your vault
                <ArrowRight size={17} aria-hidden="true" />
              </Link>
              <Link href="/login" className={`btn btn-lg ${styles.ctaButtonGhost}`}>
                Sign in
              </Link>
            </div>
          </div>
        </section>
      </main>

      <footer className={styles.footer}>
        <div className={styles.footerInner}>
          <Link href="/" className={styles.brandLink} aria-label="Northvault home">
            <Brand markSize={24} />
          </Link>
          <p className={styles.footerNote}>
            Zero-knowledge document vault. Inspired by the quiet safety of a well-kept archive.
          </p>
          <nav className={styles.footerLinks} aria-label="Footer">
            <a href="#how-it-works">How it works</a>
            <a href="#security">Security</a>
            <a href="#providers">Providers</a>
            <Link href="/register">Get started</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
