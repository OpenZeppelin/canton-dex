/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** `keycloak` turns on real sign-in. Anything else keeps the offline demo. */
  readonly VITE_AUTH_MODE?: string;
  readonly VITE_KEYCLOAK_URL?: string;
  readonly VITE_KEYCLOAK_REALM?: string;
  readonly VITE_KEYCLOAK_CLIENT_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
