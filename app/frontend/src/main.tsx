import { createDexClient } from '@canton-dex/client';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { createKeycloakAuth } from './auth/keycloak';
import './styles/global.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing React root');

const auth = createKeycloakAuth({
  url: import.meta.env.VITE_KEYCLOAK_URL,
  realm: import.meta.env.VITE_KEYCLOAK_REALM,
  clientId: import.meta.env.VITE_KEYCLOAK_CLIENT_ID,
});
auth.start();
const client = createDexClient({ baseUrl: '/api', loadAccessToken: () => auth.loadAccessToken() });

createRoot(root).render(
  <StrictMode>
    <App auth={auth} client={client} />
  </StrictMode>,
);
