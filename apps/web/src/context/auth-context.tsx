import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { useAuth, useClerk } from '@clerk/clerk-react';
import type { UserProfile, UserRole } from '@forgeflow/shared-types';
import { ApiError, fetchMe, setAuthTokenGetter, setOnUnauthorized } from '../lib/api-client';

export interface AuthContextValue {
  isLoaded: boolean;
  isSignedIn: boolean;
  user: UserProfile | null;
  role: UserRole;
  authError: string | null;
  refetch: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { isLoaded: clerkLoaded, isSignedIn: clerkSignedIn, getToken } = useAuth();
  const { signOut: clerkSignOut } = useClerk();
  const [user, setUser] = useState<UserProfile | null>(null);
  const [profileLoaded, setProfileLoaded] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [sessionInvalidated, setSessionInvalidated] = useState<boolean>(false);

  useEffect(() => {
    setAuthTokenGetter((options) => getToken(options?.skipCache ? { skipCache: true } : undefined));
    setOnUnauthorized(() => {
      setSessionInvalidated(true);
      clerkSignOut({ redirectUrl: '/' }).catch(() => {});
    });
    return () => setOnUnauthorized(null);
  }, [getToken, clerkSignOut]);

  const loadUser = useCallback(async () => {
    if (!clerkLoaded) return;
    if (!clerkSignedIn) {
      setUser(null);
      setAuthError(null);
      setSessionInvalidated(false);
      setProfileLoaded(true);
      return;
    }
    setAuthError(null);
    try {
      const profile = await fetchMe();
      setUser(profile);
      setSessionInvalidated(false);
    } catch (err) {
      setUser(null);
      if (err instanceof ApiError && err.status === 401) {
        setSessionInvalidated(true);
        await clerkSignOut({ redirectUrl: '/' }).catch(() => {});
      } else {
        setAuthError(
          err instanceof Error
            ? err.message
            : 'Authentication service is temporarily unavailable. Please retry.'
        );
      }
    } finally {
      setProfileLoaded(true);
    }
  }, [clerkLoaded, clerkSignedIn, clerkSignOut]);

  useEffect(() => {
    if (clerkLoaded) {
      loadUser();
    }
  }, [clerkLoaded, clerkSignedIn, loadUser]);

  const role: UserRole = user?.role || 'viewer';

  return (
    <AuthContext.Provider
      value={{
        isLoaded: clerkLoaded && (!clerkSignedIn || profileLoaded),
        isSignedIn: Boolean(clerkSignedIn) && !sessionInvalidated,
        user,
        role,
        authError,
        refetch: loadUser,
        signOut: () => clerkSignOut({ redirectUrl: '/' }),
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAppAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAppAuth must be used within an AuthProvider');
  }
  return ctx;
}
