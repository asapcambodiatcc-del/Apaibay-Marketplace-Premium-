import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import {
  onIdTokenChanged,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  updateProfile as updateFirebaseAuthProfile,
  signOut,
  User as FirebaseUser,
} from 'firebase/auth';
import { UserProfile } from '../types';
import { auth, googleProvider, testConnection } from '../services/firebase/config';
import { userRepository } from '../repositories';
import { SESSION_EXPIRED_EVENT, AuthSessionEventDetail } from '../services/authenticatedFetch';

export type AuthModalMode = 'login' | 'register' | 'forgot-password';

interface AuthContextType {
  user: UserProfile | null;
  firebaseUser: FirebaseUser | null;
  isAuthenticated: boolean;
  loading: boolean;
  role: 'customer' | 'seller' | 'admin';
  isAdmin: boolean;
  isSeller: boolean;
  isCustomer: boolean;
  isAuthModalOpen: boolean;
  authModalMode: AuthModalMode;
  isAccountOpen: boolean;
  sessionExpiredReason: string | null;
  signInWithGoogle: () => Promise<void>;
  loginWithEmail: (email: string, pass: string) => Promise<void>;
  registerWithEmail: (email: string, pass: string, name: string) => Promise<void>;
  sendPasswordReset: (email: string) => Promise<void>;
  logout: () => Promise<void>;
  updateProfile: (profileUpdates: Partial<UserProfile>) => Promise<void>;
  openAuthModal: (mode?: AuthModalMode) => void;
  closeAuthModal: () => void;
  clearSessionExpired: () => void;
  requestReauth: (message?: string, onRecovered?: () => void | Promise<void>) => void;
  openAccount: () => void;
  closeAccount: () => void;
  toggleAccount: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const TOKEN_REFRESH_INTERVAL_MS = 45 * 60 * 1000;

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState<boolean>(false);
  const [authModalMode, setAuthModalMode] = useState<AuthModalMode>('login');
  const [isAccountOpen, setIsAccountOpen] = useState<boolean>(false);
  const [sessionExpiredReason, setSessionExpiredReason] = useState<string | null>(null);

  const lastHydratedUidRef = useRef<string | null>(null);
  const pendingResumeRef = useRef<(() => void | Promise<void>) | null>(null);
  const lastRefreshAtRef = useRef<number>(Date.now());

  // Initialize and test Firebase Firestore connectivity on application boot
  useEffect(() => {
    testConnection().then((connected) => {
      if (connected) {
        console.info('Connected to Apaibay Marketplace Premium Firestore instance.');
      }
    });
  }, []);

  // Listen to global session expiration events emitted by authenticatedFetch
  useEffect(() => {
    const handler = (evt: Event) => {
      const detail = (evt as CustomEvent<AuthSessionEventDetail>).detail;
      setSessionExpiredReason(
        detail?.message || 'Your sign-in session expired. Please sign in again to resume safely.'
      );
      setAuthModalMode('login');
      setIsAuthModalOpen(true);
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, handler as EventListener);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, handler as EventListener);
  }, []);

  // Single source of truth: Firebase onIdTokenChanged observer
  useEffect(() => {
    const unsubscribe = onIdTokenChanged(auth, async (currentFirebaseUser) => {
      setFirebaseUser(currentFirebaseUser);

      if (currentFirebaseUser) {
        lastRefreshAtRef.current = Date.now();
        if (lastHydratedUidRef.current !== currentFirebaseUser.uid) {
          lastHydratedUidRef.current = currentFirebaseUser.uid;
          try {
            const profile = await userRepository.getCurrentUser();
            setUser(profile);
          } catch (err) {
            console.warn('Profile hydration error:', err);
            setUser({
              uid: currentFirebaseUser.uid,
              name: currentFirebaseUser.displayName || 'Apaibay Customer',
              displayName: currentFirebaseUser.displayName || 'Apaibay Customer',
              email: currentFirebaseUser.email || '',
              avatar: currentFirebaseUser.photoURL || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150',
              photoURL: currentFirebaseUser.photoURL || '',
              tier: 'VIP Diamond',
              apaibayPoints: 2450,
              savedAddresses: 3,
              savedCards: 2,
              role: 'customer',
              status: 'active',
              preferredLanguage: 'en',
            });
          }
        }
      } else {
        lastHydratedUidRef.current = null;
        setUser(null);
      }
      setLoading(false);
    });

    return () => unsubscribe();
  }, []);

  // Proactive background Firebase ID token refresh (prevents expiry mid-session)
  useEffect(() => {
    if (!firebaseUser) return;

    const refreshIfAuthenticated = async () => {
      if (!auth.currentUser) return;
      try {
        await auth.currentUser.getIdToken(true);
        lastRefreshAtRef.current = Date.now();
      } catch {
        // Next API request handles interactive re-auth cleanly if refresh fails
      }
    };

    const intervalId = setInterval(refreshIfAuthenticated, TOKEN_REFRESH_INTERVAL_MS);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRefreshAtRef.current > 30 * 60 * 1000) {
        refreshIfAuthenticated();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [firebaseUser]);

  const runPendingResume = useCallback(async () => {
    setSessionExpiredReason(null);
    const callback = pendingResumeRef.current;
    pendingResumeRef.current = null;
    if (callback) {
      try {
        await callback();
      } catch (err) {
        console.warn('Session recovery resume callback note:', err);
      }
    }
  }, []);

  const signInWithGoogle = useCallback(async () => {
    try {
      setLoading(true);
      await signInWithPopup(auth, googleProvider);
      lastHydratedUidRef.current = auth.currentUser?.uid || null;
      const profile = await userRepository.getCurrentUser();
      if (profile) setUser(profile);
      setIsAuthModalOpen(false);
      await runPendingResume();
    } catch (error) {
      console.error('Google Sign-In error:', error);
      throw error;
    } finally {
      setLoading(false);
    }
  }, [runPendingResume]);

  const loginWithEmail = useCallback(
    async (email: string, pass: string) => {
      try {
        setLoading(true);
        await signInWithEmailAndPassword(auth, email.trim(), pass);
        lastHydratedUidRef.current = auth.currentUser?.uid || null;
        const profile = await userRepository.getCurrentUser();
        if (profile) setUser(profile);
        setIsAuthModalOpen(false);
        await runPendingResume();
      } catch (error) {
        console.error('Email login error:', error);
        throw error;
      } finally {
        setLoading(false);
      }
    },
    [runPendingResume]
  );

  const registerWithEmail = useCallback(
    async (email: string, pass: string, name: string) => {
      try {
        setLoading(true);
        const cred = await createUserWithEmailAndPassword(auth, email.trim(), pass);
        if (cred.user && name.trim()) {
          try {
            await updateFirebaseAuthProfile(cred.user, { displayName: name.trim() });
          } catch (nameErr) {
            console.warn('Could not update Firebase user displayName:', nameErr);
          }
        }
        lastHydratedUidRef.current = cred.user?.uid || null;
        const profile = await userRepository.getCurrentUser();
        if (profile) setUser(profile);
        setIsAuthModalOpen(false);
        await runPendingResume();
      } catch (error) {
        console.error('Email registration error:', error);
        throw error;
      } finally {
        setLoading(false);
      }
    },
    [runPendingResume]
  );

  const sendPasswordReset = useCallback(async (email: string) => {
    try {
      await sendPasswordResetEmail(auth, email.trim());
    } catch (error) {
      console.error('Password reset error:', error);
      throw error;
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await signOut(auth);
    } catch (error) {
      console.error('Logout error:', error);
    } finally {
      lastHydratedUidRef.current = null;
      pendingResumeRef.current = null;
      setSessionExpiredReason(null);
      setUser(null);
      setFirebaseUser(null);
      setIsAccountOpen(false);
    }
  }, []);

  const updateProfile = useCallback(async (profileUpdates: Partial<UserProfile>) => {
    if (auth.currentUser) {
      const updated = await userRepository.updateProfile(profileUpdates);
      setUser(updated);
    } else {
      setUser((prev) => (prev ? { ...prev, ...profileUpdates } : null));
    }
  }, []);

  const openAuthModal = useCallback((mode: AuthModalMode = 'login') => {
    setAuthModalMode(mode);
    setIsAuthModalOpen(true);
  }, []);

  const closeAuthModal = useCallback(() => {
    setIsAuthModalOpen(false);
    pendingResumeRef.current = null;
  }, []);

  const clearSessionExpired = useCallback(() => {
    setSessionExpiredReason(null);
  }, []);

  const requestReauth = useCallback(
    (message?: string, onRecovered?: () => void | Promise<void>) => {
      if (onRecovered) {
        pendingResumeRef.current = onRecovered;
      }
      setSessionExpiredReason(
        message || 'Your session expired. Sign in again—your entered form data has been preserved.'
      );
      setAuthModalMode('login');
      setIsAuthModalOpen(true);
    },
    []
  );

  const openAccount = useCallback(() => setIsAccountOpen(true), []);
  const closeAccount = useCallback(() => setIsAccountOpen(false), []);
  const toggleAccount = useCallback(() => setIsAccountOpen((prev) => !prev), []);

  const role = user?.role || 'customer';
  const isAdmin = role === 'admin';
  const isSeller = role === 'seller' || isAdmin;
  const isCustomer = !!user;

  return (
    <AuthContext.Provider
      value={{
        user,
        firebaseUser,
        isAuthenticated: !!user && !!firebaseUser,
        loading,
        role,
        isAdmin,
        isSeller,
        isCustomer,
        isAuthModalOpen,
        authModalMode,
        isAccountOpen,
        sessionExpiredReason,
        signInWithGoogle,
        loginWithEmail,
        registerWithEmail,
        sendPasswordReset,
        logout,
        updateProfile,
        openAuthModal,
        closeAuthModal,
        clearSessionExpired,
        requestReauth,
        openAccount,
        closeAccount,
        toggleAccount,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
