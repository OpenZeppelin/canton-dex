import { createDexClient } from '@canton-dex/client';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { keycloakConfig } from './auth/config';
import { createKeycloakAuth } from './auth/keycloak';
import './styles/global.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing React root');

const auth = createKeycloakAuth(keycloakConfig());
const client = createDexClient({ baseUrl: '/api', getAccessToken: () => auth.accessToken() });

createRoot(root).render(
  <StrictMode>
    <App auth={auth} client={client} />
  </StrictMode>,
);
