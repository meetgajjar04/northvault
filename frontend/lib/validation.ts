/**
 * Client-side mirrors of the server's account validation rules, plus helpers
 * for passphrase feedback. The server remains the source of truth.
 */

export const MIN_ACCOUNT_PASSWORD_LENGTH = 12;
export const MAX_ACCOUNT_PASSWORD_LENGTH = 128;

const COMMON_PASSWORDS = new Set([
  "123456789012",
  "password1234",
  "password12345",
  "qwertyuiop12",
  "qwerty123456",
  "letmein12345",
  "welcome12345",
  "admin1234567",
  "iloveyou1234",
  "abc123456789",
  "football1234",
  "monkey123456",
  "dragon123456",
  "sunshine1234",
  "princess1234",
  "northvault12",
  "changeme1234",
  "passwordpassword",
  "123456789abc",
]);

/** Returns an error message, or null when the password is acceptable. */
export function validateAccountPassword(password: string): string | null {
  if (password.length < MIN_ACCOUNT_PASSWORD_LENGTH) {
    return `Use at least ${MIN_ACCOUNT_PASSWORD_LENGTH} characters.`;
  }
  if (password.length > MAX_ACCOUNT_PASSWORD_LENGTH) {
    return `Use at most ${MAX_ACCOUNT_PASSWORD_LENGTH} characters.`;
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) {
    return "That password appears in common-password lists. Choose something unique.";
  }
  const classes = [
    /[a-z]/.test(password),
    /[A-Z]/.test(password),
    /[0-9]/.test(password),
    /[^A-Za-z0-9]/.test(password),
  ].filter(Boolean).length;
  if (password.length < 16 && classes < 3) {
    return "Mix upper and lower case letters, numbers or symbols — or use a passphrase of 16+ characters.";
  }
  return null;
}

export function accountPasswordChecks(password: string): { label: string; met: boolean }[] {
  return [
    { label: "12+ characters", met: password.length >= MIN_ACCOUNT_PASSWORD_LENGTH },
    { label: "Not a common password", met: password.length > 0 && !COMMON_PASSWORDS.has(password.toLowerCase()) },
    {
      label: "Mixed characters (or 16+ chars)",
      met:
        password.length >= 16 ||
        [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length >= 3,
    },
  ];
}

export function validateEmail(email: string): string | null {
  const value = email.trim();
  if (!value) return "Enter your email address.";
  // Deliberately permissive: the server performs full RFC validation.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return "Enter a valid email address.";
  return null;
}

export interface PassphraseStrength {
  /** 0 (empty) to 4 (strong). */
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  hint: string;
}

/** Lightweight passphrase strength feedback for the vault passphrase only. */
export function passphraseStrength(passphrase: string): PassphraseStrength {
  if (!passphrase) {
    return { score: 0, label: "Empty", hint: "Use a long phrase you have never used anywhere else." };
  }
  const length = passphrase.length;
  const classes = [
    /[a-z]/.test(passphrase),
    /[A-Z]/.test(passphrase),
    /[0-9]/.test(passphrase),
    /[^A-Za-z0-9]/.test(passphrase),
  ].filter(Boolean).length;
  const words = passphrase.trim().split(/[\s\-_.]+/).filter((part) => part.length >= 2).length;

  let points = 0;
  if (length >= 12) points += 1;
  if (length >= 16) points += 1;
  if (length >= 24) points += 1;
  if (classes >= 3) points += 1;
  if (words >= 3 && length >= 16) points += 1;
  if (/^(.)\1+$/.test(passphrase) || /^(0123|1234|abcd|qwerty|password)/i.test(passphrase)) points = 1;

  const score = Math.min(4, Math.max(1, points)) as 1 | 2 | 3 | 4;
  const labels = ["", "Weak", "Fair", "Good", "Strong"] as const;
  const hints = [
    "",
    "Add length — aim for 16 characters or a phrase of four unrelated words.",
    "Longer is stronger. A memorable multi-word phrase works well.",
    "A solid passphrase. Add another word for more margin.",
    "Excellent. Store it in a password manager; it cannot be recovered.",
  ] as const;
  return { score, label: labels[score], hint: hints[score] };
}

export const MIN_VAULT_PASSPHRASE_LENGTH = 12;
export const MAX_FILENAME_LENGTH = 180;
