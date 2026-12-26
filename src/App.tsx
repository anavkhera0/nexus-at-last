import { NexusProvider, useNexusStore } from './hooks/useNexusStore';
import { ThemeProvider } from './hooks/useTheme';
import { AppShell } from './components/shell/AppShell';
import { DashboardView } from './components/views/DashboardView';
import { MastersView } from './components/views/MastersView';
import { LotsView } from './components/views/LotsView';
import { ProductionView } from './components/views/ProductionView';
import { AlterationView } from './components/views/AlterationView';
import { PackerBalanceView } from './components/views/PackerBalanceView';
import { WorkerPayView } from './components/views/WorkerPayView';
import { PayrollView } from './components/views/PayrollView';
import { ReportsView } from './components/views/ReportsView';
import { SettingsView } from './components/views/SettingsView';

function NexusWorkspace() {
  const {
    firebaseUser,
    isOfflineMode,
    isOfflineSignedIn,
    authReady,
    signingIn,
    signIn,
    signOutUser,
    session,
    loading,
    connectionError,
    activeView,
    reconnectSession,
  } = useNexusStore();

  const isAuthenticated = Boolean(firebaseUser || isOfflineSignedIn);

  if (!authReady || (isAuthenticated && loading)) {
    return (
      <div className="h-screen flex flex-col items-center justify-center bg-[#0e1116] text-[#9aa5b4] text-xs gap-3">
        <div className="w-5 h-5 border-2 border-[#262d38] border-t-[#3b82f6] rounded-full animate-spin" />
        <p>{isOfflineMode ? 'Starting offline Nexus WLO workspace...' : 'Connecting to Nexus WLO workspace...'}</p>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#0e1116] p-6">
        <div className="max-w-md w-full p-7 bg-[#151921] border border-[#262d38] rounded-lg space-y-5 shadow-2xl">
          <div className="flex items-center gap-3">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="2" y="2" width="9" height="9" rx="1.5" fill="#3b82f6" />
              <rect x="13" y="2" width="9" height="9" rx="1.5" fill="#4b5563" />
              <rect x="2" y="13" width="9" height="9" rx="1.5" fill="#4b5563" />
              <rect x="13" y="13" width="9" height="9" rx="1.5" fill="#60a5fa" />
            </svg>
            <div>
              <h1 className="text-base font-semibold text-[#e6edf3]">Nexus Workforce & Lot Operations</h1>
              <p className="text-[11px] text-[#9aa5b4]">Lot Management, 4-Stage Production & Worker Pay</p>
            </div>
          </div>

          <p className="text-xs text-[#9aa5b4] leading-relaxed">
            {isOfflineMode
              ? 'Offline Local Mode is active. Data persists locally on this machine using embedded PGlite with zero internet or cloud sign-in required.'
              : 'Sign in with your Google workspace account to access isolated multi-company production lots, worker wage ledgers, financial holds, and operational reports.'}
          </p>

          {connectionError && (
            <div className="p-3 bg-red-950/30 border border-red-900/50 rounded text-xs text-red-200">
              {connectionError}
            </div>
          )}

          <button
            type="button"
            disabled={signingIn}
            onClick={() => void signIn()}
            className="w-full h-10 px-4 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-60 rounded-md flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            {isOfflineMode
              ? signingIn
                ? 'Opening Offline Workspace...'
                : 'Enter Offline Workspace'
              : signingIn
                ? 'Signing in with Google...'
                : 'Sign in with Google'}
          </button>
        </div>
      </div>
    );
  }

  if (connectionError || !session) {
    return (
      <div className="h-screen flex items-center justify-center bg-[#0e1116] p-6">
        <div className="max-w-md w-full p-6 bg-[#151921] border border-[#262d38] rounded-lg text-center space-y-4">
          <h1 className="text-base font-semibold text-[#e6edf3]">Nexus Session Unavailable</h1>
          <p className="text-xs text-[#9aa5b4] leading-relaxed">
            {connectionError || 'Unable to verify your Nexus workspace session. Anonymous access is disabled.'}
          </p>
          <div className="flex justify-center gap-2">
            <button
              type="button"
              onClick={() => void reconnectSession()}
              className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded"
            >
              Retry Connection
            </button>
            <button
              type="button"
              onClick={() => void signOutUser()}
              className="px-4 py-2 text-xs text-[#c9d1d9] bg-[#1b2029] border border-[#262d38] rounded"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <AppShell>
      {activeView === 'dashboard' && <DashboardView />}
      {activeView === 'masters' && <MastersView />}
      {activeView === 'lots' && <LotsView />}
      {activeView === 'production' && <ProductionView />}
      {activeView === 'alteration' && <AlterationView />}
      {activeView === 'packer-balance' && <PackerBalanceView />}
      {activeView === 'worker-pay' && <WorkerPayView />}
      {activeView === 'payroll' && <PayrollView />}
      {activeView === 'reports' && <ReportsView />}
      {activeView === 'settings' && <SettingsView />}
    </AppShell>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <NexusProvider>
        <NexusWorkspace />
      </NexusProvider>
    </ThemeProvider>
  );
}
