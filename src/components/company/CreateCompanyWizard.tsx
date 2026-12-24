import React, { useEffect, useState } from 'react';
import { Modal } from '../ui/Modal';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest } from '../../lib/api';
import { suggestCompanyShortCode } from '../../lib/smartErp';
import { isValidShortCode, normalizeShortCode } from '../../lib/validation';
import type { NexusSessionContext } from '../../types';

const STEPS = ['Company Basics', 'Worker Pay & Hold Defaults'];
const PAYMENT_MODES_ALL = ['Cash', 'Bank', 'UPI', 'Cheque'];

export function CreateCompanyWizard() {
  const { wizardOpen, setWizardOpen, session, onCompanyCreated, notify } = useNexusStore();
  const [step, setStep] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shortCodeTouched, setShortCodeTouched] = useState(false);

  const [form, setForm] = useState({
    legal_name: '',
    display_name: '',
    short_code: '',
    city: 'Surat',
    state: 'Gujarat',
    phone: '',
    base_currency: 'INR',
    lot_prefix: 'LOT',
    next_lot_seq: 1,
    master_setup_mode: 'FRESH' as 'FRESH' | 'COPY',
    copy_source_company_id: session?.active_company?.company_id || '',
    copy_modules: ['PRODUCTS', 'WORKERS'] as Array<'PRODUCTS' | 'WORKERS'>,
    per_piece_hold_enabled: true,
    per_lot_hold_enabled: false,
    allow_partial_payments: true,
    auto_advance_recovery: false,
    max_advance_recovery_pct: 50,
    payment_modes: ['Cash', 'Bank', 'UPI'],
  });

  useEffect(() => {
    if (session?.active_company?.company_id && !form.copy_source_company_id) {
      setForm((prev) => ({ ...prev, copy_source_company_id: session.active_company!.company_id }));
    }
  }, [session?.active_company?.company_id, form.copy_source_company_id]);

  if (!session) return null;

  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  const next = () => {
    setError(null);
    if (!form.legal_name.trim() || !form.display_name.trim()) {
      setError('Legal company name and display name are required.');
      return;
    }
    if (!isValidShortCode(form.short_code)) {
      setError('Company short code must be 2–12 alphanumeric characters.');
      return;
    }
    setStep(1);
  };

  const toggleMode = (mode: string) => {
    set(
      'payment_modes',
      form.payment_modes.includes(mode)
        ? form.payment_modes.length > 1
          ? form.payment_modes.filter((m) => m !== mode)
          : form.payment_modes
        : [...form.payment_modes, mode]
    );
  };

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const payload = {
        ...form,
        short_code: normalizeShortCode(form.short_code),
        copy_source_company_id:
          form.master_setup_mode === 'COPY' ? form.copy_source_company_id || session.active_company?.company_id : undefined,
      };
      const res = await apiRequest<{ session: NexusSessionContext }>('/companies', {
        method: 'POST',
        body: payload,
      });
      setStep(0);
      setForm((prev) => ({ ...prev, legal_name: '', display_name: '', short_code: '' }));
      onCompanyCreated(res.session);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Provisioning failed';
      setError(msg);
      notify('error', msg);
    } finally {
      setSubmitting(false);
    }
  };

  const fieldCls =
    'w-full h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] placeholder-[#6b7685] focus:outline-none focus:border-[#3b82f6]';
  const labelCls = 'block text-[11px] font-medium text-[#9aa5b4] mb-1';

  return (
    <Modal
      open={wizardOpen}
      onClose={() => setWizardOpen(false)}
      title="Create New Company (Lot & Worker Pay)"
      subtitle={`Reuses Nexus identity (${session.user.full_name}) and automatically assigns Company Admin & Owner.`}
      maxWidth="max-w-2xl"
    >
      <div className="flex items-center gap-2 pb-3 mb-4 border-b border-[#262d38]">
        {STEPS.map((label, idx) => (
          <button
            key={label}
            type="button"
            onClick={() => idx <= step && setStep(idx)}
            className={`px-3 py-1.5 text-xs rounded whitespace-nowrap transition-colors ${
              idx === step
                ? 'bg-[#2563eb] text-white font-medium'
                : idx < step
                ? 'bg-[#1b2029] text-[#e6edf3]'
                : 'text-[#6b7685]'
            }`}
          >
            {idx + 1}. {label}
          </button>
        ))}
      </div>

      {error && (
        <div className="mb-4 px-3 py-2 bg-red-500/10 border border-red-500/30 rounded text-xs text-red-200">
          {error}
        </div>
      )}

      {step === 0 ? (
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className={labelCls} htmlFor="cw-display">Display Name *</label>
              <input
                id="cw-display"
                className={fieldCls}
                value={form.display_name}
                onChange={(e) => {
                  const val = e.target.value;
                  setForm((prev) => ({
                    ...prev,
                    display_name: val,
                    legal_name: prev.legal_name ? prev.legal_name : val,
                    short_code: shortCodeTouched ? prev.short_code : suggestCompanyShortCode(val),
                  }));
                }}
                placeholder="e.g. Arya Garments"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="cw-legal">Legal Company Name *</label>
              <input
                id="cw-legal"
                className={fieldCls}
                value={form.legal_name}
                onChange={(e) => set('legal_name', e.target.value)}
                placeholder="e.g. Arya Garments Pvt. Ltd."
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="cw-code">Short Code *</label>
              <input
                id="cw-code"
                className={`${fieldCls} font-mono`}
                value={form.short_code}
                onChange={(e) => {
                  setShortCodeTouched(true);
                  set('short_code', normalizeShortCode(e.target.value));
                }}
                placeholder="e.g. ARYA"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="cw-phone">Phone</label>
              <input id="cw-phone" className={fieldCls} value={form.phone} onChange={(e) => set('phone', e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="cw-city">City</label>
              <input id="cw-city" className={fieldCls} value={form.city} onChange={(e) => set('city', e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="cw-state">State</label>
              <input id="cw-state" className={fieldCls} value={form.state} onChange={(e) => set('state', e.target.value)} />
            </div>
            <div>
              <label className={labelCls}>Base Currency</label>
              <select className={fieldCls} value={form.base_currency} onChange={(e) => set('base_currency', e.target.value)}>
                <option value="INR">INR — Indian Rupee</option>
                <option value="USD">USD — US Dollar</option>
                <option value="AED">AED — UAE Dirham</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className={labelCls}>Lot Prefix</label>
                <input className={`${fieldCls} font-mono`} value={form.lot_prefix} onChange={(e) => set('lot_prefix', e.target.value.toUpperCase())} />
              </div>
              <div>
                <label className={labelCls}>Starting Lot #</label>
                <input type="number" min={1} className={`${fieldCls} font-mono tabular-nums`} value={form.next_lot_seq} onChange={(e) => set('next_lot_seq', Math.max(1, Number(e.target.value) || 1))} />
              </div>
            </div>
          </div>

          <div className="pt-2 border-t border-[#262d38]">
            <label className={labelCls}>Master Setup</label>
            <div className="grid grid-cols-2 gap-3">
              {[
                ['FRESH', 'Start Fresh', 'Default Size Groups & Reason Masters, clean Production/Pay tables.'],
                ['COPY', 'Copy Masters', 'Copy Product Groups, Products, Rate Matrix & Workers (zero transactions).'],
              ].map(([val, title, desc]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => set('master_setup_mode', val as 'FRESH' | 'COPY')}
                  className={`p-3 text-left border rounded transition-colors ${
                    form.master_setup_mode === val
                      ? 'bg-[#2563eb]/10 border-[#3b82f6] text-[#e6edf3]'
                      : 'bg-[#0e1116] border-[#262d38] text-[#9aa5b4]'
                  }`}
                >
                  <div className="text-xs font-semibold text-[#e6edf3]">{title}</div>
                  <div className="mt-1 text-[11px] leading-snug">{desc}</div>
                </button>
              ))}
            </div>
            {form.master_setup_mode === 'COPY' && (
              <div className="mt-3 p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-2.5">
                <div>
                  <label className={labelCls}>Source Company</label>
                  <select className={fieldCls} value={form.copy_source_company_id} onChange={(e) => set('copy_source_company_id', e.target.value)}>
                    {session.authorized_companies.map((c) => (
                      <option key={c.company_id} value={c.company_id}>{c.display_name} ({c.company_short_code})</option>
                    ))}
                  </select>
                </div>
                <div className="flex gap-4 text-xs">
                  {(['PRODUCTS', 'WORKERS'] as const).map((m) => (
                    <label key={m} className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.copy_modules.includes(m)}
                        onChange={(e) =>
                          set(
                            'copy_modules',
                            e.target.checked ? [...form.copy_modules, m] : form.copy_modules.filter((x) => x !== m)
                          )
                        }
                      />
                      <span>{m === 'PRODUCTS' ? 'Products & Rate Matrix' : 'Workers & Cutter Ranges'}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="flex items-start gap-2.5 p-3 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={form.per_piece_hold_enabled} onChange={(e) => set('per_piece_hold_enabled', e.target.checked)} />
              <span>
                <span className="block font-medium text-[#e6edf3]">Per-Piece Hold Enabled</span>
                <span className="text-[11px] text-[#9aa5b4]">Hold Stitcher wages for unresolved alteration pieces held by Packers.</span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 p-3 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={form.per_lot_hold_enabled} onChange={(e) => set('per_lot_hold_enabled', e.target.checked)} />
              <span>
                <span className="block font-medium text-[#e6edf3]">Per-Lot Hold Enabled</span>
                <span className="text-[11px] text-[#9aa5b4]">Hold lot stage earnings until all mandatory completion gates pass.</span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 p-3 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={form.allow_partial_payments} onChange={(e) => set('allow_partial_payments', e.target.checked)} />
              <span>
                <span className="block font-medium text-[#e6edf3]">Allow Partial Worker Payments</span>
                <span className="text-[11px] text-[#9aa5b4]">Allow settling partial payable earnings in payroll runs.</span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 p-3 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={form.auto_advance_recovery} onChange={(e) => set('auto_advance_recovery', e.target.checked)} />
              <span>
                <span className="block font-medium text-[#e6edf3]">Auto Advance Recovery</span>
                <span className="text-[11px] text-[#9aa5b4]">Pre-fill advance deduction up to recovery cap on payout.</span>
              </span>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-start">
            <div>
              <label className={labelCls}>Max Advance Recovery Cap (%)</label>
              <input
                type="number"
                min={0}
                max={100}
                className={`${fieldCls} font-mono tabular-nums`}
                value={form.max_advance_recovery_pct}
                onChange={(e) => set('max_advance_recovery_pct', Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
              />
            </div>
            <div>
              <label className={labelCls}>Enabled Payment Modes</label>
              <div className="flex flex-wrap gap-3 pt-1">
                {PAYMENT_MODES_ALL.map((mode) => (
                  <label key={mode} className="flex items-center gap-1.5 cursor-pointer">
                    <input type="checkbox" checked={form.payment_modes.includes(mode)} onChange={() => toggleMode(mode)} />
                    <span>{mode}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>

          <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded flex items-center justify-between">
            <div>
              <p className="font-medium text-[#e6edf3]">{form.display_name || 'New Company'} ({normalizeShortCode(form.short_code) || '—'})</p>
              <p className="text-[11px] text-[#9aa5b4]">{form.city}, {form.state} · Prefix <span className="font-mono">{form.lot_prefix}-{String(form.next_lot_seq).padStart(3, '0')}</span></p>
            </div>
            <span className="font-mono text-[11px] text-[#93c5fd]">ADMIN · OWNER</span>
          </div>
        </div>
      )}

      <div className="mt-5 pt-4 border-t border-[#262d38] flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => (step === 0 ? setWizardOpen(false) : setStep(0))}
          className="px-4 py-2 text-xs text-[#c9d1d9] bg-[#1b2029] border border-[#262d38] rounded"
        >
          {step === 0 ? 'Cancel' : 'Back'}
        </button>
        {step === 0 ? (
          <button type="button" onClick={next} className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded">
            Continue
          </button>
        ) : (
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submit()}
            className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
          >
            {submitting ? 'Provisioning Database...' : 'Create & Open Company'}
          </button>
        )}
      </div>
    </Modal>
  );
}
