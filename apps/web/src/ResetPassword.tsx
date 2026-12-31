import { useEffect, useState } from 'react';
import { api, ApiError, MIN_PASSWORD_LENGTH } from './api.ts';

function readTokenFromHash(): string {
  const raw = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash;
  if (!raw) return '';
  const params = new URLSearchParams(raw);
  return params.get('token')?.trim() ?? '';
}

export function ResetPassword() {
  const [token] = useState<string>(() => readTokenFromHash());
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invalidLink, setInvalidLink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('The passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      await api.resetPassword(token, newPassword);
      setDone(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 400 && /invalid or expired/i.test(err.message)) {
        setInvalidLink(true);
      } else if (err instanceof ApiError && err.status === 400) {
        // A rejected new password (policy) does not consume the link: let the user try another one.
        setError(err.message || 'That password was not accepted. Try a different one.');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Too many attempts. Try again later.');
      } else {
        setError('Could not reset password. Please try again.');
      }
    } finally {
      setBusy(false);
    }
  }

  if (!token) {
    return (
      <div className="auth-wrap">
        <div className="auth-card invite-card">
          <h1>Reset your password</h1>
          <p className="muted">This reset link is not valid.</p>
          <a href="/forgot-password" className="invite-back-link">
            Request a new reset link
          </a>
        </div>
      </div>
    );
  }

  if (done) {
    return (
      <div className="auth-wrap">
        <div className="auth-card invite-card">
          <h1>Password changed</h1>
          <p className="muted" role="status">
            Your password has been changed. Sign in with your new password.
          </p>
          <a href="/" className="invite-back-link">
            Sign in
          </a>
        </div>
      </div>
    );
  }

  if (invalidLink) {
    return (
      <div className="auth-wrap">
        <div className="auth-card invite-card">
          <h1>Reset link expired</h1>
          <p className="muted" role="alert">
            This link is invalid or has expired.
          </p>
          <a href="/forgot-password" className="invite-back-link">
            Request a new reset link
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="auth-wrap">
      <form className="auth-card invite-card" onSubmit={handleSubmit}>
        <h1>Set a new password</h1>
        <p className="muted">Choose a new password for your Jotbury account.</p>

        <label className="field-label" htmlFor="reset-new-password">
          New password
        </label>
        <div className="pw-field">
          <input
            id="reset-new-password"
            type={showPassword ? 'text' : 'password'}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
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

        <label className="field-label" htmlFor="reset-confirm-password">
          Confirm new password
        </label>
        <input
          id="reset-confirm-password"
          type={showPassword ? 'text' : 'password'}
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          placeholder="Confirm new password"
          autoComplete="new-password"
          required
        />

        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <button type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Set new password'}
        </button>
      </form>
    </div>
  );
}
