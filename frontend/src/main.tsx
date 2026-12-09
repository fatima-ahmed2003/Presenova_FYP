/**
 * Vite Entry Point
 * Main.tsx renders the React App component into the DOM
 */

import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './App.css';
import './light-theme.css';

const savedTheme = localStorage.getItem('presenova_theme') || localStorage.getItem('theme');
document.documentElement.classList.toggle('light-theme', savedTheme === 'light');

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
