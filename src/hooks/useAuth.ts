import { useState, useEffect, createContext, useContext } from 'react';
import { api, isNativeApp } from '../api';
import type { User } from '../types';

interface AuthContextType {
  user: User | null;
  loading: boolean;
  notLinked: boolean; // Authentik user with no linked Podda account
  signIn: () => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function useAuthContext() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuthContext must be used within AuthProvider');
  return ctx;
}

export function useAuthState(): AuthContextType {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [notLinked, setNotLinked] = useState(false);

  useEffect(() => {
    const onNotLinked = () => setNotLinked(true);
    window.addEventListener('podda:not-linked', onNotLinked);
    api.me()
      .then((u) => setUser((u as User) ?? null))
      .catch(() => setUser(null))
      .finally(() => setLoading(false));
    return () => window.removeEventListener('podda:not-linked', onNotLinked);
  }, []);

  const signIn = () => {
    const native = (window as any).__poddaAuth;
    if (isNativeApp() && native?.signIn) {
      native.signIn();
      return;
    }
    window.location.href = '/api/auth/login';
  };

  const logout = async () => {
    const native = (window as any).__poddaAuth;
    if (isNativeApp() && native?.signOut) {
      await native.signOut();
      setUser(null);
      return;
    }
    const res = await api.logout().catch(() => ({ ok: true as const, logoutUrl: undefined }));
    if (user?.authMethod === 'authentik-web' && res.logoutUrl) {
      window.location.href = res.logoutUrl;
      return;
    }
    setUser(null);
  };

  return { user, loading, notLinked, signIn, logout };
}

export { AuthContext };
