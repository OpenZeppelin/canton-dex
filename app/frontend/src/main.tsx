import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Mark } from './app/Mark';
import './styles/global.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing React root');

createRoot(root).render(
  <StrictMode>
    <Mark />
  </StrictMode>,
);
