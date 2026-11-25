import type { KeycloakServerConfig } from 'keycloak-js';

export type { KeycloakServerConfig };

export function keycloakConfig(): KeycloakServerConfig {
  return {
    url: import.meta.env.VITE_KEYCLOAK_URL,
    realm: import.meta.env.VITE_KEYCLOAK_REALM,
    clientId: import.meta.env.VITE_KEYCLOAK_CLIENT_ID,
  };
}
