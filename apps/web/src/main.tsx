import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/noto-sans/wght.css';
import '@fontsource-variable/noto-sans-mono/wght.css';
import { App } from './App.tsx';
import { PublicPage } from './PublicPage.tsx';
import { AcceptInvite } from './AcceptInvite.tsx';
import { NotificationSettings } from './NotificationSettings.tsx';
import { ForgotPassword } from './ForgotPassword.tsx';
import { ResetPassword } from './ResetPassword.tsx';
import { parsePagePath, sanitizePostLoginRedirect } from '@jotbury/shared';
import { getStoredToken } from './api.ts';
import { reportClientError } from './errors.ts';
import { initTheme } from './theme.ts';
import './styles.css';

initTheme();

window.addEventListener('error', (event) => {
  reportClientError(event.error ?? event.message);
});
window.addEventListener('unhandledrejection', (event) => {
  reportClientError(event.reason);
});

// The server serves the SPA shell for every non-API GET (including /p/<token> and
// /invite/<token>), so the route is decided here from the URL: a share link opens
// the public page, an invite link opens the invite acceptance flow, and anything
// else opens the normal app.
const root = createRoot(document.getElementById('root')!);
const pathname = window.location.pathname;
const shareMatch = pathname.match(/^\/p\/([^/]+)$/);
const inviteMatch = pathname.match(/^\/invite\/([^/]+)$/);
if (shareMatch) {
  root.render(<PublicPage token={decodeURIComponent(shareMatch[1])} />);
} else if (inviteMatch) {
  root.render(<AcceptInvite token={decodeURIComponent(inviteMatch[1])} />);
} else if (pathname === '/forgot-password') {
  root.render(<ForgotPassword />);
} else if (pathname === '/reset-password') {
  root.render(<ResetPassword />);
} else if (pathname === '/settings/notifications') {
  if (getStoredToken()) {
    root.render(<NotificationSettings />);
  } else {
    try {
      sessionStorage.setItem('jotbury.postLoginRedirect', '/settings/notifications');
    } catch {
      /* ignore storage errors */
    }
    root.render(<App />);
  }
} else {
  if (!getStoredToken() && parsePagePath(pathname)) {
    const redirectTarget = sanitizePostLoginRedirect(
      `${pathname}${window.location.search}${window.location.hash}`,
    );
    if (redirectTarget) {
      try {
        sessionStorage.setItem('jotbury.postLoginRedirect', redirectTarget);
      } catch {
        /* ignore storage errors */
      }
    }
  }
  root.render(<App />);
}
