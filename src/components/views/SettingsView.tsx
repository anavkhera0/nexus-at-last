import React, { useCallback, useEffect, useState } from 'react';
import { Download, Monitor, Moon, Plus, Sun, Trash2, Upload } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { useTheme } from '../../hooks/useTheme';
import { apiDownloadFile, apiRequest, getCachedApi } from '../../lib/api';
import { categoryLabel, formatDate, stageLabel } from '../../lib/validation';
import type { GlobalUser, NexusSessionContext, ProductionStage, WorkerCategory } from '../../types';
import { CalcNumberInput } from '../ui/CalcNumberInput';
import { Modal } from '../ui/Modal';

type SettingsTab = 'general' | 'lots' | 'packing' | 'holds' | 'users' | 'backups';

interface MemberRow {
  membership_id: string;
  global_user_id: string;
  username: string;
  full_name: string;
  email: string | null;
  role: 'ADMIN' | 'STAFF';
  membership_status: 'ACTIVE' | 'INACTIVE';
  is_owner: boolean;
  last_accessed_at: string | null;
  created_at: string;
}

interface BackupRow {
  backup_id: string;
  scope: string;
  filename: string;
  checksum_sha256: string;
  encrypted: number;
  size_bytes: number;
  status: string;
  created_at: string;
}

export function SettingsView() {
  const { session, companyEpoch, notify, hasUnsavedChanges, setHasUnsavedChanges, onCompanyCreated, setArchivedModalOpen } = useNexusStore();
  const { themeMode, effectiveTheme, setThemeMode } = useTheme();
  const [tab, setTab] = useState<SettingsTab>('general');

  // Unified Company Settings (from /settings/holds)
  const [cfg, setCfg] = useState({
    base_currency: 'INR',
    decimal_precision: 2,
    date_format: 'DD-MMM-YYYY',
    lot_prefix: 'LOT',
    next_lot_seq: 1,
    cutter_range_mode: 'WARN',
    require_stage_confirmation: true,
    packing_split_strict: true,
    partial_return_enabled: true,
    reinspection_required: false,
    per_piece_hold_enabled: true,
    per_lot_hold_enabled: false,
    hold_effective_date: new Date().toISOString().slice(0, 10),
    allow_partial_payments: true,
    auto_advance_recovery: false,
    max_advance_recovery_pct: 50,
    payment_modes: ['Cash', 'Bank', 'UPI'] as string[],
    reevaluate_open_lots: true,
  });
  const [newPaymentMode, setNewPaymentMode] = useState('');

  // Hold Overrides & Simulator
  const [overrides, setOverrides] = useState<
    Array<{
      override_id: string;
      scope_type: string;
      scope_id: string;
      scope_label: string;
      per_piece_hold_enabled: number | null;
      per_lot_hold_enabled: number | null;
    }>
  >([]);
  const [newOverride, setNewOverride] = useState({ scope_type: 'PRODUCT', scope_id: '', scope_label: '', per_piece: 'INHERIT', per_lot: 'ON' });
  const [simInput, setSimInput] = useState({
    worker_category: 'STITCHER' as WorkerCategory,
    stage: 'STITCHING' as ProductionStage,
    product_id: '',
    worker_id: '',
  });
  const [simResult, setSimResult] = useState<{ perPieceHoldEnabled: boolean; perLotHoldEnabled: boolean; matchedScope: string } | null>(null);

  const [products, setProducts] = useState<Array<{ product_id: string; name: string }>>(
    () => getCachedApi<{ products: Array<{ product_id: string; name: string }> }>('/products')?.products ?? []
  );
  const [workers, setWorkers] = useState<Array<{ worker_id: string; name: string; primary_category: WorkerCategory }>>(
    () => getCachedApi<{ workers: Array<{ worker_id: string; name: string; primary_category: WorkerCategory }> }>('/workers')?.workers ?? []
  );

  // Users
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [globalUsers, setGlobalUsers] = useState<GlobalUser[]>([]);
  const [addExisting, setAddExisting] = useState({ global_user_id: '', role: 'STAFF' as 'ADMIN' | 'STAFF' });
  const [newUser, setNewUser] = useState({ username: '', full_name: '', email: '', role: 'STAFF' as 'ADMIN' | 'STAFF' });

  // Profile (GST/PAN stripped per scope lock)
  const [profile, setProfile] = useState({ legal_name: '', display_name: '', phone: '', email: '', city: '', state: '', address: '' });

  // Backups & Audit
  const [companyBackups, setCompanyBackups] = useState<BackupRow[]>([]);
  const [allBackups, setAllBackups] = useState<BackupRow[]>([]);
  const [passphrase, setPassphrase] = useState('');
  const [auditRows, setAuditRows] = useState<Array<Record<string, unknown>>>([]);
  const [securityEvents, setSecurityEvents] = useState<Array<Record<string, unknown>>>([]);
  const [auditQuery, setAuditQuery] = useState('');
  const [editingOverride, setEditingOverride] = useState<{
    override_id: string;
    scope_label: string;
    per_piece: string;
    per_lot: string;
  } | null>(null);
  const [restoreUpload, setRestoreUpload] = useState<{
    filename: string;
    payload: Record<string, unknown>;
    counts: Record<string, number>;
  } | null>(null);

  const load = useCallback(async () => {
    try {
      const [hRes, pRes, wRes, mRes, uRes, profRes, bRes] = await Promise.all([
        apiRequest<{ settings: typeof cfg; overrides: typeof overrides }>('/settings/holds'),
        apiRequest<{ products: Array<{ product_id: string; name: string }> }>('/products'),
        apiRequest<{ workers: Array<{ worker_id: string; name: string; primary_category: WorkerCategory }> }>('/workers'),
        apiRequest<{ members: MemberRow[] }>('/company/members'),
        apiRequest<{ users: GlobalUser[] }>('/installation/users'),
        apiRequest<{ profile: typeof profile }>('/company/profile'),
        apiRequest<{ company_backups: BackupRow[]; all_backups: BackupRow[] }>('/backups'),
      ]);
      setCfg({ ...hRes.settings, reevaluate_open_lots: true });
      setOverrides(hRes.overrides);
      setProducts(pRes.products);
      setWorkers(wRes.workers);
      if (!newOverride.scope_id && pRes.products.length) {
        setNewOverride((o) => ({ ...o, scope_id: pRes.products[0].product_id, scope_label: pRes.products[0].name }));
      }
      setMembers(mRes.members);
      setGlobalUsers(uRes.users);
      if (!addExisting.global_user_id && uRes.users.length) {
        setAddExisting((a) => ({ ...a, global_user_id: uRes.users[0].global_user_id }));
      }
      setProfile({
        legal_name: profRes.profile.legal_name || '',
        display_name: profRes.profile.display_name || '',
        phone: profRes.profile.phone || '',
        email: profRes.profile.email || '',
        city: profRes.profile.city || '',
        state: profRes.profile.state || '',
        address: profRes.profile.address || '',
      });
      setCompanyBackups(bRes.company_backups);
      setAllBackups(bRes.all_backups);

      if (session?.active_company?.permissions.viewAudit) {
        const aRes = await apiRequest<{ company_audit: Array<Record<string, unknown>>; security_events: Array<Record<string, unknown>> }>('/audit');
        setAuditRows(aRes.company_audit);
        setSecurityEvents(aRes.security_events);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to load settings');
    }
  }, [session?.active_company?.permissions.viewAudit, addExisting.global_user_id, newOverride.scope_id, notify]);

  useEffect(() => {
    void load();
    setHasUnsavedChanges(false);
  }, [companyEpoch, session?.active_company?.company_id, load, setHasUnsavedChanges]);

  useEffect(() => {
    if (!session?.active_company) return;
    apiRequest<{ policy: typeof simResult }>('/settings/holds/preview', {
      method: 'POST',
      body: {
        worker_category: simInput.worker_category,
        stage: simInput.stage,
        product_id: simInput.product_id || undefined,
        worker_id: simInput.worker_id || undefined,
      },
    })
      .then((res) => setSimResult(res.policy))
      .catch(() => setSimResult(null));
  }, [simInput, cfg.per_piece_hold_enabled, cfg.per_lot_hold_enabled, overrides, session?.active_company]);

  const company = session?.active_company;
  if (!company) return null;

  const isAdmin = company.role === 'ADMIN';

  const saveSettings = async (msg: string) => {
    try {
      await apiRequest('/settings/holds', { method: 'PUT', body: cfg });
      setHasUnsavedChanges(false);
      notify('success', msg);
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to save settings');
    }
  };

  const saveGeneralAndProfile = async () => {
    try {
      const res = await apiRequest<{ session: NexusSessionContext }>('/company/profile', { method: 'PUT', body: profile });
      await apiRequest('/settings/holds', { method: 'PUT', body: { ...cfg, reevaluate_open_lots: false } });
      setHasUnsavedChanges(false);
      onCompanyCreated(res.session);
      notify('success', 'General preferences & company profile updated.');
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Profile update failed');
    }
  };

  const addHoldOverride = async () => {
    if (!newOverride.scope_id) return;
    try {
      await apiRequest('/settings/holds/overrides', {
        method: 'POST',
        body: {
          scope_type: newOverride.scope_type,
          scope_id: newOverride.scope_id,
          scope_label: newOverride.scope_label || newOverride.scope_id,
          per_piece_hold_enabled: newOverride.per_piece === 'INHERIT' ? null : newOverride.per_piece === 'ON',
          per_lot_hold_enabled: newOverride.per_lot === 'INHERIT' ? null : newOverride.per_lot === 'ON',
        },
      });
      notify('success', 'Saved deterministic hold override.');
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Override failed');
    }
  };

  const deleteOverride = async (overrideId: string) => {
    try {
      await apiRequest(`/settings/holds/overrides/${overrideId}`, { method: 'DELETE' });
      notify('info', 'Hold override removed.');
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Delete failed');
    }
  };

  const createCompanyBackup = async () => {
    try {
      const res = await apiRequest<{ filename: string }>('/backups/company', { method: 'POST', body: { passphrase } });
      notify('success', `Verified backup created: ${res.filename}`);
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Backup failed');
    }
  };

  const createFullBackup = async () => {
    try {
      const res = await apiRequest<{ filename: string }>('/backups/full', { method: 'POST', body: { passphrase } });
      notify('success', `Full installation backup created: ${res.filename}`);
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Full backup failed');
    }
  };

  const restoreBackup = async (backupId: string) => {
    try {
      await apiRequest(`/backups/${backupId}/restore`, { method: 'POST', body: { passphrase } });
      notify('success', 'Company database restored and verified. Safety backup retained.');
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Restore failed');
    }
  };

  const saveOverrideEdit = async () => {
    if (!editingOverride) return;
    try {
      await apiRequest(`/settings/holds/overrides/${editingOverride.override_id}`, {
        method: 'PATCH',
        body: {
          per_piece_hold_enabled: editingOverride.per_piece === 'INHERIT' ? null : editingOverride.per_piece === 'ON',
          per_lot_hold_enabled: editingOverride.per_lot === 'INHERIT' ? null : editingOverride.per_lot === 'ON',
        },
      });
      setEditingOverride(null);
      notify('success', 'Hold override updated and open lots recalculated.');
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to update override');
    }
  };

  const handleJsonBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed.schema_version !== 'nexus_wlo_pg_v2' || !parsed.tables || typeof parsed.tables !== 'object') {
        notify('error', 'Invalid backup JSON: missing nexus_wlo_pg_v2 schema.');
        return;
      }
      const t = parsed.tables as Record<string, unknown[]>;
      setRestoreUpload({
        filename: file.name,
        payload: parsed,
        counts: {
          Products: Array.isArray(t.products) ? t.products.length : 0,
          Workers: Array.isArray(t.workers) ? t.workers.length : 0,
          Lots: Array.isArray(t.lots) ? t.lots.length : 0,
          LedgerRows: Array.isArray(t.workerEarningsLedger) ? t.workerEarningsLedger.length : 0,
        },
      });
    } catch {
      notify('error', 'Could not parse JSON backup file.');
    }
  };

  const confirmJsonRestore = async () => {
    if (!restoreUpload) return;
    try {
      await apiRequest('/backup/restore', { method: 'POST', body: restoreUpload.payload });
      setRestoreUpload(null);
      notify('success', 'Company restored cleanly from uploaded JSON snapshot.');
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'JSON restore failed');
    }
  };

  const archiveCompany = async () => {
    try {
      const res = await apiRequest<{ session: NexusSessionContext }>(`/companies/${company.company_id}/archive`, { method: 'POST' });
      onCompanyCreated(res.session);
      notify('info', `Archived ${company.display_name}. Data preserved safely.`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Archive failed');
    }
  };

  const attemptHardDelete = async () => {
    try {
      const res = await apiRequest<{ session: NexusSessionContext }>(`/companies/${company.company_id}`, { method: 'DELETE' });
      onCompanyCreated(res.session);
      notify('success', 'Unused empty company deleted.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Hard delete blocked');
    }
  };

  const fieldCls = 'w-full h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]';
  const labelCls = 'block text-[11px] text-[#9aa5b4] mb-1';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#262d38] pb-3">
        <div>
          <h1 className="text-lg font-semibold text-[#e6edf3]">System & Company Settings</h1>
          <p className="text-xs text-[#9aa5b4]">
            Scoped strictly to {company.display_name} ({company.company_short_code}) · Role: <span className="font-mono text-[#e6edf3]">{company.role}</span>
          </p>
        </div>
        <div className="flex flex-wrap bg-[#151921] border border-[#262d38] rounded p-0.5 text-xs">
          {(
            [
              ['general', 'General & Theme'],
              ['lots', 'Lot & Production'],
              ['packing', 'Packing & Alteration'],
              ['holds', 'Pay & Hold Rules'],
              ['users', 'Users & Roles'],
              ['backups', 'Backups & Audit'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`px-3 py-1.5 rounded whitespace-nowrap ${tab === id ? 'bg-[#262d38] text-white' : 'text-[#9aa5b4]'}`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {hasUnsavedChanges && (
        <div className="px-4 py-2.5 bg-amber-500/10 border border-amber-500/30 rounded-md flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-amber-300 font-medium">You have unsaved settings changes. Save on the active tab or discard to reload server defaults.</span>
          <button
            type="button"
            onClick={() => {
              setHasUnsavedChanges(false);
              void load();
              notify('info', 'Reverted unsaved settings changes.');
            }}
            className="h-7 px-2.5 text-[11px] font-medium text-[#e6edf3] bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded"
          >
            Discard Changes
          </button>
        </div>
      )}

      {/* TAB 1: GENERAL & APPEARANCE */}
      {tab === 'general' && (
        <div className="space-y-4">
          <div className="p-5 bg-[#151921] border border-[#262d38] rounded-md space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-medium text-[#e6edf3]">Appearance Theme</h2>
                <p className="text-[11px] text-[#9aa5b4]">Active display mode: <strong className="uppercase">{effectiveTheme}</strong></p>
              </div>
              <div className="flex bg-[#0e1116] border border-[#262d38] rounded p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setThemeMode('dark')}
                  className={`px-3 py-1.5 rounded flex items-center gap-1.5 ${themeMode === 'dark' ? 'bg-[#262d38] text-white' : 'text-[#9aa5b4]'}`}
                >
                  <Moon className="w-3.5 h-3.5" />
                  <span>Dark</span>
                </button>
                <button
                  type="button"
                  onClick={() => setThemeMode('light')}
                  className={`px-3 py-1.5 rounded flex items-center gap-1.5 ${themeMode === 'light' ? 'bg-[#262d38] text-white' : 'text-[#9aa5b4]'}`}
                >
                  <Sun className="w-3.5 h-3.5" />
                  <span>Light</span>
                </button>
                <button
                  type="button"
                  onClick={() => setThemeMode('system')}
                  className={`px-3 py-1.5 rounded flex items-center gap-1.5 ${themeMode === 'system' ? 'bg-[#262d38] text-white' : 'text-[#9aa5b4]'}`}
                >
                  <Monitor className="w-3.5 h-3.5" />
                  <span>System</span>
                </button>
              </div>
            </div>
          </div>

          <div className="p-5 bg-[#151921] border border-[#262d38] rounded-md space-y-4">
            <h2 className="text-sm font-medium text-[#e6edf3]">Company Identity & Display Format</h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className={labelCls}>Legal Name</label>
                <input
                  className={fieldCls}
                  disabled={!isAdmin}
                  value={profile.legal_name}
                  onChange={(e) => {
                    setProfile({ ...profile, legal_name: e.target.value });
                    setHasUnsavedChanges(true);
                  }}
                />
              </div>
              <div>
                <label className={labelCls}>Display Name</label>
                <input
                  className={fieldCls}
                  disabled={!isAdmin}
                  value={profile.display_name}
                  onChange={(e) => {
                    setProfile({ ...profile, display_name: e.target.value });
                    setHasUnsavedChanges(true);
                  }}
                />
              </div>
              <div>
                <label className={labelCls}>Phone</label>
                <input
                  className={fieldCls}
                  disabled={!isAdmin}
                  value={profile.phone}
                  onChange={(e) => {
                    setProfile({ ...profile, phone: e.target.value });
                    setHasUnsavedChanges(true);
                  }}
                />
              </div>
              <div>
                <label className={labelCls}>City</label>
                <input
                  className={fieldCls}
                  disabled={!isAdmin}
                  value={profile.city}
                  onChange={(e) => {
                    setProfile({ ...profile, city: e.target.value });
                    setHasUnsavedChanges(true);
                  }}
                />
              </div>
              <div>
                <label className={labelCls}>State</label>
                <input
                  className={fieldCls}
                  disabled={!isAdmin}
                  value={profile.state}
                  onChange={(e) => {
                    setProfile({ ...profile, state: e.target.value });
                    setHasUnsavedChanges(true);
                  }}
                />
              </div>
              <div>
                <label className={labelCls}>Email</label>
                <input
                  className={fieldCls}
                  disabled={!isAdmin}
                  value={profile.email}
                  onChange={(e) => {
                    setProfile({ ...profile, email: e.target.value });
                    setHasUnsavedChanges(true);
                  }}
                />
              </div>
              <div>
                <label className={labelCls}>Base Currency</label>
                <select className={fieldCls} disabled={!isAdmin} value={cfg.base_currency} onChange={(e) => setCfg({ ...cfg, base_currency: e.target.value })}>
                  <option value="INR">INR (₹)</option>
                  <option value="USD">USD ($)</option>
                </select>
              </div>
              <div>
                <label className={labelCls}>Decimal Precision</label>
                <select
                  className={fieldCls}
                  disabled={!isAdmin}
                  value={cfg.decimal_precision}
                  onChange={(e) => setCfg({ ...cfg, decimal_precision: Number(e.target.value) })}
                >
                  <option value={0}>0 decimals</option>
                  <option value={2}>2 decimals</option>
                </select>
              </div>
              <div>
                <label className={labelCls}>Date Format</label>
                <select className={fieldCls} disabled={!isAdmin} value={cfg.date_format} onChange={(e) => setCfg({ ...cfg, date_format: e.target.value })}>
                  <option value="DD-MMM-YYYY">DD-MMM-YYYY</option>
                  <option value="DD/MM/YYYY">DD/MM/YYYY</option>
                  <option value="YYYY-MM-DD">YYYY-MM-DD</option>
                </select>
              </div>
            </div>
            <button
              type="button"
              disabled={!isAdmin}
              onClick={() => void saveGeneralAndProfile()}
              className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
            >
              Save General Settings
            </button>
          </div>
        </div>
      )}

      {/* TAB 2: LOT & PRODUCTION RULES */}
      {tab === 'lots' && (
        <div className="p-5 bg-[#151921] border border-[#262d38] rounded-md space-y-4 text-xs">
          <h2 className="text-sm font-medium text-[#e6edf3]">Lot Numbering & Cutter Range Rules</h2>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className={labelCls}>Lot Prefix</label>
              <input
                className={`${fieldCls} font-mono uppercase`}
                disabled={!isAdmin}
                value={cfg.lot_prefix}
                onChange={(e) => setCfg({ ...cfg, lot_prefix: e.target.value.toUpperCase() })}
              />
            </div>
            <div>
              <label className={labelCls}>Next Sequence Number</label>
              <CalcNumberInput
                integerOnly
                min={1}
                disabled={!isAdmin}
                value={cfg.next_lot_seq}
                onChange={(v) => setCfg({ ...cfg, next_lot_seq: v })}
              />
            </div>
            <div>
              <label className={labelCls}>Cutter Lot Range Policy</label>
              <select className={fieldCls} disabled={!isAdmin} value={cfg.cutter_range_mode} onChange={(e) => setCfg({ ...cfg, cutter_range_mode: e.target.value })}>
                <option value="WARN">WARN — Warn on range mismatch (Allow override)</option>
                <option value="STRICT">STRICT — Block mismatched Cutter assignment</option>
              </select>
            </div>
          </div>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              disabled={!isAdmin}
              checked={cfg.require_stage_confirmation}
              onChange={(e) => setCfg({ ...cfg, require_stage_confirmation: e.target.checked })}
            />
            <span>Require live Wage & Hold preview check during production floor stage confirmation</span>
          </label>
          <button
            type="button"
            disabled={!isAdmin}
            onClick={() => void saveSettings('Lot & Production settings saved.')}
            className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
          >
            Save Lot Rules
          </button>
        </div>
      )}

      {/* TAB 3: PACKING, ALTERATION & DEFECTS */}
      {tab === 'packing' && (
        <div className="p-5 bg-[#151921] border border-[#262d38] rounded-md space-y-4 text-xs">
          <h2 className="text-sm font-medium text-[#e6edf3]">Packing 3-Way Split & Stitching Alteration Policies</h2>
          <div className="space-y-3">
            <label className="flex items-start gap-3 p-3.5 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer">
              <input
                type="checkbox"
                className="mt-0.5"
                disabled={!isAdmin}
                checked={cfg.packing_split_strict}
                onChange={(e) => setCfg({ ...cfg, packing_split_strict: e.target.checked })}
              />
              <div>
                <div className="font-semibold text-[#e6edf3]">Strict 3-Way Inspection Split Balance</div>
                <p className="mt-0.5 text-[#9aa5b4]">Enforce Accepted + Alteration + Defective === Assigned Quantity on every Packing entry.</p>
              </div>
            </label>
            <label className="flex items-start gap-3 p-3.5 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer">
              <input
                type="checkbox"
                className="mt-0.5"
                disabled={!isAdmin}
                checked={cfg.partial_return_enabled}
                onChange={(e) => setCfg({ ...cfg, partial_return_enabled: e.target.checked })}
              />
              <div>
                <div className="font-semibold text-[#e6edf3]">Allow Partial Alteration Returns (Proportional Hold Release)</div>
                <p className="mt-0.5 text-[#9aa5b4]">Allow eligible Stitching workers to return partial batches and unlock proportional linked Stitcher holds.</p>
              </div>
            </label>
            <label className="flex items-start gap-3 p-3.5 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer">
              <input
                type="checkbox"
                className="mt-0.5"
                disabled={!isAdmin}
                checked={cfg.reinspection_required}
                onChange={(e) => setCfg({ ...cfg, reinspection_required: e.target.checked })}
              />
              <div>
                <div className="font-semibold text-[#e6edf3]">Require Packer Re-Inspection Sign-Off</div>
                <p className="mt-0.5 text-[#9aa5b4]">Require secondary confirmation before altered pieces return to final packed count.</p>
              </div>
            </label>
          </div>
          <button
            type="button"
            disabled={!isAdmin}
            onClick={() => void saveSettings('Packing & Alteration settings saved.')}
            className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
          >
            Save Packing Policies
          </button>
        </div>
      )}

      {/* TAB 4: WORKER PAY & HOLD RULES */}
      {tab === 'holds' && (
        <div className="space-y-4">
          <div className="p-5 bg-[#151921] border border-[#262d38] rounded-md space-y-4 text-xs">
            <h2 className="text-sm font-medium text-[#e6edf3]">Independent Worker Hold & Payroll Controls</h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="flex items-start gap-3 p-4 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={cfg.per_piece_hold_enabled}
                  disabled={!isAdmin}
                  onChange={(e) => {
                    setCfg({ ...cfg, per_piece_hold_enabled: e.target.checked });
                    setHasUnsavedChanges(true);
                  }}
                />
                <div>
                  <div className="font-semibold text-[#e6edf3]">HOLD WORKER EARNINGS PER PIECE</div>
                  <p className="mt-1 text-[#9aa5b4] leading-relaxed">
                    Holds Stitcher earnings tied to unresolved Packer physical pieces. Never creates physical piece balances for Stitchers.
                  </p>
                </div>
              </label>

              <label className="flex items-start gap-3 p-4 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={cfg.per_lot_hold_enabled}
                  disabled={!isAdmin}
                  onChange={(e) => {
                    setCfg({ ...cfg, per_lot_hold_enabled: e.target.checked });
                    setHasUnsavedChanges(true);
                  }}
                />
                <div>
                  <div className="font-semibold text-[#e6edf3]">HOLD WORKER EARNINGS UNTIL LOT COMPLETION</div>
                  <p className="mt-1 text-[#9aa5b4] leading-relaxed">
                    Holds unpaid Lot earnings until completion gates pass. Combined holds take MAX(per-piece, per-lot) — never double-counted.
                  </p>
                </div>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2">
              <div>
                <label className={labelCls}>Max Advance Recovery Cap (% per settlement)</label>
                <CalcNumberInput
                  min={0}
                  max={100}
                  integerOnly
                  disabled={!isAdmin}
                  value={cfg.max_advance_recovery_pct}
                  onChange={(v) => setCfg({ ...cfg, max_advance_recovery_pct: v })}
                />
              </div>
              <div className="flex items-center pt-4">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={cfg.allow_partial_payments}
                    onChange={(e) => setCfg({ ...cfg, allow_partial_payments: e.target.checked })}
                  />
                  <span>Allow partial payroll settlements</span>
                </label>
              </div>
              <div className="flex items-center pt-4">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={cfg.reevaluate_open_lots}
                    onChange={(e) => setCfg({ ...cfg, reevaluate_open_lots: e.target.checked })}
                  />
                  <span>Re-evaluate open Lots immediately on save</span>
                </label>
              </div>
            </div>

            {/* Dynamic Payment Modes */}
            <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-2">
              <div className="text-[11px] font-medium text-[#e6edf3]">Configured Payment Modes</div>
              <div className="flex flex-wrap gap-2 items-center">
                {cfg.payment_modes.map((m) => (
                  <span key={m} className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-[#151921] border border-[#262d38] rounded font-mono text-[11px]">
                    <span>{m}</span>
                    {isAdmin && cfg.payment_modes.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Remove mode ${m}`}
                        onClick={() => setCfg({ ...cfg, payment_modes: cfg.payment_modes.filter((x) => x !== m) })}
                        className="text-[#9aa5b4] hover:text-red-300"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </span>
                ))}
                {isAdmin && (
                  <div className="flex items-center gap-1.5">
                    <input
                      className="h-7 px-2 bg-[#151921] border border-[#262d38] rounded text-xs w-28"
                      placeholder="Add mode..."
                      value={newPaymentMode}
                      onChange={(e) => setNewPaymentMode(e.target.value)}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const t = newPaymentMode.trim();
                        if (!t || cfg.payment_modes.includes(t)) return;
                        setCfg({ ...cfg, payment_modes: [...cfg.payment_modes, t] });
                        setNewPaymentMode('');
                      }}
                      className="h-7 px-2 bg-[#1b2029] border border-[#262d38] rounded inline-flex items-center gap-1"
                    >
                      <Plus className="w-3 h-3" /> Add
                    </button>
                  </div>
                )}
              </div>
            </div>

            <button
              type="button"
              disabled={!isAdmin}
              onClick={() => void saveSettings('Worker Pay & Hold policies saved.')}
              className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
            >
              Save Pay & Hold Settings
            </button>
          </div>

          {/* Scope Overrides + Live Hold Rule Simulator */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="p-5 bg-[#151921] border border-[#262d38] rounded-md space-y-3 text-xs">
              <h3 className="text-sm font-medium text-[#e6edf3]">Scope Overrides (Worker → Product → Stage → Category)</h3>
              {isAdmin && (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className={labelCls}>Scope Type</label>
                    <select
                      className={fieldCls}
                      value={newOverride.scope_type}
                      onChange={(e) => setNewOverride({ ...newOverride, scope_type: e.target.value, scope_id: '', scope_label: '' })}
                    >
                      <option value="PRODUCT">Product</option>
                      <option value="STAGE">Stage</option>
                      <option value="CATEGORY">Worker Category</option>
                      <option value="WORKER">Worker</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>Target</label>
                    {newOverride.scope_type === 'PRODUCT' ? (
                      <select
                        className={fieldCls}
                        value={newOverride.scope_id}
                        onChange={(e) => {
                          const p = products.find((x) => x.product_id === e.target.value);
                          setNewOverride({ ...newOverride, scope_id: e.target.value, scope_label: p?.name ?? e.target.value });
                        }}
                      >
                        <option value="">Select Product...</option>
                        {products.map((p) => (
                          <option key={p.product_id} value={p.product_id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    ) : newOverride.scope_type === 'WORKER' ? (
                      <select
                        className={fieldCls}
                        value={newOverride.scope_id}
                        onChange={(e) => {
                          const w = workers.find((x) => x.worker_id === e.target.value);
                          setNewOverride({ ...newOverride, scope_id: e.target.value, scope_label: w?.name ?? e.target.value });
                        }}
                      >
                        <option value="">Select Worker...</option>
                        {workers.map((w) => (
                          <option key={w.worker_id} value={w.worker_id}>
                            {w.name}
                          </option>
                        ))}
                      </select>
                    ) : newOverride.scope_type === 'STAGE' ? (
                      <select
                        className={fieldCls}
                        value={newOverride.scope_id}
                        onChange={(e) => setNewOverride({ ...newOverride, scope_id: e.target.value, scope_label: stageLabel(e.target.value) })}
                      >
                        <option value="">Select Stage...</option>
                        {(['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as const).map((st) => (
                          <option key={st} value={st}>
                            {stageLabel(st)}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <select
                        className={fieldCls}
                        value={newOverride.scope_id}
                        onChange={(e) => setNewOverride({ ...newOverride, scope_id: e.target.value, scope_label: categoryLabel(e.target.value) })}
                      >
                        <option value="">Select Category...</option>
                        {(['CUTTER', 'PRINTING_WORKER', 'STITCHER', 'PACKER'] as const).map((ct) => (
                          <option key={ct} value={ct}>
                            {categoryLabel(ct)}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div>
                    <label className={labelCls}>Per-Piece Hold</label>
                    <select className={fieldCls} value={newOverride.per_piece} onChange={(e) => setNewOverride({ ...newOverride, per_piece: e.target.value })}>
                      <option value="INHERIT">Inherit</option>
                      <option value="ON">ON</option>
                      <option value="OFF">OFF</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>Per-Lot Hold</label>
                    <select className={fieldCls} value={newOverride.per_lot} onChange={(e) => setNewOverride({ ...newOverride, per_lot: e.target.value })}>
                      <option value="INHERIT">Inherit</option>
                      <option value="ON">ON</option>
                      <option value="OFF">OFF</option>
                    </select>
                  </div>
                  <div className="col-span-2">
                    <button type="button" onClick={() => void addHoldOverride()} className="h-9 px-3 text-xs bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded">
                      Save Override
                    </button>
                  </div>
                </div>
              )}
              <div className="divide-y divide-[#262d38] border border-[#262d38] rounded text-xs">
                {overrides.map((o) => {
                  const isEditing = editingOverride?.override_id === o.override_id;
                  return (
                    <div key={o.override_id} className="px-3 py-2 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate">
                          <span className="font-mono text-[#9aa5b4]">{o.scope_type}</span> · {o.scope_label}
                        </span>
                        <span className="flex items-center gap-2 shrink-0 font-mono text-[11px] text-[#c9d1d9]">
                          <span>
                            PP:{o.per_piece_hold_enabled === null ? 'Inh' : o.per_piece_hold_enabled ? 'ON' : 'OFF'} · PL:
                            {o.per_lot_hold_enabled === null ? 'Inh' : o.per_lot_hold_enabled ? 'ON' : 'OFF'}
                          </span>
                          {isAdmin && !isEditing && (
                            <>
                              <button
                                type="button"
                                onClick={() =>
                                  setEditingOverride({
                                    override_id: o.override_id,
                                    scope_label: o.scope_label,
                                    per_piece: o.per_piece_hold_enabled === null ? 'INHERIT' : o.per_piece_hold_enabled ? 'ON' : 'OFF',
                                    per_lot: o.per_lot_hold_enabled === null ? 'INHERIT' : o.per_lot_hold_enabled ? 'ON' : 'OFF',
                                  })
                                }
                                className="text-[#93c5fd] hover:underline"
                              >
                                Edit
                              </button>
                              <button type="button" onClick={() => void deleteOverride(o.override_id)} className="text-red-300 hover:underline">
                                Del
                              </button>
                            </>
                          )}
                        </span>
                      </div>
                      {isEditing && editingOverride && (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <select
                            className="h-7 px-2 bg-[#0e1116] border border-[#262d38] rounded text-[11px]"
                            value={editingOverride.per_piece}
                            onChange={(e) => setEditingOverride({ ...editingOverride, per_piece: e.target.value })}
                          >
                            <option value="INHERIT">PP: Inherit</option>
                            <option value="ON">PP: ON</option>
                            <option value="OFF">PP: OFF</option>
                          </select>
                          <select
                            className="h-7 px-2 bg-[#0e1116] border border-[#262d38] rounded text-[11px]"
                            value={editingOverride.per_lot}
                            onChange={(e) => setEditingOverride({ ...editingOverride, per_lot: e.target.value })}
                          >
                            <option value="INHERIT">PL: Inherit</option>
                            <option value="ON">PL: ON</option>
                            <option value="OFF">PL: OFF</option>
                          </select>
                          <button type="button" onClick={() => void saveOverrideEdit()} className="h-7 px-2.5 bg-[#2563eb] text-white rounded text-[11px]">
                            Save
                          </button>
                          <button type="button" onClick={() => setEditingOverride(null)} className="h-7 px-2 bg-[#1b2029] border border-[#262d38] rounded text-[11px]">
                            Cancel
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
                {overrides.length === 0 && <div className="px-4 py-4 text-center text-[#9aa5b4]">No overrides configured — company defaults apply.</div>}
              </div>
            </div>

            {/* Live Hold Rule Simulator */}
            <div className="p-5 bg-[#151921] border border-[#262d38] rounded-md space-y-3 text-xs">
              <h3 className="text-sm font-medium text-[#e6edf3]">Live Hold Rule Simulator</h3>
              <p className="text-[11px] text-[#9aa5b4]">Test exact precedence resolution before starting production.</p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={labelCls}>Stage</label>
                  <select className={fieldCls} value={simInput.stage} onChange={(e) => setSimInput({ ...simInput, stage: e.target.value as ProductionStage })}>
                    {(['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as const).map((s) => (
                      <option key={s} value={s}>
                        {stageLabel(s)}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Worker Category</label>
                  <select
                    className={fieldCls}
                    value={simInput.worker_category}
                    onChange={(e) => setSimInput({ ...simInput, worker_category: e.target.value as WorkerCategory })}
                  >
                    {(['CUTTER', 'PRINTING_WORKER', 'STITCHER', 'PACKER'] as const).map((c) => (
                      <option key={c} value={c}>
                        {categoryLabel(c)}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Product (optional)</label>
                  <select className={fieldCls} value={simInput.product_id} onChange={(e) => setSimInput({ ...simInput, product_id: e.target.value })}>
                    <option value="">Any Product</option>
                    {products.map((p) => (
                      <option key={p.product_id} value={p.product_id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Worker (optional)</label>
                  <select className={fieldCls} value={simInput.worker_id} onChange={(e) => setSimInput({ ...simInput, worker_id: e.target.value })}>
                    <option value="">Any Worker</option>
                    {workers.map((w) => (
                      <option key={w.worker_id} value={w.worker_id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {simResult && (
                <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-1">
                  <div className="flex justify-between">
                    <span className="text-[#9aa5b4]">Resolved Per-Piece Hold</span>
                    <span className={`font-mono font-semibold ${simResult.perPieceHoldEnabled ? 'text-amber-300' : 'text-emerald-300'}`}>
                      {simResult.perPieceHoldEnabled ? 'ENABLED' : 'DISABLED'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-[#9aa5b4]">Resolved Per-Lot Hold</span>
                    <span className={`font-mono font-semibold ${simResult.perLotHoldEnabled ? 'text-amber-300' : 'text-emerald-300'}`}>
                      {simResult.perLotHoldEnabled ? 'ENABLED' : 'DISABLED'}
                    </span>
                  </div>
                  <div className="flex justify-between pt-1 border-t border-[#262d38] text-[11px]">
                    <span className="text-[#9aa5b4]">Precedence Match</span>
                    <span className="font-mono text-[#93c5fd]">{simResult.matchedScope}</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 5: USERS & ROLES */}
      {tab === 'users' && (
        <div className="space-y-4">
          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-4 py-2.5">User</th>
                  <th className="text-left font-medium px-4 py-2.5">Role in {company.display_name}</th>
                  <th className="text-left font-medium px-4 py-2.5">Status</th>
                  <th className="text-left font-medium px-4 py-2.5">Added</th>
                  <th className="text-right font-medium px-4 py-2.5">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38]">
                {members.map((m) => (
                  <tr key={m.membership_id}>
                    <td className="px-4 py-3">
                      <div className="font-medium text-[#e6edf3]">
                        {m.full_name} {m.is_owner && <span className="text-[10px] font-mono text-[#93c5fd]">· OWNER</span>}
                      </div>
                      <div className="text-[11px] font-mono text-[#9aa5b4]">@{m.username}</div>
                    </td>
                    <td className="px-4 py-3 font-mono">{m.role}</td>
                    <td className="px-4 py-3 text-emerald-300">{m.membership_status}</td>
                    <td className="px-4 py-3 font-mono text-[#9aa5b4]">{formatDate(m.created_at)}</td>
                    <td className="px-4 py-3 text-right">
                      {isAdmin && !m.is_owner ? (
                        <button
                          type="button"
                          onClick={async () => {
                            await apiRequest(`/company/members/${m.global_user_id}`, { method: 'DELETE' });
                            notify('info', `Removed ${m.username} membership. Global Nexus identity preserved.`);
                            await load();
                          }}
                          className="text-[11px] text-red-300 hover:underline"
                        >
                          Remove Membership
                        </button>
                      ) : (
                        <span className="text-[11px] text-[#6b7685]">{m.is_owner ? 'Protected' : '—'}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {isAdmin && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-3">
                <h3 className="text-sm font-medium">Add Existing Nexus Identity</h3>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={labelCls}>Global User</label>
                    <select className={fieldCls} value={addExisting.global_user_id} onChange={(e) => setAddExisting({ ...addExisting, global_user_id: e.target.value })}>
                      {globalUsers.map((u) => (
                        <option key={u.global_user_id} value={u.global_user_id}>
                          {u.full_name} (@{u.username})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>Company Role</label>
                    <select className={fieldCls} value={addExisting.role} onChange={(e) => setAddExisting({ ...addExisting, role: e.target.value as 'ADMIN' | 'STAFF' })}>
                      <option value="STAFF">STAFF</option>
                      <option value="ADMIN">ADMIN</option>
                    </select>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await apiRequest('/company/members/add-existing', { method: 'POST', body: addExisting });
                      notify('success', 'Company membership added using existing global identity.');
                      await load();
                    } catch (err) {
                      notify('error', err instanceof Error ? err.message : 'Failed');
                    }
                  }}
                  className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] rounded"
                >
                  Grant Access
                </button>
              </div>

              <div className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-3">
                <h3 className="text-sm font-medium">Register New Global Identity & Assign</h3>
                <div className="grid grid-cols-3 gap-2">
                  <input className={fieldCls} placeholder="username" value={newUser.username} onChange={(e) => setNewUser({ ...newUser, username: e.target.value })} />
                  <input className={fieldCls} placeholder="Full Name" value={newUser.full_name} onChange={(e) => setNewUser({ ...newUser, full_name: e.target.value })} />
                  <select className={fieldCls} value={newUser.role} onChange={(e) => setNewUser({ ...newUser, role: e.target.value as 'ADMIN' | 'STAFF' })}>
                    <option value="STAFF">STAFF</option>
                    <option value="ADMIN">ADMIN</option>
                  </select>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await apiRequest('/company/members/create-user', { method: 'POST', body: newUser });
                      notify('success', 'Created single global identity and company membership.');
                      setNewUser({ username: '', full_name: '', email: '', role: 'STAFF' });
                      await load();
                    } catch (err) {
                      notify('error', err instanceof Error ? err.message : 'Failed');
                    }
                  }}
                  className="px-4 py-2 text-xs bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded"
                >
                  Create & Assign
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 6: BACKUPS, AUDIT & LIFECYCLE */}
      {tab === 'backups' && (
        <div className="space-y-4">
          <div className="p-4 bg-[#151921] border border-[#262d38] rounded-md flex flex-wrap items-end gap-3">
            <div className="flex-1 min-w-[200px]">
              <label className={labelCls}>Optional Encryption Passphrase (AES-256-GCM)</label>
              <input
                type="password"
                className={fieldCls}
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                placeholder="Leave blank for checksummed JSON archive"
              />
            </div>
            <button type="button" disabled={!isAdmin} onClick={() => void createCompanyBackup()} className="h-9 px-4 text-xs font-medium text-white bg-[#2563eb] disabled:opacity-50 rounded">
              Backup {company.company_short_code}
            </button>
            <button
              type="button"
              onClick={() => void apiDownloadFile('/backup/export', `nexus-backup-${company.company_short_code.toLowerCase()}.json`)}
              className="h-9 px-3.5 text-xs bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded inline-flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export Company JSON</span>
            </button>
            {isAdmin && (
              <label className="h-9 px-3.5 text-xs bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded inline-flex items-center gap-1.5 cursor-pointer">
                <Upload className="w-3.5 h-3.5" />
                <span>Restore JSON File</span>
                <input type="file" accept="application/json,.json" className="hidden" onChange={(e) => void handleJsonBackupFile(e)} />
              </label>
            )}
            {session.user.is_installation_owner === 1 && (
              <button type="button" onClick={() => void createFullBackup()} className="h-9 px-4 text-xs bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded">
                Full Installation Backup
              </button>
            )}
          </div>

          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
            <div className="px-4 py-2.5 border-b border-[#262d38] text-xs font-medium">
              Company Backup Registry ({company.display_name}) {allBackups.length > companyBackups.length ? `· Installation total: ${allBackups.length}` : ''}
            </div>
            <table className="w-full text-xs">
              <tbody className="divide-y divide-[#262d38]">
                {companyBackups.map((b) => (
                  <tr key={b.backup_id}>
                    <td className="px-4 py-2.5 font-mono">{b.filename}</td>
                    <td className="px-4 py-2.5 text-[#9aa5b4]">{b.encrypted ? 'AES-256-GCM' : 'SHA-256'}</td>
                    <td className="px-4 py-2.5 font-mono text-emerald-300">{b.status}</td>
                    <td className="px-4 py-2.5 font-mono text-[#9aa5b4]">{formatDate(b.created_at)}</td>
                    <td className="px-4 py-2.5 text-right">
                      {isAdmin && (
                        <button type="button" onClick={() => void restoreBackup(b.backup_id)} className="text-[11px] text-[#60a5fa] hover:underline">
                          Restore Safely
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {companyBackups.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-4 py-6 text-center text-[#9aa5b4]">
                      No backups created yet for this company.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <input
                type="search"
                value={auditQuery}
                onChange={(e) => setAuditQuery(e.target.value)}
                placeholder="Filter audit actions, entities, or security events..."
                aria-label="Filter audit logs"
                className="w-full sm:w-80 h-8 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] placeholder-[#6b7685] focus:outline-none focus:border-[#3b82f6]"
              />
              {auditQuery && (
                <button
                  type="button"
                  onClick={() => setAuditQuery('')}
                  className="text-xs text-[#93c5fd] hover:underline"
                >
                  Clear filter
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-hidden">
                <div className="px-4 py-2.5 border-b border-[#262d38] text-xs font-medium">Company Audit Log</div>
                <div className="max-h-72 overflow-y-auto divide-y divide-[#262d38] text-xs">
                  {auditRows
                    .filter((a) => {
                      const q = auditQuery.trim().toLowerCase();
                      if (!q) return true;
                      return `${a.action ?? ''} ${a.entity_type ?? ''} ${a.entity_id ?? ''}`.toLowerCase().includes(q);
                    })
                    .map((a) => (
                      <div key={String(a.audit_id)} className="px-4 py-2.5 perf-row">
                        <div className="flex justify-between gap-2">
                          <span className="font-mono text-[#e6edf3]">{String(a.action)}</span>
                          <span className="text-[11px] text-[#6b7685] font-mono">{formatDate(String(a.created_at))}</span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-[#9aa5b4]">
                          {String(a.entity_type)} · {String(a.entity_id)}
                        </div>
                      </div>
                    ))}
                  {auditRows.length === 0 && (
                    <div className="px-4 py-6 text-center text-[#9aa5b4]">No audit entries recorded yet.</div>
                  )}
                </div>
              </div>

              <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-hidden">
                <div className="px-4 py-2.5 border-b border-[#262d38] text-xs font-medium">Installation Security Events</div>
                <div className="max-h-72 overflow-y-auto divide-y divide-[#262d38] text-xs">
                  {securityEvents
                    .filter((e) => {
                      const q = auditQuery.trim().toLowerCase();
                      if (!q) return true;
                      return `${e.event_type ?? ''} ${e.outcome ?? ''} ${e.message ?? ''}`.toLowerCase().includes(q);
                    })
                    .map((e) => (
                      <div key={String(e.event_id)} className="px-4 py-2.5 perf-row">
                        <div className="flex justify-between gap-2">
                          <span className="font-mono text-[#e6edf3]">{String(e.event_type)}</span>
                          <span className={`font-mono text-[11px] ${e.outcome === 'DENIED' ? 'text-red-300' : 'text-[#9aa5b4]'}`}>{String(e.outcome)}</span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-[#9aa5b4]">{String(e.message)}</div>
                      </div>
                    ))}
                  {securityEvents.length === 0 && (
                    <div className="px-4 py-6 text-center text-[#9aa5b4]">No security events recorded yet.</div>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-3 text-xs">
            <h3 className="text-sm font-medium text-[#e6edf3]">Company Lifecycle Management</h3>
            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                disabled={!isAdmin || company.is_default === 1}
                onClick={() => void archiveCompany()}
                className="px-4 py-2 bg-amber-600/20 text-amber-200 border border-amber-500/30 hover:bg-amber-600/30 disabled:opacity-40 rounded"
              >
                Archive {company.display_name}
              </button>
              <button
                type="button"
                disabled={!isAdmin}
                onClick={() => void attemptHardDelete()}
                className="px-4 py-2 bg-red-600/15 text-red-200 border border-red-500/30 hover:bg-red-600/25 disabled:opacity-40 rounded"
              >
                Attempt Guarded Delete
              </button>
              {session.archived_companies.length > 0 && (
                <button type="button" onClick={() => setArchivedModalOpen(true)} className="px-4 py-2 bg-[#1b2029] border border-[#262d38] rounded">
                  View Archived ({session.archived_companies.length})
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <Modal
        open={Boolean(restoreUpload)}
        onClose={() => setRestoreUpload(null)}
        title="Confirm JSON Company Restore"
        subtitle={restoreUpload ? `File: ${restoreUpload.filename} · Target: ${company.display_name}` : ''}
        maxWidth="max-w-md"
      >
        {restoreUpload && (
          <div className="space-y-4 text-xs">
            <p className="text-[#9aa5b4]">
              This will replace existing masters, lots, and worker pay records in <strong>{company.display_name}</strong> with the uploaded snapshot:
            </p>
            <div className="grid grid-cols-2 gap-2 p-3 bg-[#0e1116] border border-[#262d38] rounded font-mono">
              {Object.entries(restoreUpload.counts).map(([k, v]) => (
                <div key={k} className="flex justify-between">
                  <span className="text-[#9aa5b4]">{k}</span>
                  <span className="text-[#e6edf3]">{v}</span>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setRestoreUpload(null)} className="px-3.5 py-2 bg-[#1b2029] border border-[#262d38] rounded">
                Cancel
              </button>
              <button type="button" onClick={() => void confirmJsonRestore()} className="px-4 py-2 bg-[#2563eb] text-white font-medium rounded">
                Confirm & Restore
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
