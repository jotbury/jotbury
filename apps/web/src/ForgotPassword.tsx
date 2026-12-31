import { useState } from 'react';
import { api } from './api.ts';

const NEUTRAL_MESSAGE =
  'If that address has an account, a reset link is on its way. It expires in 30 minutes.';

export function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api.forgotPassword(email.trim());
    } catch {
      // Intentionally show the exact same neutral message on failure so nothing about the account can be learned.
    } finally {
      setBusy(false);
      setSubmitted(true);
    }
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card invite-card">
        <h1>Reset your password</h1>
        {submitted ? (
          <>
            <p className="muted" role="status">
              {NEUTRAL_MESSAGE}
            </p>
            <a href="/" className="invite-back-link">
              Back to sign in
            </a>
          </>
        ) : (
          <form onSubmit={handleSubmit}>
            <p className="muted">Enter your email address to receive a password reset link.</p>
            <label className="field-label" htmlFor="forgot-email">
              Email
            </label>
            <input
              id="forgot-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="Email address"
              autoComplete="email"
              required
            />
            <button type="submit" disabled={busy}>
              {busy ? 'Sending…' : 'Send reset link'}
            </button>
            <div className="auth-card-footer">
              <a href="/" className="invite-back-link">
                Back to sign in
              </a>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
