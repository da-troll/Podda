import { useAuthContext } from '../hooks/useAuth';
import { api } from '../api';

// Screen for an Authentik user with no linked Podda account (403 not_linked).
// Static: never reloads or retries, so it cannot loop.
export function NotLinked() {
  const signOut = async () => {
    const native = (window as any).__poddaAuth;
    if (native?.signOut) {
      native.signOut();
      return;
    }
    const res = await api.logout().catch(() => ({ ok: true as const, logoutUrl: undefined }));
    window.location.href = res.logoutUrl || '/';
  };
  return (
    <div className="login-page">
      <div className="login-form">
        <div className="login-brand">
          <img src="/podda-logo.png" alt="podda" className="brand-logo brand-logo--login" />
        </div>
        <p className="login-note">Your account is not set up in Podda.</p>
        <button type="button" className="btn-primary" onClick={signOut}>Sign out</button>
      </div>
    </div>
  );
}

// Screen for a 503 db_unavailable (HIVE-1959): the database is down or over its
// daily query cap. One manual retry button, no automatic reload loop.
export function DataUnavailable() {
  return (
    <div className="login-page">
      <div className="login-form">
        <div className="login-brand">
          <img src="/podda-logo.png" alt="podda" className="brand-logo brand-logo--login" />
        </div>
        <p className="login-note">Can't reach data right now. Your library is safe; try again in a little while.</p>
        <button type="button" className="btn-primary" onClick={() => window.location.reload()}>Try again</button>
      </div>
    </div>
  );
}

export function Login() {
  const { signIn } = useAuthContext();

  return (
    <div className="login-page">
      <div className="login-form">
        <div className="login-brand">
          <img src="/podda-logo.png" alt="podda" className="brand-logo brand-logo--login" />
        </div>
        <button type="button" className="btn-primary" onClick={signIn}>
          Sign in with Authentik
        </button>
      </div>
    </div>
  );
}
