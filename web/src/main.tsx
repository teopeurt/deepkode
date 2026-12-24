// Responsibility: entry point —— mounts App and the global styles.
import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/base.css';
import App from './App';
import { AuthGate } from './components/AuthGate';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AuthGate>
      <App />
    </AuthGate>
  </React.StrictMode>,
);