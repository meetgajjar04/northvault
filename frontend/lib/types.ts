/** Wire types mirroring the Northvault FastAPI schemas. */

export type ProviderId = "google_drive" | "dropbox" | "onedrive" | (string & {});

export interface User {
  id: string;
  email: string;
  name: string;
  storage_used_bytes: number;
  storage_quota_bytes: number;
  vault_initialized: boolean;
  created_at: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: "bearer";
  expires_in: number;
  user: User;
  csrf_token: string;
}

export interface SessionInfo {
  id: string;
  current: boolean;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  ip_hash: string | null;
  user_agent: string | null;
}

export interface SessionList {
  sessions: SessionInfo[];
}

/* ----------------------------------------------------------------- vault */

export interface VaultInfo {
  initialized: boolean;
  kdf_algorithm: string | null;
  kdf_salt: string | null;
  kdf_iterations: number | null;
  wrap_algorithm: string | null;
  wrapped_key: string | null;
  wrap_iv: string | null;
  updated_at: string | null;
}

/** Payload for POST /vault/initialize (the wrapped vault key). */
export interface VaultKeyPayload {
  kdf_algorithm: "PBKDF2-SHA256";
  kdf_salt: string;
  kdf_iterations: number;
  wrap_algorithm: "AES-256-GCM";
  wrapped_key: string;
  wrap_iv: string;
}

export interface VaultRewrapPayload extends VaultKeyPayload {
  current_password: string;
}

/* ----------------------------------------------------------------- files */

/** Client-encrypted file envelope, stored verbatim by the server. */
export interface FileEnvelope {
  v: 1;
  alg: "AES-256-GCM";
  key_wrap: string;
  key_iv: string;
  content_iv: string;
  metadata_iv: string;
  metadata_ct: string;
}

/** Plaintext metadata encrypted inside every file envelope. */
export interface VaultFileMetadata {
  name: string;
  type: string;
  size: number;
}

export interface VaultFile {
  id: string;
  ciphertext_size: number;
  envelope: FileEnvelope;
  created_at: string;
  updated_at: string;
}

export interface StorageUsage {
  used_bytes: number;
  quota_bytes: number;
}

export interface FileList {
  items: VaultFile[];
  total: number;
  limit: number;
  offset: number;
  storage: StorageUsage;
}

export interface RenamePayload {
  metadata_iv: string;
  metadata_ct: string;
}

/* ----------------------------------------------------------- connections */

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  description: string;
  configured: boolean;
  scopes: string[];
}

export interface ProviderList {
  providers: ProviderInfo[];
}

export interface CloudConnection {
  id: string;
  provider: ProviderId;
  provider_name: string;
  account_label: string;
  account_email: string | null;
  status: "active" | "error" | (string & {});
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConnectionList {
  connections: CloudConnection[];
}

export interface AuthorizeUrl {
  authorize_url: string;
}

export interface ProviderFile {
  id: string;
  name: string;
  mime_type: string;
  size: number | null;
  modified_at: string | null;
  is_folder: boolean;
  is_downloadable: boolean;
  web_url: string | null;
}

export interface ProviderListing {
  provider: ProviderId;
  connection_id: string;
  folder_id: string;
  items: ProviderFile[];
  next_page_token: string | null;
}

/* -------------------------------------------------------------- activity */

export interface ActivityEvent {
  id: string;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  metadata: Record<string, unknown>;
  ip_hash: string | null;
  created_at: string;
}

export interface ActivityList {
  items: ActivityEvent[];
  total: number;
  limit: number;
  offset: number;
}
