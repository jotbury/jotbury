import { useEffect, useState } from 'react';
import {
  api,
  ApiError,
  clearStoredTokens,
  type NotificationPreferenceKind,
  type NotificationPreferenceSecurityKind,
} from './api.ts';

export function NotificationSettings() {
  const [kinds, setKinds] = useState<NotificationPreferenceKind[]>([]);
  const [security, setSecurity] = useState<NotificationPreferenceSecurityKind[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [pendingKinds, setPendingKinds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    api
      .getNotificationPreferences()
      .then((res) => {
        if (!active) return;
        setKinds(res.kinds);
        setSecurity(res.security);
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) {
          clearStoredTokens();
          try {
            sessionStorage.setItem('jotbury.postLoginRedirect', '/settings/notifications');
          } catch {
            /* ignore storage errors */
          }
          window.location.assign('/settings/notifications');
          return;
        }
        setLoadError(err instanceof Error ? err.message : 'Could not load notification preferences.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleToggle(item: NotificationPreferenceKind) {
    const nextEnabled = !item.enabled;
    setToggleError(null);
    setPendingKinds((cur) => ({ ...cur, [item.kind]: true }));
    setKinds((cur) =>
      cur.map((k) => (k.kind === item.kind ? { ...k, enabled: nextEnabled } : k)),
    );

    try {
      const updated = await api.updateNotificationPreference(item.kind, nextEnabled);
      setKinds((cur) => cur.map((k) => (k.kind === item.kind ? updated : k)));
    } catch (err) {
      setKinds((cur) =>
        cur.map((k) => (k.kind === item.kind ? { ...k, enabled: item.enabled } : k)),
      );
      setToggleError(
        err instanceof Error ? err.message : `Could not update "${item.label}".`,
      );
    } finally {
      setPendingKinds((cur) => {
        const next = { ...cur };
        delete next[item.kind];
        return next;
      });
    }
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card notif-settings-card">
        <a href="/" className="invite-back-link notif-back-link">
          ← Back to Jotbury
        </a>
        <h1>Email notifications</h1>
        <p className="muted">
          Choose which emails Jotbury sends you. Security emails are always sent.
        </p>

        {loading ? (
          <p className="muted">Loading preferences…</p>
        ) : loadError ? (
          <div className="error" role="alert">
            {loadError}
          </div>
        ) : (
          <>
            {toggleError && (
              <div className="error" role="alert">
                {toggleError}
              </div>
            )}
            <div className="notif-pref-list">
              {kinds.map((item) => {
                const inputId = `notif-pref-${item.kind}`;
                const isPending = Boolean(pendingKinds[item.kind]);
                return (
                  <label key={item.kind} htmlFor={inputId} className="notif-pref-row">
                    <span className="notif-pref-copy">
                      <span className="notif-pref-label">{item.label}</span>
                      <span className="notif-pref-desc">{item.description}</span>
                    </span>
                    <input
                      id={inputId}
                      type="checkbox"
                      role="switch"
                      className="notif-pref-toggle"
                      checked={item.enabled}
                      disabled={isPending}
                      onChange={() => void handleToggle(item)}
                    />
                  </label>
                );
              })}
            </div>

            {security.length > 0 && (
              <div className="notif-security-section">
                <h2 className="notif-security-heading">Always sent</h2>
                <ul className="notif-security-list">
                  {security.map((item) => (
                    <li key={item.kind} className="notif-security-item">
                      {item.label}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
