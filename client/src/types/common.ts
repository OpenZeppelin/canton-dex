/** Options available on every API operation. */
export interface RequestOptions {
  /** Passed to fetch. An already aborted signal prevents dispatch. */
  signal?: AbortSignal;
}

/** Configuration for one API deployment. */
export interface DexClientConfig {
  /**
   * Absolute `http(s)` URL with an optional path prefix, or a root-relative
   * path for same-origin requests. An empty value uses the API paths directly.
   * Surrounding whitespace and trailing slashes are removed. Backslashes,
   * query/fragment delimiters, and ASCII controls inside the trimmed value are rejected.
   */
  baseUrl: string;
  /** Read for each request; the caller manages token refresh. */
  getAccessToken: () => string | null | Promise<string | null>;
  /** Fetch implementation; defaults to the runtime's global fetch. */
  fetchImpl?: typeof fetch;
}

/** Public preparation and signing fields; transaction bytes stay in the backend. */
export interface TransactionPreparation {
  preparationId: string;
  preparedTransactionHash: string;
  /** Hash encoding reported by the backend. Current preparations use `base64`. */
  hashEncoding: string;
  hashingSchemeVersion: number;
  partyId: string;
  publicKeyFingerprint: string;
  expiresAt: string;
}
