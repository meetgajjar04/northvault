/** Only allow same-origin relative redirect targets. */
export function safeNextPath(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return null;
  if (/[\u0000-\u001f]/.test(value)) return null;
  if (value === "/login" || value === "/register" || value.startsWith("/login?") || value.startsWith("/register?")) {
    return null;
  }
  return value;
}
