import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { apiRequest, setSessionToken } from '../lib/api';
import { auth, logOut, onIdTokenChanged, signInWithGoogle, type User } from '../lib/firebase';
import type { AppNavView, AuthorizedCompany, NexusSessionContext } from '../types';

export interface NavigationTarget {
  view: AppNavView;
  lotId?: string;
  lotNumber?: string;
  workerId?: string;
  workerName?: string;
  balanceId?: string;
  subTab?: string;
  search?: string;
  openSnapshot?: boolean;
  nonce: number;
}

export interface ToastMessage {
  id: string;
  tone: 'success' | 'error' | 'info';
  text: string;
}

interface PendingSwitch {
  companyId: string;
  companyName: string;
}

interface NexusStoreValue {
  firebaseUser: User | null;
  authReady: boolean;
  signingIn: boolean;
  signIn: () => Promise<void>;
  signOutUser: () => Promise<void>;
  session: NexusSessionContext | null;
  loading: boolean;
  connectionError: string | null;
  activeView: AppNavView;
  setActiveView: (view: AppNavView) => void;
  navigationTarget: NavigationTarget | null;
  navigateTo: (target: Omit<NavigationTarget, 'nonce'>) => void;
  clearNavigationTarget: () => void;
  hasUnsavedChanges: boolean;
  setHasUnsavedChanges: (dirty: boolean) => void;
  companyEpoch: number;
  toasts: ToastMessage[];
  notify: (tone: ToastMessage['tone'], text: string) => void;
  dismissToast: (id: string) => void;
  reconnectSession: () => Promise<void>;
  refreshSession: () => Promise<void>;
  requestCompanySwitch: (company: AuthorizedCompany) => void;
  pendingSwitch: PendingSwitch | null;
  confirmPendingSwitch: () => Promise<void>;
  cancelPendingSwitch: () => void;
  wizardOpen: boolean;
  setWizardOpen: (open: boolean) => void;
  archivedModalOpen: boolean;
  setArchivedModalOpen: (open: boolean) => void;
  onCompanyCreated: (newSession: NexusSessionContext) => void;
}

const NexusContext = createContext<NexusStoreValue | null>(null);

export function NexusProvider({ children }: { children: React.ReactNode }) {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [signingIn, setSigningIn] = useState(false);

  const [session, setSession] = useState<NexusSessionContext | null>(null);
  const [loading, setLoading] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<AppNavView>('dashboard');
  const [navigationTarget, setNavigationTarget] = useState<NavigationTarget | null>(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [companyEpoch, setCompanyEpoch] = useState(1);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [archivedModalOpen, setArchivedModalOpen] = useState(false);
  const activeUidRef = useRef<string | null>(null);

  const navigateTo = useCallback((target: Omit<NavigationTarget, 'nonce'>) => {
    setNavigationTarget({ ...target, nonce: Date.now() + Math.random() });
    setActiveView(target.view);
  }, []);

  const clearNavigationTarget = useCallback(() => {
    setNavigationTarget(null);
  }, []);

  const notify = useCallback((tone: ToastMessage['tone'], text: string) => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, tone, text }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const reconnectSession = useCallback(async () => {
    if (!auth.currentUser) {
      setSessionToken(null);
      setSession(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setConnectionError(null);
    try {
      const idToken = await auth.currentUser.getIdToken();
      setSessionToken(idToken);
      const data = await apiRequest<{ token: string; session: NexusSessionContext }>('/session/connect', {
        method: 'POST',
        body: {},
      });
      setSession(data.session);
      setCompanyEpoch((n) => n + 1);
    } catch (err) {
      setSession(null);
      setConnectionError(err instanceof Error ? err.message : 'Unable to connect to Nexus workspace session');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const unsub = onIdTokenChanged(auth, (user) => {
      setFirebaseUser(user);
      setAuthReady(true);
      if (user) {
        if (activeUidRef.current === user.uid) {
          // Routine hourly ID token refresh for same user — keep UI & open forms intact.
          void user.getIdToken().then((fresh) => {
            setSessionToken(fresh);
          }).catch(() => {
            // Will retry on next API call via resolveBearerToken(true)
          });
          return;
        }
        activeUidRef.current = user.uid;
        void reconnectSession();
      } else {
        activeUidRef.current = null;
        setSessionToken(null);
        setSession(null);
        setConnectionError(null);
        setLoading(false);
      }
    });
    return unsub;
  }, [reconnectSession]);

  const signIn = useCallback(async () => {
    setSigningIn(true);
    setConnectionError(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign-in failed';
      setConnectionError(msg);
      notify('error', msg);
    } finally {
      setSigningIn(false);
    }
  }, [notify]);

  const signOutUser = useCallback(async () => {
    await logOut();
    setSessionToken(null);
    setSession(null);
    setActiveView('dashboard');
  }, []);

  const refreshSession = useCallback(async () => {
    try {
      const data = await apiRequest<{ session: NexusSessionContext }>('/session');
      setSession(data.session);
      setCompanyEpoch((n) => n + 1);
    } catch {
      await reconnectSession();
    }
  }, [reconnectSession]);

  const executeSwitch = useCallback(
    async (companyId: string, companyName: string) => {
      try {
        const res = await apiRequest<{ active_company: AuthorizedCompany; session: NexusSessionContext }>(
          '/session/switch-company',
          { method: 'POST', body: { company_id: companyId } }
        );
        setSession(res.session);
        setHasUnsavedChanges(false);
        setCompanyEpoch((n) => n + 1);
        setActiveView('dashboard');
        notify('success', `Switched to ${companyName} (${res.active_company.role})`);
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Company switch failed');
      }
    },
    [notify]
  );

  const requestCompanySwitch = useCallback(
    (company: AuthorizedCompany) => {
      if (session?.active_company?.company_id === company.company_id) return;
      if (hasUnsavedChanges) {
        setPendingSwitch({ companyId: company.company_id, companyName: company.display_name });
        return;
      }
      void executeSwitch(company.company_id, company.display_name);
    },
    [session, hasUnsavedChanges, executeSwitch]
  );

  const confirmPendingSwitch = useCallback(async () => {
    if (!pendingSwitch) return;
    const target = pendingSwitch;
    setPendingSwitch(null);
    await executeSwitch(target.companyId, target.companyName);
  }, [pendingSwitch, executeSwitch]);

  const cancelPendingSwitch = useCallback(() => {
    setPendingSwitch(null);
  }, []);

  const onCompanyCreated = useCallback(
    (newSession: NexusSessionContext) => {
      setSession(newSession);
      setWizardOpen(false);
      setHasUnsavedChanges(false);
      setCompanyEpoch((n) => n + 1);
      setActiveView('dashboard');
      notify('success', `Created ${newSession.active_company?.display_name ?? 'company'} — assigned as Admin & Owner`);
    },
    [notify]
  );

  return (
    <NexusContext.Provider
      value={{
        firebaseUser,
        authReady,
        signingIn,
        signIn,
        signOutUser,
        session,
        loading,
        connectionError,
        activeView,
        setActiveView,
        navigationTarget,
        navigateTo,
        clearNavigationTarget,
        hasUnsavedChanges,
        setHasUnsavedChanges,
        companyEpoch,
        toasts,
        notify,
        dismissToast,
        reconnectSession,
        refreshSession,
        requestCompanySwitch,
        pendingSwitch,
        confirmPendingSwitch,
        cancelPendingSwitch,
        wizardOpen,
        setWizardOpen,
        archivedModalOpen,
        setArchivedModalOpen,
        onCompanyCreated,
      }}
    >
      {children}
    </NexusContext.Provider>
  );
}

export function useNexusStore(): NexusStoreValue {
  const ctx = useContext(NexusContext);
  if (!ctx) throw new Error('useNexusStore must be used inside NexusProvider');
  return ctx;
}
