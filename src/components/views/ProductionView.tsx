import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Layers, Lock, RefreshCw, RotateCcw, Search } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { ApiError, apiRequest, createIdempotencyKey, getCachedApi } from '../../lib/api';
import {
  computeProportionalStitcherSplits,
  computeRemainingStageQty,
  resolveDefectPenaltyPreview,
  suggestOpenSize,
} from '../../lib/autofill';
import {
  aggregateStitcherTotals,
  computeRemainingBySizeForStage,
  isLotLockedStatus,
  validateCustomStitcherAllocations,
} from '../../lib/smartErp';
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
import { Modal } from '../ui/Modal';

interface LotAssignment {
  assignment_id: string;
  stage: string;
  worker_id?: string;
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
  reversal_reason?: string | null;
}

interface LotRow {
  lot_id: string;
  lot_number: string;
  product_name: string;
  cutter_id?: string | null;
  default_defect_rule_id?: string | null;
  printing_applicable: number;
  planned_qty?: number;
  total_pieces?: number;
  workflow?: Record<string, boolean>;
  status: string;
  sizes: Record<string, number>;
  assignments: LotAssignment[];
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

interface WorkflowWarning {
  code: string;
  message: string;
}

export function ProductionView() {
  const { session, companyEpoch, notify, setActiveView, navigateTo, navigationTarget, clearNavigationTarget } = useNexusStore();
  const [lots, setLots] = useState<LotRow[]>(
    () => getCachedApi<{ lots: LotRow[] }>('/lots')?.lots ?? []
  );
  const [workers, setWorkers] = useState<WorkerRow[]>(
    () => getCachedApi<{ workers: WorkerRow[] }>('/workers')?.workers ?? []
  );
  const [reasons, setReasons] = useState<ReasonMaster[]>(() =>
    (getCachedApi<{ reasons: ReasonMaster[] }>('/reasons')?.reasons ?? []).filter((r) => r.active === 1)
  );
  const [penaltyRules, setPenaltyRules] = useState<DefectPenaltyRule[]>(() =>
    (getCachedApi<{ rules: DefectPenaltyRule[] }>('/defect-penalty-rules')?.rules ?? []).filter((r) => r.active === 1)
  );
  const [lotStitchers, setLotStitchers] = useState<LotStitcherRow[]>([]);
  const [stitcherRefreshTick, setStitcherRefreshTick] = useState(0);

  const [lotId, setLotId] = useState(() => {
    const cached = getCachedApi<{ lots: LotRow[] }>('/lots')?.lots ?? [];
    const active = cached.find((l) => !isLotLockedStatus(l.status));
    return active?.lot_id ?? cached[0]?.lot_id ?? '';
  });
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

  // Workflow Warning Override (409 soft guard)
  const [workflowWarnings, setWorkflowWarnings] = useState<WorkflowWarning[]>([]);
  const [canOverrideWarning, setCanOverrideWarning] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const submitKeyRef = useRef<string>(createIdempotencyKey('prod'));

  // Reverse entry modal
  const [reverseTarget, setReverseTarget] = useState<{ lotNumber: string; assignment: LotAssignment } | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reversing, setReversing] = useState(false);

  // History filter
  const [historySearch, setHistorySearch] = useState('');
  const deferredHistorySearch = useDeferredValue(historySearch);
  const [historyStageFilter, setHistoryStageFilter] = useState('ALL');
  const [historyStatusFilter, setHistoryStatusFilter] = useState('ALL');

  // Live Wage & Hold Preview
  const [preview, setPreview] = useState<StagePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const canOverrideWorkflow = Boolean(session?.active_company?.permissions.overrideWorkflowWarnings);
  const canReverseEntries = Boolean(session?.active_company?.permissions.reverseEntries);

  const load = useCallback(async (opts?: { fresh?: boolean }) => {
    const reqOpts = opts?.fresh ? { fresh: true } : undefined;
    try {
      const [lRes, wRes, rRes, dRes] = await Promise.all([
        apiRequest<{ lots: LotRow[] }>('/lots', reqOpts),
        apiRequest<{ workers: WorkerRow[] }>('/workers', reqOpts),
        apiRequest<{ reasons: ReasonMaster[] }>('/reasons', reqOpts),
        apiRequest<{ rules: DefectPenaltyRule[] }>('/defect-penalty-rules', reqOpts),
      ]);
      setLots(lRes.lots);
      setWorkers(wRes.workers);
      setReasons(rRes.reasons.filter((r) => r.active === 1));
      setPenaltyRules(dRes.rules.filter((r) => r.active === 1));
      setLotId((prev) => {
        if (prev && lRes.lots.some((l) => l.lot_id === prev)) return prev;
        const firstActive = lRes.lots.find((l) => !isLotLockedStatus(l.status));
        return firstActive?.lot_id ?? lRes.lots[0]?.lot_id ?? '';
      });
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to load production floor data');
    }
  }, [notify]);

  const handleManualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await load({ fresh: true });
      setStitcherRefreshTick((t) => t + 1);
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (!session?.active_company) return;
    void load();
  }, [load, companyEpoch, session?.active_company?.company_id]);

  useEffect(() => {
    if (!navigationTarget || navigationTarget.view !== 'production') return;
    if (navigationTarget.lotId) setLotId(navigationTarget.lotId);
    if (navigationTarget.stage) setStage(navigationTarget.stage);
    if (navigationTarget.search !== undefined) setHistorySearch(navigationTarget.search);
    clearNavigationTarget();
  }, [navigationTarget, clearNavigationTarget]);

  // Clear pending warnings & rotate idempotency key when form identity changes
  useEffect(() => {
    setWorkflowWarnings([]);
    setOverrideReason('');
    submitKeyRef.current = createIdempotencyKey('prod');
  }, [lotId, stage, workerId, sizeCode, eligibleQty, assignedQty, acceptedQty, alterationQty, defectiveQty]);

  const selectedLot = useMemo(() => lots.find((l) => l.lot_id === lotId) ?? null, [lots, lotId]);
  const isLotLocked = isLotLockedStatus(selectedLot?.status);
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
    if (stage === 'CUTTING' && selectedLot?.cutter_id && eligibleWorkers.some((w) => w.worker_id === selectedLot.cutter_id)) {
      setWorkerId(selectedLot.cutter_id);
      return;
    }
    if (!eligibleWorkers.some((w) => w.worker_id === workerId)) {
      setWorkerId(eligibleWorkers[0]?.worker_id ?? '');
    }
  }, [eligibleWorkers, workerId, stage, selectedLot?.cutter_id]);

  // Fetch stitchers on the selected lot whenever Packing (fixed deps: do NOT depend on `lots`)
  useEffect(() => {
    if (!lotId || stage !== 'PACKING') {
      setLotStitchers([]);
      setSelectedStitcherId('');
      setStitcherSplits({});
      return;
    }

    let cancelled = false;
    apiRequest<{ stitchers: LotStitcherRow[] }>(`/lots/${lotId}/stitchers`, { fresh: stitcherRefreshTick > 0 })
      .then((res) => {
        if (cancelled) return;
        const aggregated = aggregateStitcherTotals(res.stitchers);
        setLotStitchers(aggregated);
        if (aggregated.length === 1) {
          setSelectedStitcherId(aggregated[0].worker_id);
        } else {
          setSelectedStitcherId((prev) => (aggregated.some((u) => u.worker_id === prev) ? prev : ''));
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
  }, [lotId, stage, stitcherRefreshTick]);

  const distinctStitchers = lotStitchers;
  const lotPlannedQty = selectedLot?.planned_qty ?? selectedLot?.total_pieces ?? 0;

  const activeAssignments = useMemo(
    () => (selectedLot ? selectedLot.assignments.filter((a) => a.status !== 'REVERSED') : []),
    [selectedLot]
  );

  const pipelineTotals = useMemo(() => {
    const sums: Record<ProductionStage, number> = { CUTTING: 0, PRINTING: 0, STITCHING: 0, PACKING: 0 };
    for (const a of activeAssignments) {
      if (a.stage in sums) {
        sums[a.stage as ProductionStage] += Number(a.assigned_qty || 0);
      }
    }
    return sums;
  }, [activeAssignments]);

  const stageRemaining = useMemo(
    () => computeRemainingStageQty(lotPlannedQty, activeAssignments, stage),
    [lotPlannedQty, activeAssignments, stage]
  );
  const perSizeStageProgress = useMemo(
    () => computeRemainingBySizeForStage(selectedLot?.sizes, activeAssignments, stage),
    [selectedLot?.sizes, activeAssignments, stage]
  );
  const openSizeSuggestion = useMemo(
    () => suggestOpenSize(selectedLot?.sizes ?? {}, activeAssignments, stage),
    [selectedLot?.sizes, activeAssignments, stage]
  );
  const loggedStageQty = stageRemaining.loggedQty;
  const remainingStageCapacity = stageRemaining.remainingQty;
  const currentEntryQty = stage === 'PACKING' ? assignedQty : eligibleQty;
  const exceedsStageCapacity = lotPlannedQty > 0 && currentEntryQty > remainingStageCapacity;

  const stitcherAllocationTarget = alterationQty > 0 ? alterationQty : defectiveQty;
  const enteredStitcherAllocs = useMemo(
    () =>
      distinctStitchers.map((s) => ({
        stitcher_id: s.worker_id,
        qty: Math.floor(Number(stitcherSplits[s.worker_id] || 0)),
      })),
    [distinctStitchers, stitcherSplits]
  );
  const hasAnyCustomSplit = useMemo(
    () => enteredStitcherAllocs.some((a) => a.qty > 0),
    [enteredStitcherAllocs]
  );
  const stitcherAllocValidation = useMemo(
    () => validateCustomStitcherAllocations(enteredStitcherAllocs, stitcherAllocationTarget),
    [enteredStitcherAllocs, stitcherAllocationTarget]
  );

  const defectPenaltyPreview = useMemo(
    () =>
      resolveDefectPenaltyPreview({
        defectiveQty,
        defectReasonName: defectReason,
        selectedRuleId: penaltyRuleId,
        productDefaultRuleId: selectedLot?.default_defect_rule_id,
        reasons,
        penaltyRules,
      }),
    [defectiveQty, defectReason, penaltyRuleId, selectedLot?.default_defect_rule_id, reasons, penaltyRules]
  );

  const splitValidation = useMemo(
    () => validatePackingSplit(assignedQty, acceptedQty, alterationQty, defectiveQty),
    [assignedQty, acceptedQty, alterationQty, defectiveQty]
  );

  const applyRemainderToAccepted = () => {
    const rem = Math.max(0, assignedQty - alterationQty - defectiveQty);
    setAcceptedQty(rem);
  };

  const applyAllAccepted = () => {
    setAcceptedQty(assignedQty);
    setAlterationQty(0);
    setDefectiveQty(0);
    setStitcherSplits({});
  };

  const applyProportionalSplits = () => {
    setStitcherSplits(computeProportionalStitcherSplits(distinctStitchers, stitcherAllocationTarget));
  };

  const selectSizeWithRemaining = (size: string, remaining: number) => {
    setSizeCode(size);
    if (remaining > 0) {
      if (stage === 'PACKING') {
        setAssignedQty(remaining);
        setAcceptedQty(remaining);
        setAlterationQty(0);
        setDefectiveQty(0);
        setStitcherSplits({});
      } else {
        setEligibleQty(remaining);
      }
    }
  };

  // Debounced Live Wage & Hold Preview Effect (~250ms)
  useEffect(() => {
    if (!lotId || !workerId) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    const qtyForPreview = stage === 'PACKING' ? acceptedQty : eligibleQty;
    if (!(qtyForPreview >= 0)) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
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
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [lotId, stage, workerId, sizeCode, eligibleQty, acceptedQty, alterationQty]);

  const executeSubmit = async (allowOverride: boolean) => {
    if (submitting) return;
    if (isLotLocked) {
      notify('error', `Lot ${selectedLot?.lot_number ?? ''} is ${selectedLot?.status} and locked for edits.`);
      return;
    }
    if (!lotId || !workerId) {
      notify('error', 'Select both a Lot and an eligible Worker.');
      return;
    }
    if (allowOverride && overrideReason.trim().length < 5) {
      notify('error', 'Enter a written supervisor override reason (at least 5 characters).');
      return;
    }

    setSubmitting(true);
    try {
      const headers = { 'Idempotency-Key': allowOverride ? `${submitKeyRef.current}-ovr` : submitKeyRef.current };

      if (stage === 'PACKING') {
        if (!splitValidation.valid) {
          notify('error', splitValidation.error ?? 'Packing 3-way split mismatch');
          return;
        }
        const body: Record<string, unknown> = {
          stage: 'PACKING',
          worker_id: workerId,
          size_code: sizeCode || 'ALL',
          assigned_qty: assignedQty,
          accepted_qty: acceptedQty,
          alteration_qty: alterationQty,
          defective_qty: defectiveQty,
          alteration_reason: alterationReason || 'Flagged at Packing 3-way split',
          defect_reason: defectReason || 'Damaged / Defective Piece',
          penalty_rule_id: penaltyRuleId || defectPenaltyPreview.rule?.penalty_rule_id || undefined,
          ...(allowOverride ? { allow_warning_override: true, override_reason: overrideReason.trim() } : {}),
        };

        if (stitcherAllocationTarget > 0 && distinctStitchers.length > 1) {
          if (hasAnyCustomSplit) {
            if (!stitcherAllocValidation.valid) {
              notify('error', stitcherAllocValidation.error ?? 'Stitcher allocations must match the target quantity.');
              return;
            }
            body.stitcher_allocations = enteredStitcherAllocs.filter((a) => a.qty > 0);
          } else if (selectedStitcherId) {
            body.original_stitcher_id = selectedStitcherId;
          } else if (alterationQty > 0) {
            notify('error', 'Pick an Original Stitcher or enter Stitcher splits matching Alteration Qty.');
            return;
          }
        } else if (stitcherAllocationTarget > 0 && selectedStitcherId) {
          body.original_stitcher_id = selectedStitcherId;
        }

        const res = await apiRequest<{ gross_amount: number }>(`/lots/${lotId}/packing-inspection`, {
          method: 'POST',
          body,
          headers,
        });
        notify(
          'success',
          `Recorded Packing 3-way split (${acceptedQty} accepted / ${alterationQty} alt / ${defectiveQty} defect) · Packer accrued ${formatCurrency(res.gross_amount)}`
        );
      } else {
        const res = await apiRequest<{ gross_amount: number }>(`/lots/${lotId}/stage-work`, {
          method: 'POST',
          headers,
          body: {
            stage,
            worker_id: workerId,
            size_code: sizeCode || 'ALL',
            eligible_qty: eligibleQty,
            ...(allowOverride ? { allow_warning_override: true, override_reason: overrideReason.trim() } : {}),
          },
        });
        notify('success', `Recorded ${stageLabel(stage)} output — accrued ${formatCurrency(res.gross_amount)} using snapshotted rate.`);
      }

      setWorkflowWarnings([]);
      setOverrideReason('');
      setStitcherSplits({});
      submitKeyRef.current = createIdempotencyKey('prod');
      await load({ fresh: true });
      setStitcherRefreshTick((t) => t + 1);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'WORKFLOW_WARNING_OVERRIDE_REQUIRED') {
        const details = err.details as { warnings?: WorkflowWarning[]; can_override?: boolean } | undefined;
        setWorkflowWarnings(details?.warnings?.length ? details.warnings : [{ code: 'WARNING', message: err.message }]);
        setCanOverrideWarning(Boolean(details?.can_override ?? canOverrideWorkflow));
        notify('info', 'Workflow warning detected. Review details below.');
      } else {
        notify('error', err instanceof Error ? err.message : 'Production recording failed');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const submitWork = async (e: React.FormEvent) => {
    e.preventDefault();
    await executeSubmit(false);
  };

  const confirmReverse = async () => {
    if (!reverseTarget || reverseReason.trim().length < 3) return;
    setReversing(true);
    try {
      await apiRequest(`/production-entries/${reverseTarget.assignment.assignment_id}/reverse`, {
        method: 'POST',
        headers: { 'Idempotency-Key': createIdempotencyKey('rev') },
        body: { reason: reverseReason.trim() },
      });
      notify('success', `Reversed ${stageLabel(reverseTarget.assignment.stage)} entry on ${reverseTarget.lotNumber}.`);
      setReverseTarget(null);
      setReverseReason('');
      await load({ fresh: true });
      setStitcherRefreshTick((t) => t + 1);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Could not reverse entry');
    } finally {
      setReversing(false);
    }
  };

  const lotSizeOptions = useMemo(() => {
    const keys = Object.keys(selectedLot?.sizes ?? {});
    return ['ALL', ...keys];
  }, [selectedLot]);

  const altReasons = reasons.filter((r) => r.reason_type === 'ALTERATION');
  const defReasons = reasons.filter((r) => r.reason_type === 'DEFECT');

  const filteredHistory = useMemo(() => {
    const q = deferredHistorySearch.trim().toLowerCase();
    return lots.flatMap((l) =>
      l.assignments
        .filter((a) => {
          if (historyStageFilter !== 'ALL' && a.stage !== historyStageFilter) return false;
          if (historyStatusFilter !== 'ALL' && a.status !== historyStatusFilter) return false;
          if (!q) return true;
          return (
            l.lot_number.toLowerCase().includes(q) ||
            a.worker_name.toLowerCase().includes(q) ||
            a.size_code.toLowerCase().includes(q) ||
            a.stage.toLowerCase().includes(q)
          );
        })
        .map((a) => ({ lot: l, assignment: a }))
    );
  }, [lots, deferredHistorySearch, historyStageFilter, historyStatusFilter]);

  const fieldCls =
    'w-full h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]';
  const labelCls = 'block text-[11px] text-[#9aa5b4] mb-1';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#262d38] pb-3">
        <div>
          <h1 className="text-lg font-semibold text-[#e6edf3]">4-Stage Production Floor</h1>
          <p className="text-xs text-[#9aa5b4]">
            Cutting → Printing → Stitching → Packing (with 3-Way Inspection Split). Eligible worker roles and workflow warnings enforced server-side.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleManualRefresh()}
            disabled={refreshing}
            className="h-9 px-3 text-xs bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-[#9aa5b4] ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveView('masters')}
            className="h-9 px-3 text-xs bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded flex items-center gap-1.5 whitespace-nowrap"
          >
            <Layers className="w-3.5 h-3.5 text-[#93c5fd]" />
            <span>Workers & Cutters</span>
          </button>
        </div>
      </div>

      {/* Stage Execution Form */}
      <form onSubmit={(e) => void submitWork(e)} className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-4">
        {selectedLot && isLotLocked && (
          <div className="flex flex-wrap items-center justify-between gap-2 p-3 bg-[#1b2029] border border-[#3b4656] rounded text-xs">
            <div className="flex items-center gap-2 text-[#e6edf3]">
              <Lock className="w-4 h-4 text-[#93c5fd] shrink-0" />
              <span>
                Lot <span className="font-mono font-semibold">{selectedLot.lot_number}</span> is{' '}
                <span className="font-mono text-emerald-300">{selectedLot.status}</span> and locked for new stage entries or reversals.
              </span>
            </div>
            <button
              type="button"
              onClick={() => setHistorySearch(selectedLot.lot_number)}
              className="text-[11px] text-[#93c5fd] hover:underline whitespace-nowrap"
            >
              Filter history to {selectedLot.lot_number}
            </button>
          </div>
        )}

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
              options={lots.map((l) => ({
                value: l.lot_id,
                label: l.product_name,
                code: l.lot_number,
                meta: isLotLockedStatus(l.status) ? `${l.status} · Locked` : l.status.replace('_', ' '),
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
              hintText={
                stage === 'CUTTING' && selectedLot?.cutter_id && workerId === selectedLot.cutter_id
                  ? "Auto-selected from Lot's assigned Cutter · Editable"
                  : null
              }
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
            {openSizeSuggestion.sizeCode !== 'ALL' && sizeCode !== openSizeSuggestion.sizeCode && (
              <button
                type="button"
                onClick={() =>
                  selectSizeWithRemaining(
                    openSizeSuggestion.sizeCode,
                    openSizeSuggestion.remainingBySize[openSizeSuggestion.sizeCode] ?? 0
                  )
                }
                className="mt-1 text-[10px] text-[#93c5fd] hover:underline"
              >
                Use {openSizeSuggestion.sizeCode} ({openSizeSuggestion.hint})
              </button>
            )}
          </div>
        </div>

        {/* Lot Pipeline Summary Strip + Current Stage Capacity */}
        {selectedLot && (
          <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-2.5 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {(['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).map((st) => {
                const disabled = st === 'PRINTING' && !printingAllowed;
                const qty = pipelineTotals[st] ?? 0;
                const pct = lotPlannedQty > 0 ? Math.min(100, Math.round((qty / lotPlannedQty) * 100)) : 0;
                const active = st === stage;
                return (
                  <button
                    key={st}
                    type="button"
                    disabled={disabled}
                    onClick={() => setStage(st)}
                    className={`p-2 rounded border text-left transition-colors ${
                      active
                        ? 'bg-[#1b2029] border-[#3b82f6]'
                        : disabled
                        ? 'bg-[#12161d] border-[#1f2631] opacity-50 cursor-not-allowed'
                        : 'bg-[#12161d] border-[#262d38] hover:border-[#3b4656]'
                    }`}
                  >
                    <div className="flex items-center justify-between text-[10px] text-[#9aa5b4]">
                      <span>{stageLabel(st)}</span>
                      <span className="font-mono tabular-nums">{disabled ? 'N/A' : `${pct}%`}</span>
                    </div>
                    <div className="mt-0.5 font-mono tabular-nums text-[11px] text-[#e6edf3]">
                      {disabled ? 'Skipped' : `${formatNumber(qty)} / ${formatNumber(lotPlannedQty)} pcs`}
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[#1f2631]">
              <span className="text-[#9aa5b4]">
                {stageLabel(stage)} Active Progress: <strong className="font-mono text-[#e6edf3]">{formatNumber(loggedStageQty)}</strong> /{' '}
                <span className="font-mono">{formatNumber(lotPlannedQty)} pcs</span>
              </span>
              <span className={`font-mono text-[11px] ${exceedsStageCapacity ? 'text-red-300 font-semibold' : 'text-emerald-300'}`}>
                Remaining Capacity: {formatNumber(remainingStageCapacity)} pcs
                {exceedsStageCapacity ? ` (Entry ${currentEntryQty} exceeds cap)` : ''}
              </span>
            </div>
            <div className="h-1.5 w-full bg-[#1b2029] rounded overflow-hidden">
              <div
                className={`h-full w-full origin-left transition-transform duration-150 ease-out will-change-transform ${
                  exceedsStageCapacity ? 'bg-red-500' : 'bg-[#3b82f6]'
                }`}
                style={{
                  transform: `scaleX(${Math.min(1, lotPlannedQty > 0 ? loggedStageQty / lotPlannedQty : 0)})`,
                }}
              />
            </div>

            {perSizeStageProgress.rows.length > 0 && (
              <div className="pt-2 border-t border-[#1f2631] flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] text-[#9aa5b4] mr-1">Per Size ({stageLabel(stage)}):</span>
                {perSizeStageProgress.rows.map((r) => {
                  const selected = sizeCode === r.size;
                  const done = r.remaining === 0;
                  return (
                    <button
                      key={r.size}
                      type="button"
                      onClick={() => selectSizeWithRemaining(r.size, r.remaining)}
                      className={`px-2 py-1 rounded border font-mono text-[10px] tabular-nums whitespace-nowrap transition-colors ${
                        selected
                          ? 'bg-[#1b2029] border-[#3b82f6] text-[#e6edf3]'
                          : done
                          ? 'bg-[#12161d] border-[#1f2631] text-emerald-300/80 hover:border-[#3b4656]'
                          : 'bg-[#12161d] border-[#262d38] text-[#c9d1d9] hover:border-[#3b4656]'
                      }`}
                    >
                      {r.size}: {formatNumber(r.logged)}/{formatNumber(r.planned)}
                      {r.remaining > 0 ? ` (${formatNumber(r.remaining)} left)` : ' ✓'}
                    </button>
                  );
                })}
                {perSizeStageProgress.lotWideLogged > 0 && (
                  <span className="text-[10px] font-mono text-[#9aa5b4] ml-1">
                    · +{formatNumber(perSizeStageProgress.lotWideLogged)} logged as ALL
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {/* Standard quantity for Cutting / Printing / Stitching OR 3-Way Split for Packing */}
        {stage !== 'PACKING' ? (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] text-[#9aa5b4]">Eligible Completed Quantity *</label>
                {remainingStageCapacity > 0 && eligibleQty !== remainingStageCapacity && (
                  <button
                    type="button"
                    onClick={() => setEligibleQty(remainingStageCapacity)}
                    className="text-[10px] text-[#93c5fd] hover:underline font-mono"
                  >
                    Fill Remaining ({formatNumber(remainingStageCapacity)} pcs)
                  </button>
                )}
              </div>
              <CalcNumberInput integerOnly min={1} value={eligibleQty} onChange={setEligibleQty} />
            </div>
            <div className="sm:col-span-2 flex justify-end">
              <button
                type="submit"
                disabled={submitting || isLotLocked || !lotId || !workerId || exceedsStageCapacity}
                className="h-9 px-5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded whitespace-nowrap"
              >
                {submitting ? 'Recording...' : isLotLocked ? 'Lot Locked' : `Record ${stageLabel(stage)} Output`}
              </button>
            </div>
          </div>
        ) : (
          <div className="p-4 bg-[#0e1116] border border-[#262d38] rounded space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-xs font-semibold text-[#e6edf3]">Packing 3-Way Inspection Split</h2>
                <p className="text-[11px] text-[#9aa5b4]">
                  Accepted + Alteration + Defective must equal Assigned Quantity before submission.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {remainingStageCapacity > 0 && assignedQty !== remainingStageCapacity && (
                  <button
                    type="button"
                    onClick={() => {
                      setAssignedQty(remainingStageCapacity);
                      setAcceptedQty(remainingStageCapacity);
                      setAlterationQty(0);
                      setDefectiveQty(0);
                    }}
                    className="px-2.5 py-1 text-[11px] bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded text-[#93c5fd] font-mono"
                  >
                    Fill Remaining ({formatNumber(remainingStageCapacity)})
                  </button>
                )}
                <button
                  type="button"
                  onClick={applyAllAccepted}
                  className="px-2.5 py-1 text-[11px] bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded text-emerald-300"
                >
                  All Accepted
                </button>
                <button
                  type="button"
                  onClick={applyRemainderToAccepted}
                  className="px-2.5 py-1 text-[11px] bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded text-[#93c5fd]"
                >
                  Remainder → Accepted
                </button>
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
              <div className="pt-2 border-t border-[#262d38]">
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
                    <option value="">
                      {defectPenaltyPreview.rule && !penaltyRuleId
                        ? `Auto: ${defectPenaltyPreview.rule.defect_category} (${formatCurrency(defectPenaltyPreview.estimatedAmount)})`
                        : 'No automatic penalty rule'}
                    </option>
                    {penaltyRules.map((pr) => (
                      <option key={pr.penalty_rule_id} value={pr.penalty_rule_id}>
                        {pr.defect_category} — {formatCurrency(pr.penalty_amount)} ({pr.penalty_basis})
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-[10px] text-[#9aa5b4] font-mono">
                    {defectPenaltyPreview.hint}
                    {defectPenaltyPreview.estimatedAmount > 0 ? ` · Est. Penalty: ${formatCurrency(defectPenaltyPreview.estimatedAmount)}` : ''}
                  </p>
                </div>
              </div>
            )}

            {stitcherAllocationTarget > 0 && (
              <div className="pt-2 border-t border-[#262d38] space-y-2">
                {distinctStitchers.length > 1 ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="text-[11px] text-[#9aa5b4]">
                        Stitcher Attribution —{' '}
                        {alterationQty > 0 ? `${alterationQty} Alteration pcs` : `${defectiveQty} Defective pcs`}
                        {' · '}
                        <span
                          className={`font-mono ${
                            !hasAnyCustomSplit
                              ? 'text-[#9aa5b4]'
                              : stitcherAllocValidation.valid
                              ? 'text-emerald-300'
                              : 'text-amber-300'
                          }`}
                        >
                          {hasAnyCustomSplit
                            ? `Split: ${stitcherAllocValidation.total} / ${stitcherAllocationTarget} pcs`
                            : 'Choose one stitcher or enter splits'}
                        </span>
                      </label>
                      <div className="flex items-center gap-2">
                        {hasAnyCustomSplit && (
                          <button
                            type="button"
                            onClick={() => setStitcherSplits({})}
                            className="text-[10px] text-[#9aa5b4] hover:text-[#e6edf3] hover:underline"
                          >
                            Clear Splits
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={applyProportionalSplits}
                          className="text-[10px] text-[#93c5fd] hover:underline whitespace-nowrap"
                        >
                          Split Proportionally
                        </button>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                      {distinctStitchers.map((s) => (
                        <div key={s.worker_id} className="flex items-center gap-2 bg-[#151921] px-2.5 py-1.5 rounded border border-[#262d38]">
                          <input
                            type="radio"
                            name="single_orig_stitcher"
                            aria-label={`Assign all to ${s.worker_name}`}
                            checked={!hasAnyCustomSplit && selectedStitcherId === s.worker_id}
                            onChange={() => {
                              setStitcherSplits({});
                              setSelectedStitcherId(s.worker_id);
                            }}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="text-[11px] truncate text-[#e6edf3]">{s.worker_name}</div>
                            <div className="text-[10px] font-mono text-[#9aa5b4]">{formatNumber(s.qty)} stitched</div>
                          </div>
                          <input
                            type="number"
                            min={0}
                            aria-label={`Custom split for ${s.worker_name}`}
                            className="w-16 h-7 px-1.5 bg-[#0e1116] border border-[#262d38] rounded text-xs font-mono text-right"
                            value={stitcherSplits[s.worker_id] ?? 0}
                            onChange={(e) =>
                              setStitcherSplits((p) => ({ ...p, [s.worker_id]: Math.max(0, Math.floor(Number(e.target.value) || 0)) }))
                            }
                          />
                        </div>
                      ))}
                    </div>
                    {hasAnyCustomSplit && !stitcherAllocValidation.valid && (
                      <p className="text-[11px] text-amber-300 font-mono">{stitcherAllocValidation.error}</p>
                    )}
                  </>
                ) : (
                  <div>
                    <label className={labelCls}>Linked Original Stitcher</label>
                    <input
                      readOnly
                      className={`${fieldCls} text-[#9aa5b4]`}
                      value={
                        distinctStitchers[0]
                          ? `${distinctStitchers[0].worker_name} (${formatNumber(distinctStitchers[0].qty)} stitched on lot)`
                          : 'No Stitcher recorded on lot yet'
                      }
                    />
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end pt-1">
              <button
                type="submit"
                disabled={
                  submitting ||
                  isLotLocked ||
                  !splitValidation.valid ||
                  !lotId ||
                  !workerId ||
                  exceedsStageCapacity ||
                  (hasAnyCustomSplit && !stitcherAllocValidation.valid)
                }
                className="h-9 px-5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded whitespace-nowrap"
              >
                {submitting ? 'Submitting...' : isLotLocked ? 'Lot Locked' : 'Submit Packing 3-Way Inspection'}
              </button>
            </div>
          </div>
        )}

        {/* Inline Workflow Warning + Supervisor Override Panel */}
        {workflowWarnings.length > 0 && (
          <div className="p-3.5 bg-amber-500/10 border border-amber-500/35 rounded space-y-2.5 text-xs">
            <div className="flex items-start gap-2 text-amber-200">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <div className="font-semibold">Workflow Warning Detected</div>
                <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-amber-100/90">
                  {workflowWarnings.map((w, i) => (
                    <li key={i}>{w.message}</li>
                  ))}
                </ul>
              </div>
            </div>
            {canOverrideWarning ? (
              <div className="pt-2 border-t border-amber-500/25 flex flex-col sm:flex-row gap-2 items-stretch sm:items-end">
                <div className="flex-1">
                  <label className="block text-[11px] text-amber-200 mb-1">
                    Supervisor Override Reason (required & permanently audited)
                  </label>
                  <input
                    className={fieldCls}
                    value={overrideReason}
                    onChange={(e) => setOverrideReason(e.target.value)}
                    placeholder="e.g. Rush sample batch verified by floor supervisor"
                  />
                </div>
                <button
                  type="button"
                  disabled={submitting || overrideReason.trim().length < 5}
                  onClick={() => void executeSubmit(true)}
                  className="h-9 px-4 text-xs font-medium text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-50 rounded whitespace-nowrap"
                >
                  {submitting ? 'Posting...' : 'Override & Record'}
                </button>
              </div>
            ) : (
              <p className="text-[11px] text-amber-200/80">
                Record the earlier stage first or ask a supervisor/admin to override this warning.
              </p>
            )}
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
                {stage === 'PACKING' && defectiveQty > 0 && defectPenaltyPreview.estimatedAmount > 0 && (
                  <div className="text-[10px] font-mono text-red-300 mt-0.5">
                    Est. Defect Penalty: −{formatCurrency(defectPenaltyPreview.estimatedAmount)}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="text-amber-300 font-mono">
              {previewError || 'Select Lot and Worker to preview snapshotted wage & hold decision.'}
            </div>
          )}
        </div>
      </form>

      {/* Stage Assignments History Filter Bar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-[#9aa5b4] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            className="w-full h-9 pl-8 pr-3 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]"
            value={historySearch}
            onChange={(e) => setHistorySearch(e.target.value)}
            placeholder="Filter history by lot, worker, or size..."
          />
        </div>
        <select
          aria-label="Filter history by stage"
          className="h-9 px-2.5 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3]"
          value={historyStageFilter}
          onChange={(e) => setHistoryStageFilter(e.target.value)}
        >
          <option value="ALL">All Stages</option>
          <option value="CUTTING">Cutting</option>
          <option value="PRINTING">Printing</option>
          <option value="STITCHING">Stitching</option>
          <option value="PACKING">Packing</option>
        </select>
        <select
          aria-label="Filter history by status"
          className="h-9 px-2.5 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3]"
          value={historyStatusFilter}
          onChange={(e) => setHistoryStatusFilter(e.target.value)}
        >
          <option value="ALL">All Statuses</option>
          <option value="COMPLETED">Completed</option>
          <option value="REVERSED">Reversed</option>
        </select>
      </div>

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
              <th className="text-right font-medium px-4 py-2.5">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#262d38]">
            {filteredHistory.map(({ lot: l, assignment: a }) => {
              const isReversed = a.status === 'REVERSED';
              return (
                <tr key={a.assignment_id} className={`perf-row hover:bg-[#1b2029]/60 ${isReversed ? 'opacity-60' : ''}`}>
                  <td className="px-4 py-2.5 font-mono">
                    <button
                      type="button"
                      onClick={() => navigateTo({ view: 'lots', search: l.lot_number })}
                      className="text-[#93c5fd] hover:underline"
                    >
                      {l.lot_number}
                    </button>{' '}
                    · {a.size_code}
                  </td>
                  <td className="px-4 py-2.5">{stageLabel(a.stage)}</td>
                  <td className="px-4 py-2.5">
                    <button
                      type="button"
                      onClick={() => navigateTo({ view: 'worker-pay', workerId: a.worker_id, search: a.worker_name })}
                      className="hover:text-[#93c5fd] hover:underline"
                    >
                      {a.worker_name}
                    </button>
                  </td>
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
                  <td className={`px-4 py-2.5 ${isReversed ? 'text-red-300' : 'text-emerald-300'}`}>
                    <div>{a.status}</div>
                    {isReversed && a.reversal_reason && (
                      <div className="text-[10px] text-[#9aa5b4] max-w-[180px] truncate" title={a.reversal_reason}>
                        {a.reversal_reason}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    {!isReversed && canReverseEntries && !isLotLockedStatus(l.status) ? (
                      <button
                        type="button"
                        onClick={() => {
                          setReverseTarget({ lotNumber: l.lot_number, assignment: a });
                          setReverseReason('');
                        }}
                        className="px-2.5 py-1 text-[11px] bg-[#1b2029] hover:bg-red-500/15 border border-[#262d38] hover:border-red-500/40 text-red-200 rounded inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Reverse</span>
                      </button>
                    ) : isLotLockedStatus(l.status) && !isReversed ? (
                      <span className="text-[10px] font-mono text-[#6b7685]">Locked</span>
                    ) : (
                      <span className="text-[#6b7685]">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
            {filteredHistory.length === 0 && (
              <tr>
                <td colSpan={8} className="px-4 py-10 text-center text-[#9aa5b4]">
                  No matching stage entries found.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Reverse Entry Modal */}
      <Modal
        open={Boolean(reverseTarget)}
        onClose={() => setReverseTarget(null)}
        title="Reverse Production Entry"
        subtitle={
          reverseTarget
            ? `${reverseTarget.lotNumber} · ${stageLabel(reverseTarget.assignment.stage)} · ${reverseTarget.assignment.worker_name}`
            : ''
        }
        maxWidth="max-w-md"
      >
        {reverseTarget && (
          <div className="space-y-3 text-xs">
            <p className="text-[#9aa5b4]">
              Only unpaid entries without active alterations can be reversed. Reversal marks the entry and linked wage ledger rows REVERSED and logs an audit record.
            </p>
            <div>
              <label className={labelCls}>Written Reversal Reason (required)</label>
              <textarea
                rows={3}
                className="w-full p-2.5 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3]"
                value={reverseReason}
                onChange={(e) => setReverseReason(e.target.value)}
                placeholder="Explain why this entry is being reversed..."
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setReverseTarget(null)}
                className="px-3.5 py-2 bg-[#1b2029] border border-[#262d38] rounded"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={reversing || reverseReason.trim().length < 3}
                onClick={() => void confirmReverse()}
                className="px-4 py-2 font-medium text-white bg-red-600 hover:bg-red-500 disabled:opacity-50 rounded"
              >
                {reversing ? 'Reversing...' : 'Confirm Reversal'}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
