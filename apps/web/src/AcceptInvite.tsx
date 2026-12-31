import { useEffect, useMemo, useState } from 'react';
import { chooseInviteMode, hasSignInHint, type InviteForMe } from '@jotbury/shared';
import { api, ApiError, getStoredToken, setStoredTokens, signOutSession, type InvitePreview } from './api.ts';
import { saveActiveWorkspaceId } from './WorkspaceSwitcher.tsx';

function passwordStrength(pw: string): { label: string; level: 'empty' | 'weak' | 'fair' | 'good' | 'strong' } {
  if (!pw) return { label: 'At least 8 characters', level: 'empty' };
  if (pw.length < 8) return { label: 'Too short (minimum 8 characters)', level: 'weak' };
  let score = 0;
  if (pw.length >= 12) score++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
  if (/\d/.test(pw)) score++;
  if (/[^a-zA-Z0-9]/.test(pw)) score++;
  if (score <= 1) return { label: 'Fair password', level: 'fair' };
  if (score === 2) return { label: 'Good password', level: 'good' };
  return { label: 'Strong password', level: 'strong' };
}

export function AcceptInvite({ token }: { token: string }) {
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Fallback when an account with the invited email already exists (register answered 409).
  const [existingAccountMode, setExistingAccountMode] = useState(false);
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');

  // Which form opens (gap 9): signed in, the session decides (GET /invites/:token/for-me); signed out, the mailed
  // ?signin=1 hint does. The public preview never says whether the address has an account.
  const [signedIn, setSignedIn] = useState(() => getStoredToken() !== null);
  const [forMe, setForMe] = useState<InviteForMe>(null);
  const signInHint = useMemo(() => hasSignInHint(window.location.search), []);
  const mode = chooseInviteMode({ signedIn, forMe, signInHint, accountExists: existingAccountMode });

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    api
      .previewInvite(token)
      .then(async (res) => {
        if (!active) return;
        setPreview(res);
        if (res.name) setName(res.name);
        if (getStoredToken() === null) return;
        try {
          const r = await api.inviteForMe(token);
          if (active) setForMe(r.match ? 'match' : 'no-match');
        } catch (err) {
          if (!active) return;
          if (err instanceof ApiError && err.status === 404) {
            setLoadError('This invite link is invalid, expired, or has already been used.');
          } else {
            // The session could not be checked (for example it has ended): fall back to the signed-out forms.
            setForMe('unknown');
          }
        }
      })
      .catch(() => {
        if (!active) return;
        setLoadError('This invite link is invalid, expired, or has already been used.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [token]);

  /** Opens what the invite gave: the shared page for a guest invite, the workspace otherwise. */
  async function acceptAsSignedIn(): Promise<string> {
    if (preview?.kind === 'guest') {
      const { pageId } = await api.acceptGuestInvite(token);
      return `/?page=${encodeURIComponent(pageId)}`;
    }
    const accepted = await api.acceptInviteExisting(token);
    saveActiveWorkspaceId(accepted.workspaceId);
    return '/';
  }

  async function handleAcceptSignedIn() {
    setError(null);
    setBusy(true);
    try {
      window.location.assign(await acceptAsSignedIn());
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setLoadError('This invite link is invalid, expired, or has already been used.');
      } else {
        setError(err instanceof Error ? err.message : 'Could not accept the invite.');
      }
    } finally {
      setBusy(false);
    }
  }

  function handleSignOutAndSwitch() {
    signOutSession();
    setSignedIn(false);
    setForMe(null);
    setError(null);
  }

  const strength = useMemo(() => passwordStrength(password), [password]);

  async function handleJoin(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('Please enter your name.');
      return;
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    setBusy(true);
    try {
      const res = await api.acceptInviteRegister({
        token,
        name: name.trim(),
        password,
      });
      await setStoredTokens(res.accessToken, res.refreshToken);
      if (res.workspaceId) saveActiveWorkspaceId(res.workspaceId);
      window.location.assign('/');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setExistingAccountMode(true);
        setError(err.message);
      } else if (err instanceof ApiError && err.status === 404) {
        setLoadError('This invite link is invalid, expired, or has already been used.');
      } else {
        setError(err instanceof Error ? err.message : 'Could not join workspace.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleSignInAndAccept(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await api.login(loginEmail.trim(), loginPassword);
      await setStoredTokens(res.accessToken, res.refreshToken);
      // A guest invite (one page, no workspace) is accepted through its own route, and opens the page it shared
      // (the guest app honours ?page=<id>), not whichever shared page sorts first.
      window.location.assign(await acceptAsSignedIn());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not sign in and accept invite.');
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="auth-wrap">
        <div className="auth-card">
          <h1>Jotbury</h1>
          <p className="muted">Checking invite…</p>
        </div>
      </div>
    );
  }

  if (loadError || !preview) {
    return (
      <div className="auth-wrap">
        <div className="auth-card">
          <h1>Invite unavailable</h1>
          <p className="muted">{loadError ?? 'This invite link is not valid.'}</p>
          <a href="/" className="invite-back-link">
            Go to sign in
          </a>
        </div>
      </div>
    );
  }

  if (mode === 'checking') {
    return (
      <div className="auth-wrap">
        <div className="auth-card">
          <h1>Jotbury</h1>
          <p className="muted">Checking invite…</p>
        </div>
      </div>
    );
  }

  if (mode === 'accept') {
    return (
      <div className="auth-wrap">
        <div className="auth-card invite-card">
          <h1>{preview.kind === 'guest' ? 'A page was shared with you' : `Join ${preview.workspaceName}`}</h1>
          <p className="muted">
            {preview.kind === 'guest' ? (
              <>
                From {preview.workspaceName}, as <strong>{preview.role}</strong> ({preview.maskedEmail})
              </>
            ) : (
              <>
                Invited as <strong>{preview.role}</strong> for {preview.maskedEmail}
              </>
            )}
          </p>
          {error && <div className="error" role="alert">{error}</div>}
          <button type="button" disabled={busy} onClick={() => void handleAcceptSignedIn()}>
            {busy ? 'Joining…' : 'Accept invite'}
          </button>
        </div>
      </div>
    );
  }

  if (mode === 'other-account') {
    return (
      <div className="auth-wrap">
        <div className="auth-card invite-card">
          <h1>This invite is for another account</h1>
          <p className="muted">
            You are signed in with a different account. Sign out, then sign in as {preview.maskedEmail} to accept it.
          </p>
          <button type="button" onClick={handleSignOutAndSwitch}>
            Sign out and switch
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="auth-wrap">
      {mode === 'sign-in' ? (
        <form className="auth-card invite-card" onSubmit={handleSignInAndAccept}>
          <h1>Sign in to join {preview.workspaceName}</h1>
          <p className="muted">
            Sign in with your existing account ({preview.maskedEmail}) to accept this {preview.role} invite.
          </p>
          <label className="field-label" htmlFor="invite-login-email">
            Email
          </label>
          <input
            id="invite-login-email"
            type="email"
            value={loginEmail}
            onChange={(e) => setLoginEmail(e.target.value)}
            placeholder="Email address"
            autoComplete="email"
            required
          />
          <label className="field-label" htmlFor="invite-login-password">
            Password
          </label>
          <input
            id="invite-login-password"
            type="password"
            value={loginPassword}
            onChange={(e) => setLoginPassword(e.target.value)}
            placeholder="Password"
            autoComplete="current-password"
            required
          />
          {error && <div className="error" role="alert">{error}</div>}
          <button type="submit" disabled={busy}>
            {busy ? 'Joining…' : 'Sign in and join'}
          </button>
        </form>
      ) : (
        <form className="auth-card invite-card" onSubmit={handleJoin}>
          {preview.kind === 'account' ? (
            <>
              <h1>You&apos;re invited to Jotbury</h1>
              <p className="muted">
                You have been invited to Jotbury and will get your own workspace ({preview.maskedEmail})
              </p>
            </>
          ) : preview.kind === 'guest' ? (
            <>
              <h1>A page was shared with you</h1>
              <p className="muted">
                Create an account to open the page shared with you from {preview.workspaceName} ({preview.maskedEmail})
              </p>
            </>
          ) : (
            <>
              <h1>Join {preview.workspaceName}</h1>
              <p className="muted">
                Invited as <strong>{preview.role}</strong> for {preview.maskedEmail}
              </p>
            </>
          )}

          <label className="field-label" htmlFor="invite-name">
            Your name
          </label>
          <input
            id="invite-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Full name"
            autoComplete="name"
            required
          />

          <label className="field-label" htmlFor="invite-password">
            Choose a password
          </label>
          <div className="pw-field">
            <input
              id="invite-password"
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="At least 8 characters"
              autoComplete="new-password"
              required
            />
            <button
              type="button"
              className="pw-toggle"
              onClick={() => setShowPassword((s) => !s)}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
            >
              {showPassword ? 'Hide' : 'Show'}
            </button>
          </div>
          <div className={`pw-strength pw-strength-${strength.level}`} aria-live="polite">
            {strength.label}
          </div>

          {error && <div className="error" role="alert">{error}</div>}
          <button type="submit" disabled={busy}>
            {preview.kind === 'account' || preview.kind === 'guest'
              ? busy
                ? 'Creating account…'
                : 'Create account'
              : busy
                ? 'Joining…'
                : 'Join workspace'}
          </button>
        </form>
      )}
    </div>
  );
}
