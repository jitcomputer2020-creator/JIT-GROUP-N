import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { PrivacyPolicyPage } from './components/compliance/PrivacyPolicyView';

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

function isPrivacyPolicyRoute(): boolean {
  if (typeof window === 'undefined') return false;
  const p = window.location.pathname.toLowerCase();
  return p === '/privacy-policy' || p.startsWith('/privacy-policy/');
}

function RootEntry() {
  const [showPrivacyPage, setShowPrivacyPage] = useState<boolean>(() => isPrivacyPolicyRoute());

  useEffect(() => {
    const onPop = () => setShowPrivacyPage(isPrivacyPolicyRoute());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  if (showPrivacyPage) {
    return (
      <PrivacyPolicyPage
        onBack={() => {
          try {
            window.history.pushState(null, '', '/');
          } catch {
            // ignore
          }
          setShowPrivacyPage(false);
        }}
      />
    );
  }

  return <App />;
}

createRoot(document.getElementById('root')!).render(<RootEntry />);
