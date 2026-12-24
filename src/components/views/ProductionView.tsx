import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Layers } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest } from '../../lib/api';
import {
  basisLabel,
  categoryLabel,
  formatCurrency,
  formatNumber,
  stageLabel,
  validatePackingSplit,
} from '../../lib/validation';
import type { DefectPenaltyRule, ProductionStage, ReasonMaster } from '../../types';
import { CalcNumberInput } from '../ui/CalcNumberInput';
import { HybridSelect } from '../ui/HybridSelect';

interface LotRow {
  lot_id: string;
  lot_number: string;
  product_name: string;
  printing_applicable: number;
  planned_qty?: number;
  total_pieces?: number;
  workflow?: Record<string, boolean>;
  status: string;
  sizes: Record<string, number>;
  assignments: Array<{
    assignment_id: string;
    stage: string;
    worker_name: string;
    size_code: string;
    assigned_qty: number;
    accepted_qty: number;
    alteration_qty: number;
    defective_qty: number;
    eligible_qty: number;
    rate_snapshot: number;
    rate_basis_snapshot: string;
    status: string;
  }>;
}

interface WorkerRow {
  worker_id: string;
  code: string;
  name: string;
  primary_category: string;
  eligible_stages: string[];
  active: number;
}

interface LotStitcherRow {
  worker_id: string;
  worker_name: string;
  worker_code: string;
  qty: number;
}

interface StagePreview {
  rate: {
    source: string;
    source_label?: string;
    pricing_mode?: string;
    explain?: string;
    rate: number;
    rate_basis: string;
    rate_per_dozen?: number;
    rate_per_piece?: number;
    alteration_rate: number;
  };
  gross_amount: number;
  estimated_held: number;
  estimated_payable: number;
  release_condition: string;
}

export function ProductionView() {
  const { session, companyEpoch, notify, setActiveView } = useNexusStore();
  const [lots, setLots] = useState<LotRow[]>([]);
  const [workers, setWorkers] = useState<WorkerRow[]>([]);
  const [reasons, setReasons] = useState<ReasonMaster[]>([]);
  const [penaltyRules, setPenaltyRules] = useState<DefectPenaltyRule[]>([]);
  const [lotStitchers, setLotStitchers] = useState<LotStitcherRow[]>([]);

  const [lotId, setLotId] = useState('');
  const [stage, setStage] = useState<ProductionStage>('STITCHING');
  const [workerId, setWorkerId] = useState('');
  const [sizeCode, setSizeCode] = useState('ALL');
  const [eligibleQty, setEligibleQty] = useState(20);

  // Packing 3-Way Inspection Split state
  const [assignedQty, setAssignedQty] = useState(100);
  const [acceptedQty, setAcceptedQty] = useState(90);
  const [alterationQty, setAlterationQty] = useState(8);
  const [defectiveQty, setDefectiveQty] = useState(2);
  const [alterationReason, setAlterationReason] = useState('');
  const [defectReason, setDefectReason] = useState('');
  const [penaltyRuleId, setPenaltyRuleId] = useState('');
  const [selectedStitcherId, setSelectedStitcherId] = useState('');
  const [stitcherSplits, setStitcherSplits] = useState<Record<string, number>>({});

  // Live Wage & Hold Preview
  const [preview, setPreview] = useState<StagePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [lRes, wRes, rRes, dRes] = await Promise.all([
      apiRequest<{ lots: LotRow[] }>('/lots'),
      apiRequest<{ workers: WorkerRow[] }>('/workers'),
      apiRequest<{ reasons: ReasonMaster[] }>('/reasons'),
      apiRequest<{ rules: DefectPenaltyRule[] }>('/defect-penalty-rules'),
    ]);
    setLots(lRes.lots);
    setWorkers(wRes.workers);
    setReasons(rRes.reasons.filter((r) => r.active === 1));
    setPenaltyRules(dRes.rules.filter((r) => r.active === 1));
    if (!lotId && lRes.lots.length > 0) setLotId(lRes.lots[0].lot_id);
  }, [lotId]);

  useEffect(() => {
    if (!session?.active_company) return;
    void load();
  }, [load, companyEpoch, session?.active_company?.company_id]);

  const selectedLot = useMemo(() => lots.find((l) => l.lot_id === lotId) ?? null, [lots, lotId]);
  const printingAllowed = selectedLot
    ? selectedLot.workflow
      ? selectedLot.workflow.PRINTING !== false
      : Number(selectedLot.printing_applicable ?? 1) === 1
    : true;

  useEffect(() => {
    if (stage === 'PRINTING' && !printingAllowed) {
      setStage('STITCHING');
    }
  }, [stage, printingAllowed]);

  const eligibleWorkers = useMemo(
    () => workers.filter((w) => w.active === 1 && w.eligible_stages.includes(stage)),
    [workers, stage]
  );

  useEffect(() => {
    if (!eligibleWorkers.some((w) => w.worker_id === workerId)) {
      setWorkerId(eligibleWorkers[0]?.worker_id ?? '');
    }
  }, [eligibleWorkers, workerId]);

  // Fetch stitchers on the selected lot whenever Packing
  useEffect(() => {
    if (!lotId || stage !== 'PACKING') {
      setLotStitchers([]);
      setSelectedStitcherId('');
      setStitcherSplits({});
      return;
    }

    let cancelled = false;
    setLotStitchers([]);
    setSelectedStitcherId('');
    setStitcherSplits({});

    apiRequest<{ stitchers: LotStitcherRow[] }>(`/lots/${lotId}/stitchers`)
      .then((res) => {
        if (cancelled) return;
        const unique = Array.from(new Map(res.stitchers.map((s) => [s.worker_id, s])).values());
        setLotStitchers(unique);
        if (unique.length === 1) {
          setSelectedStitcherId(unique[0].worker_id);
          setStitcherSplits({});
        } else {
          setSelectedStitcherId('');
          setStitcherSplits({});
        }
      })
      .catch(() => {
        if (cancelled) return;
        setLotStitchers([]);
        setSelectedStitcherId('');
        setStitcherSplits({});
      });

    return () => {
      cancelled = true;
    };
  }, [lotId, stage, lots]);

  const distinctStitchers = lotStitchers;
  const lotPlannedQty = selectedLot?.planned_qty ?? selectedLot?.total_pieces ?? 0;
  const loggedStageQty = useMemo(() => {
    if (!selectedLot) return 0;
    return selectedLot.assignments
      .filter((a) => a.stage === stage)
      .reduce((sum, a) => sum + Number(a.assigned_qty || 0), 0);
  }, [selectedLot, stage]);
  const remainingStageCapacity = Math.max(0, lotPlannedQty - loggedStageQty);
  const currentEntryQty = stage === 'PACKING' ? assignedQty : eligibleQty;
  const exceedsStageCapacity = lotPlannedQty > 0 && currentEntryQty > remainingStageCapacity;

  const splitValidation = useMemo(
    () => validatePackingSplit(assignedQty, acceptedQty, alterationQty, defectiveQty),
    [assignedQty, acceptedQty, alterationQty, defectiveQty]
  );

  // Live Wage & Hold Preview Effect
  useEffect(() => {
    if (!lotId || !workerId) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    const qtyForPreview = stage === 'PACKING' ? acceptedQty : eligibleQty;
    if (!(qtyForPreview >= 0)) return;
    let cancelled = false;
    apiRequest<StagePreview>(`/lots/${lotId}/stage-work/preview`, {
      method: 'POST',
      body: {
        stage,
        worker_id: workerId,
        size_code: sizeCode || 'ALL',
        eligible_qty: qtyForPreview,
        accepted_qty: acceptedQty,
        alteration_qty: stage === 'PACKING' ? alterationQty : 0,
      },
    })
      .then((res) => {
        if (!cancelled) {
          setPreview(res);
          setPreviewError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setPreview(null);
          setPreviewError(err instanceof Error ? err.message : 'Rate preview unavailable');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [lotId, stage, workerId, sizeCode, eligibleQty, acceptedQty, alterationQty]);

  const submitWork = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (!lotId || !workerId) {
        notify('error', 'Select both a Lot and an eligible Worker.');
        return;
      }

      if (stage === 'PACKING') {
        if (!splitValidation.valid) {
          notify('error', splitValidation.error ?? 'Packing 3-way split mismatch');
          return;
        }
        let body: Record<string, unknown> = {
          stage: 'PACKING',
          worker_id: workerId,
          size_code: sizeCode || 'ALL',
          assigned_qty: assignedQty,
          accepted_qty: acceptedQty,
          alteration_qty: alterationQty,
          defective_qty: defectiveQty,
          alteration_reason: alterationReason || 'Flagged at Packing 3-way split',
          defect_reason: defectReason || 'Damaged / Defective Piece',
          penalty_rule_id: penaltyRuleId || undefined,
        };

        if (alterationQty > 0 && distinctStitchers.length > 1) {
          const allocs = distinctStitchers
            .map((s) => ({ stitcher_id: s.worker_id, qty: Math.floor(Number(stitcherSplits[s.worker_id] || 0)) }))
            .filter((a) => a.qty > 0);
          const allocSum = allocs.reduce((s, a) => s + a.qty, 0);
          if (allocSum === alterationQty) {
            body.stitcher_allocations = allocs;
          } else if (selectedStitcherId) {
            body.original_stitcher_id = selectedStitcherId;
          } else {
            notify('error', 'Select an Original Stitcher or enter Stitcher breakdown matching Alteration Qty.');
            return;
          }
        } else if (alterationQty > 0 && selectedStitcherId) {
          body.original_stitcher_id = selectedStitcherId;
        }

        const res = await apiRequest<{ gross_amount: number }>(`/lots/${lotId}/packing-inspection`, {
          method: 'POST',
          body,
        });
        notify(
          'success',
          `Recorded Packing 3-way split (${acceptedQty} accepted / ${alterationQty} alt / ${defectiveQty} defect) · Packer accrued ${formatCurrency(res.gross_amount)}`
        );
      } else {
        const res = await apiRequest<{ gross_amount: number }>(`/lots/${lotId}/stage-work`, {
          method: 'POST',
          body: {
            stage,
            worker_id: workerId,
            size_code: sizeCode || 'ALL',
            eligible_qty: eligibleQty,
          },
        });
        notify('success', `Recorded ${stageLabel(stage)} output — accrued ${formatCurrency(res.gross_amount)} using snapshotted rate.`);
      }
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Production recording failed');
    }
  };

  const lotSizeOptions = useMemo(() => {
    const keys = Object.keys(selectedLot?.sizes ?? {});
    return ['ALL', ...keys];
  }, [selectedLot]);

  const altReasons = reasons.filter((r) => r.reason_type === 'ALTERATION');
  const defReasons = reasons.filter((r) => r.reason_type === 'DEFECT');

  const fieldCls =
    'w-full h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]';
  const labelCls = 'block text-[11px] text-[#9aa5b4] mb-1';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#262d38] pb-3">
        <div>
          <h1 className="text-lg font-semibold text-[#e6edf3]">4-Stage Production Floor</h1>
          <p className="text-xs text-[#9aa5b4]">
            Cutting → Printing → Stitching → Packing (with 3-Way Inspection Split). Eligible worker roles enforced server-side.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setActiveView('masters')}
          className="h-9 px-3 text-xs bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded flex items-center gap-1.5"
        >
          <Layers className="w-3.5 h-3.5 text-[#93c5fd]" />
          <span>Workers & Cutters Master</span>
        </button>
      </div>

      {/* Stage Execution Form */}
      <form onSubmit={(e) => void submitWork(e)} className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className={labelCls}>Production Lot *</label>
            <HybridSelect
              value={lotId}
              onChange={(nextLotId) => {
                setLotId(nextLotId);
                setSelectedStitcherId('');
                setStitcherSplits({});
                setAlterationReason('');
                setDefectReason('');
                setPenaltyRuleId('');
                setSizeCode('ALL');
              }}
              recentKey="prod_lots"
              clearable={false}
              placeholder="Select Lot..."
              options={lots
                .filter((l) => l.status !== 'CLOSED')
                .map((l) => ({
                  value: l.lot_id,
                  label: l.product_name,
                  code: l.lot_number,
                  meta: l.status.replace('_', ' '),
                }))}
            />
          </div>

          <div>
            <label className={labelCls}>Stage (4 Fixed)</label>
            <select
              className={fieldCls}
              value={stage}
              onChange={(e) => setStage(e.target.value as ProductionStage)}
            >
              <option value="CUTTING">Cutting</option>
              <option value="PRINTING" disabled={!printingAllowed}>
                {printingAllowed ? 'Printing' : 'Printing (N/A — skipped for product)'}
              </option>
              <option value="STITCHING">Stitching</option>
              <option value="PACKING">Packing (3-Way Inspection Split)</option>
            </select>
          </div>

          <div>
            <label className={labelCls}>Eligible Worker ({stageLabel(stage)}) *</label>
            <HybridSelect
              value={workerId}
              onChange={setWorkerId}
              recentKey={`workers_${stage}`}
              clearable={false}
              placeholder={`Select ${stageLabel(stage)} worker...`}
              options={eligibleWorkers.map((w) => ({
                value: w.worker_id,
                label: w.name,
                code: w.code,
                meta: categoryLabel(w.primary_category),
              }))}
            />
          </div>

          <div>
            <label className={labelCls}>Size</label>
            <select className={`${fieldCls} font-mono`} value={sizeCode} onChange={(e) => setSizeCode(e.target.value)}>
              {lotSizeOptions.map((sz) => (
                <option key={sz} value={sz}>
                  {sz === 'ALL' ? 'ALL (Lot-wide)' : `Size ${sz} (${selectedLot?.sizes[sz]} pcs)`}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Cumulative Stage Capacity Progress Bar */}
        {selectedLot && (
          <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-1.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[#9aa5b4]">
                {stageLabel(stage)} Cumulative Progress: <strong className="font-mono text-[#e6edf3]">{formatNumber(loggedStageQty)}</strong> /{' '}
                <span className="font-mono">{formatNumber(lotPlannedQty)} pcs</span>
              </span>
              <span className={`font-mono text-[11px] ${exceedsStageCapacity ? 'text-red-300 font-semibold' : 'text-emerald-300'}`}>
                Remaining Capacity: {formatNumber(remainingStageCapacity)} pcs
                {exceedsStageCapacity ? ` (Entry ${currentEntryQty} exceeds cap!)` : ''}
              </span>
            </div>
            <div className="h-1.5 w-full bg-[#1b2029] rounded overflow-hidden">
              <div
                className={`h-full transition-all ${exceedsStageCapacity ? 'bg-red-500' : 'bg-[#3b82f6]'}`}
                style={{ width: `${Math.min(100, lotPlannedQty > 0 ? Math.round((loggedStageQty / lotPlannedQty) * 100) : 0)}%` }}
              />
            </div>
          </div>
        )}

        {/* Standard quantity for Cutting / Printing / Stitching OR 3-Way Split for Packing */}
        {stage !== 'PACKING' ? (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
            <div>
              <label className={labelCls}>Eligible Completed Quantity *</label>
              <CalcNumberInput integerOnly min={1} value={eligibleQty} onChange={setEligibleQty} />
            </div>
            <div className="sm:col-span-2 flex justify-end">
              <button
                type="submit"
                disabled={!lotId || !workerId || exceedsStageCapacity}
                className="h-9 px-5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
              >
                Record {stageLabel(stage)} Output
              </button>
            </div>
          </div>
        ) : (
          <div className="p-4 bg-[#0e1116] border border-[#262d38] rounded space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-xs font-semibold text-[#e6edf3]">Packing 3-Way Inspection Split</h2>
                <p className="text-[11px] text-[#9aa5b4]">
                  Accepted + Alteration + Defective MUST equal Assigned Quantity before submission.
                </p>
              </div>
              <div
                className={`text-xs font-mono tabular-nums flex items-center gap-1.5 ${
                  splitValidation.valid ? 'text-emerald-300' : 'text-amber-300'
                }`}
              >
                {splitValidation.valid ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
                <span>
                  {splitValidation.valid
                    ? 'Balanced (Remaining: 0)'
                    : `Remaining: ${splitValidation.remaining} pcs`}
                </span>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label className={labelCls}>Assigned Qty *</label>
                <CalcNumberInput integerOnly min={1} value={assignedQty} onChange={setAssignedQty} ariaLabel="Packing Assigned Qty" />
              </div>
              <div>
                <label className={labelCls}>Accepted Qty (Paid)</label>
                <CalcNumberInput integerOnly min={0} value={acceptedQty} onChange={setAcceptedQty} ariaLabel="Packing Accepted Qty" />
              </div>
              <div>
                <label className={labelCls}>Alteration Qty (To Stitching)</label>
                <CalcNumberInput integerOnly min={0} value={alterationQty} onChange={setAlterationQty} ariaLabel="Packing Alteration Qty" />
              </div>
              <div>
                <label className={labelCls}>Defective Qty (Scrap / Penalty)</label>
                <CalcNumberInput integerOnly min={0} value={defectiveQty} onChange={setDefectiveQty} ariaLabel="Packing Defective Qty" />
              </div>
            </div>

            {alterationQty > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-[#262d38]">
                <div>
                  <label className={labelCls}>Alteration Reason</label>
                  <select className={fieldCls} value={alterationReason} onChange={(e) => setAlterationReason(e.target.value)}>
                    <option value="">Default (Flagged at Packing 3-way split)</option>
                    {altReasons.map((r) => (
                      <option key={r.reason_id} value={r.name}>
                        {r.code} — {r.name}
                      </option>
                    ))}
                  </select>
                </div>

                {distinctStitchers.length > 1 ? (
                  <div>
                    <label className={labelCls}>
                      Multiple Stitchers Worked on Lot — Split {alterationQty} Alteration pcs
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      {distinctStitchers.map((s) => (
                        <div key={s.worker_id} className="flex items-center gap-2 bg-[#151921] px-2 py-1 rounded border border-[#262d38]">
                          <span className="text-[11px] truncate flex-1">{s.worker_name}</span>
                          <input
                            type="number"
                            min={0}
                            className="w-16 h-7 px-1.5 bg-[#0e1116] border border-[#262d38] rounded text-xs font-mono"
                            value={stitcherSplits[s.worker_id] ?? 0}
                            onChange={(e) =>
                              setStitcherSplits((p) => ({ ...p, [s.worker_id]: Math.floor(Number(e.target.value) || 0) }))
                            }
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className={labelCls}>Linked Original Stitcher</label>
                    <input
                      readOnly
                      className={`${fieldCls} text-[#9aa5b4]`}
                      value={distinctStitchers[0]?.worker_name ?? 'No Stitcher recorded on lot yet'}
                    />
                  </div>
                )}
              </div>
            )}

            {defectiveQty > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-[#262d38]">
                <div>
                  <label className={labelCls}>Defect Category / Reason (Zero Packer Bal / Zero Alt Hold)</label>
                  <select className={fieldCls} value={defectReason} onChange={(e) => setDefectReason(e.target.value)}>
                    <option value="">Damaged / Defective Piece</option>
                    {defReasons.map((r) => (
                      <option key={r.reason_id} value={r.name}>
                        {r.code} — {r.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Defect Penalty Rule (optional)</label>
                  <select className={fieldCls} value={penaltyRuleId} onChange={(e) => setPenaltyRuleId(e.target.value)}>
                    <option value="">No automatic penalty rule</option>
                    {penaltyRules.map((pr) => (
                      <option key={pr.penalty_rule_id} value={pr.penalty_rule_id}>
                        {pr.defect_category} — {formatCurrency(pr.penalty_amount)} ({pr.penalty_basis})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            <div className="flex justify-end pt-1">
              <button
                type="submit"
                disabled={!splitValidation.valid || !lotId || !workerId || exceedsStageCapacity}
                className="h-9 px-5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
              >
                Submit Packing 3-Way Inspection
              </button>
            </div>
          </div>
        )}

        {/* Live Wage & Hold Preview Panel */}
        <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded text-xs">
          {preview ? (
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 items-center">
              <div>
                <div className="flex items-center gap-1.5 text-[10px] text-[#9aa5b4]">
                  <span>Resolved Rate</span>
                  <span className="px-1.5 py-0.5 rounded bg-[#1b2029] border border-[#262d38] font-mono text-[9px] text-[#93c5fd]">
                    {preview.rate.source_label || preview.rate.pricing_mode || preview.rate.source}
                  </span>
                </div>
                <div className="font-mono text-[#e6edf3]">
                  {formatCurrency(preview.rate.rate)} ({basisLabel(preview.rate.rate_basis)})
                </div>
                {preview.rate.rate_basis !== 'PER_LOT' && (
                  <div className="text-[10px] font-mono text-[#9aa5b4]">
                    {formatCurrency(preview.rate.rate_per_dozen ?? (preview.rate.rate_basis === 'PER_DOZEN' ? preview.rate.rate : preview.rate.rate * 12))}/doz ·{' '}
                    {formatCurrency(preview.rate.rate_per_piece ?? (preview.rate.rate_basis === 'PER_PIECE' ? preview.rate.rate : preview.rate.rate / 12))}/pc
                  </div>
                )}
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Gross Earnings</div>
                <div className="font-mono tabular-nums text-[#e6edf3] font-semibold">
                  {formatCurrency(preview.gross_amount)}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Estimated Held</div>
                <div className="font-mono tabular-nums text-amber-300 font-semibold">
                  {formatCurrency(preview.estimated_held)}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Estimated Payable</div>
                <div className="font-mono tabular-nums text-emerald-300 font-semibold">
                  {formatCurrency(preview.estimated_payable)}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Release Condition</div>
                <div className="text-[#c9d1d9]">{preview.release_condition || 'Immediate Payable'}</div>
              </div>
            </div>
          ) : (
            <div className="text-amber-300 font-mono">
              {previewError || 'Select Lot and Worker to preview snapshotted wage & hold decision.'}
            </div>
          )}
        </div>
      </form>

      {/* Stage Assignments History */}
      <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
            <tr>
              <th className="text-left font-medium px-4 py-2.5">Lot · Size</th>
              <th className="text-left font-medium px-4 py-2.5">Stage</th>
              <th className="text-left font-medium px-4 py-2.5">Worker</th>
              <th className="text-right font-medium px-4 py-2.5">Assigned / Accepted</th>
              <th className="text-right font-medium px-4 py-2.5">Alt / Defect</th>
              <th className="text-right font-medium px-4 py-2.5">Snapshotted Rate</th>
              <th className="text-left font-medium px-4 py-2.5">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#262d38]">
            {lots.flatMap((l) =>
              l.assignments.map((a) => (
                <tr key={a.assignment_id} className="hover:bg-[#1b2029]/60">
                  <td className="px-4 py-2.5 font-mono">
                    {l.lot_number} · {a.size_code}
                  </td>
                  <td className="px-4 py-2.5">{stageLabel(a.stage)}</td>
                  <td className="px-4 py-2.5">{a.worker_name}</td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    {formatNumber(a.accepted_qty || a.eligible_qty)} / {formatNumber(a.assigned_qty)}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[#9aa5b4]">
                    {a.alteration_qty > 0 || a.defective_qty > 0 ? (
                      <span>
                        <span className="text-amber-300">{a.alteration_qty}</span> /{' '}
                        <span className="text-red-300">{a.defective_qty}</span>
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    {formatCurrency(a.rate_snapshot)} / {a.rate_basis_snapshot.replace('PER_', '').toLowerCase()}
                  </td>
                  <td className="px-4 py-2.5 text-emerald-300">{a.status}</td>
                </tr>
              ))
            )}
            {lots.every((l) => l.assignments.length === 0) && (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-[#9aa5b4]">
                  No stage output recorded yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
