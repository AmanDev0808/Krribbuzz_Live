import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { loginUser, signupUser } from '../services/api/authApi';
import { setAuthTokenProvider } from '../services/api/client';
import {
  clearStoredAuth,
  loadStoredAuth,
  saveStoredAuth,
} from '../services/auth/authStorage';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [authState, setAuthState] = useState(() => {
    const stored = loadStoredAuth();
    return {
      user: stored?.user ?? null,
      token: stored?.token ?? null,
      isInitializing: false,
    };
  });

  useEffect(() => {
    setAuthTokenProvider(() => authState.token);
    return () => {
      setAuthTokenProvider(() => null);
    };
  }, [authState.token]);

  const applyAuthenticatedSession = useCallback(({ token, user }) => {
    saveStoredAuth({ token, user });
    setAuthTokenProvider(() => token);
    setAuthState({
      user,
      token,
      isInitializing: false,
    });
    return user;
  }, []);

  const login = useCallback(
    async (credentials) => {
      const session = await loginUser(credentials);
      return applyAuthenticatedSession(session);
    },
    [applyAuthenticatedSession],
  );

  const signup = useCallback(
    async (details) => {
      const session = await signupUser(details);
      return applyAuthenticatedSession(session);
    },
    [applyAuthenticatedSession],
  );

  const logout = useCallback(() => {
    clearStoredAuth();
    setAuthTokenProvider(() => null);
    setAuthState({
      user: null,
      token: null,
      isInitializing: false,
    });
  }, []);

  const value = useMemo(
    () => ({
      user: authState.user,
      token: authState.token,
      isAuthenticated: Boolean(authState.user && authState.token),
      isInitializing: authState.isInitializing,
      login,
      signup,
      logout,
    }),
    [authState, login, signup, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}        



export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
