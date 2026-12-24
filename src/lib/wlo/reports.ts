import Decimal from 'decimal.js';
import { and, asc, desc, eq, ne } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  alterations,
  companies,
  defects,
  lots,
  packerPieceBalances,
  packingSplitEntries,
  productGroupStageRates,
  productGroups,
  productionEntries,
  products,
  workerAdvances,
  workerEarningsLedger,
  workerLotHolds,
  workerPayments,
  workers,
} from '../../db/schema.ts';
import type { ProductionStage, WorkerCategory } from '../../types.ts';
import { dec, round2, round4 } from './rates.ts';

export interface ReportFilter {
  from?: string;
  to?: string;
  workerId?: string;
  role?: WorkerCategory | string;
  productGroupId?: string;
  lotId?: string;
}

function inDateRange(d: Date | string | null | undefined, from?: string, to?: string): boolean {
  if (!from && !to) return true;
  if (!d) return false;
  const iso = (d instanceof Date ? d : new Date(d)).toISOString().slice(0, 10);
  if (from && iso < from) return false;
  if (to && iso > to) return false;
  return true;
}

function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : '';
  const s = String(val);
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s.trim()) ? `'${s}` : s;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function toUtf8BomCsv(headers: string[], rows: Array<Array<unknown>>): string {
  const lines = [headers.map(escapeCsvCell).join(','), ...rows.map((r) => r.map(escapeCsvCell).join(','))];
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export async function getReconciliationMetrics(companyId: string) {
  const ledger = await db
    .select()
    .from(workerEarningsLedger)
    .where(and(eq(workerEarningsLedger.companyId, companyId), ne(workerEarningsLedger.status, 'REVERSED')));

  let gross = new Decimal(0);
  let penalties = new Decimal(0);
  let net = new Decimal(0);
  let held = new Decimal(0);
  let payable = new Decimal(0);
  let paid = new Decimal(0);

  for (const e of ledger) {
    gross = gross.plus(dec(e.grossAmount));
    penalties = penalties.plus(dec(e.penaltyAmount));
    net = net.plus(dec(e.netAmount));
    held = held.plus(dec(e.heldAmount));
    payable = payable.plus(dec(e.payableAmount));
    paid = paid.plus(dec(e.paidAmount));
  }

  const checkDiff = net.minus(held.plus(payable).plus(paid)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const advances = await db
    .select()
    .from(workerAdvances)
    .where(and(eq(workerAdvances.companyId, companyId), ne(workerAdvances.status, 'RECOVERED')));
  const totalAdvRemaining = advances.reduce((acc, a) => acc.plus(dec(a.remainingAmount)), new Decimal(0));

  const openBalances = await db
    .select()
    .from(packerPieceBalances)
    .where(and(eq(packerPieceBalances.companyId, companyId), ne(packerPieceBalances.status, 'RECONCILED')));
  const outstandingPackerPcs = openBalances.reduce((acc, b) => acc + b.outstandingQty, 0);
  const packerSet = new Set(openBalances.map((b) => b.packerId));

  const activeHolds = await db
    .select()
    .from(workerLotHolds)
    .where(and(eq(workerLotHolds.companyId, companyId), ne(workerLotHolds.status, 'RELEASED')));

  const allWorkers = await db.select().from(workers).where(eq(workers.companyId, companyId));
  const workerMap = new Map(allWorkers.map((w) => [w.id, w]));
  const nonPackerBalances = openBalances.filter((b) => workerMap.get(b.packerId)?.primaryCategory !== 'PACKER').length;

  const allAlts = await db.select().from(alterations).where(eq(alterations.companyId, companyId));
  const nonStitcherAlt = allAlts.filter(
    (a) => a.alterationWorkerId && !workerMap.get(a.alterationWorkerId)?.eligibleStages.includes('STITCHING')
  ).length;

  return {
    total_gross_earnings: round2(gross),
    total_penalties: round2(penalties),
    total_net_earnings: round2(net),
    total_held: round2(held),
    total_payable: round2(payable),
    total_paid: round2(paid),
    outstanding_worker_liability: round2(held.plus(payable)),
    ledger_equation_balanced: checkDiff.abs().lt(0.01),
    ledger_diff: round2(checkDiff),
    total_advances_outstanding: round2(totalAdvRemaining),
    packer_outstanding_pieces: outstandingPackerPcs,
    packers_with_balance: packerSet.size,
    lots_with_holds: new Set(activeHolds.map((h) => h.lotId)).size,
    workers_with_holds: new Set(activeHolds.map((h) => h.workerId)).size,
    invariants: {
      non_packer_piece_balances: nonPackerBalances,
      non_stitcher_alterations: nonStitcherAlt,
    },
  };
}

// ===========================================================================
// REPORT 1: Lot Pipeline WIP & Stage Bottleneck Report
// ===========================================================================
export async function getLotWipReport(companyId: string, filters: ReportFilter = {}) {
  const [lotRows, productRows, workerRows, peRows, packSplitRows, balRows, altRows, defRows, ledgerRows] =
    await Promise.all([
      db.select().from(lots).where(eq(lots.companyId, companyId)).orderBy(desc(lots.createdAt)),
      db.select().from(products).where(eq(products.companyId, companyId)),
      db.select().from(workers).where(eq(workers.companyId, companyId)),
      db.select().from(productionEntries).where(eq(productionEntries.companyId, companyId)),
      db.select().from(packingSplitEntries).where(eq(packingSplitEntries.companyId, companyId)),
      db.select().from(packerPieceBalances).where(eq(packerPieceBalances.companyId, companyId)),
      db.select().from(alterations).where(eq(alterations.companyId, companyId)),
      db.select().from(defects).where(eq(defects.companyId, companyId)),
      db
        .select()
        .from(workerEarningsLedger)
        .where(and(eq(workerEarningsLedger.companyId, companyId), ne(workerEarningsLedger.status, 'REVERSED'))),
    ]);

  const productMap = new Map(productRows.map((p) => [p.id, p]));
  const workerMap = new Map(workerRows.map((w) => [w.id, w]));

  const filteredLots = lotRows.filter((l) => {
    if (filters.lotId && l.id !== filters.lotId) return false;
    const prod = productMap.get(l.productId);
    if (filters.productGroupId && (prod?.productGroupId ?? l.snapshotMeta?.product_group_id) !== filters.productGroupId) {
      return false;
    }
    if (!inDateRange(l.createdAt, filters.from, filters.to)) return false;
    if (filters.workerId) {
      const hasWorker =
        l.cutterId === filters.workerId ||
        peRows.some((pe) => pe.lotId === l.id && pe.workerId === filters.workerId);
      if (!hasWorker) return false;
    }
    return true;
  });

  const now = Date.now();
  let totalPlanned = 0;
  let totalPackedAccepted = 0;
  let totalOpenAlteration = 0;
  let totalPackerHeld = 0;
  let totalLabourDec = new Decimal(0);

  const rows = filteredLots.map((l) => {
    const prod = productMap.get(l.productId);
    const cutter = l.cutterId ? workerMap.get(l.cutterId) : undefined;
    const wf = l.snapshotMeta?.workflow ?? { CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true };

    const lotEntries = peRows.filter((pe) => pe.lotId === l.id && pe.status !== 'REVERSED');
    const sumStage = (st: ProductionStage) =>
      lotEntries.filter((e) => e.stage === st).reduce((acc, e) => acc + e.assignedQty, 0);

    const cutQty = sumStage('CUTTING');
    const prtQty = wf.PRINTING ? sumStage('PRINTING') : l.plannedQty;
    const stcQty = sumStage('STITCHING');
    const pckInput = sumStage('PACKING');
    const pckAccepted = packSplitRows.filter((s) => s.lotId === l.id).reduce((acc, s) => acc + s.acceptedQty, 0);

    const packerOutstanding = balRows
      .filter((b) => b.lotId === l.id && b.status !== 'RECONCILED')
      .reduce((acc, b) => acc + b.outstandingQty, 0);

    const openAlt = altRows
      .filter((a) => a.lotId === l.id && a.status !== 'CORRECTED_RETURNED')
      .reduce((acc, a) => acc + Math.max(0, a.qty - a.returnedQty), 0);

    const defectiveQty = defRows.filter((d) => d.lotId === l.id).reduce((acc, d) => acc + d.qty, 0);

    const lotLabour = ledgerRows
      .filter((e) => e.lotId === l.id)
      .reduce((acc, e) => acc.plus(dec(e.netAmount)), new Decimal(0));

    let bottleneck = 'Completed';
    if (l.status !== 'COMPLETED' && l.status !== 'CLOSED') {
      if (cutQty < l.plannedQty) bottleneck = `CUTTING (${l.plannedQty - cutQty} pcs pending)`;
      else if (wf.PRINTING && prtQty < cutQty) bottleneck = `PRINTING (${cutQty - prtQty} pcs pending)`;
      else if (stcQty < (wf.PRINTING ? prtQty : cutQty)) bottleneck = `STITCHING (${(wf.PRINTING ? prtQty : cutQty) - stcQty} pcs pending)`;
      else if (pckInput < stcQty) bottleneck = `PACKING (${stcQty - pckInput} pcs pending)`;
      else if (openAlt > 0) bottleneck = `ALTERATION (${openAlt} pcs open)`;
      else if (packerOutstanding > 0) bottleneck = `PACKER FIFO (${packerOutstanding} pcs un-reconciled)`;
      else bottleneck = 'Ready to Complete';
    }

    const daysOpen = Math.max(0, Math.floor((now - l.createdAt.getTime()) / 86400000));
    totalPlanned += l.plannedQty;
    totalPackedAccepted += pckAccepted;
    totalOpenAlteration += openAlt;
    totalPackerHeld += packerOutstanding;
    totalLabourDec = totalLabourDec.plus(lotLabour);

    return {
      lot_id: l.id,
      lot_number: l.lotNumber,
      product_id: l.productId,
      product_name: prod?.name || 'Unknown',
      product_sku: prod?.sku || '',
      product_group_name: l.snapshotMeta?.product_group_name || '',
      cutter_name: cutter?.name || 'Unassigned',
      status: l.status,
      planned_qty: l.plannedQty,
      cutting_qty: cutQty,
      printing_applicable: Boolean(wf.PRINTING),
      printing_qty: wf.PRINTING ? prtQty : null,
      stitching_qty: stcQty,
      packing_input_qty: pckInput,
      packing_accepted_qty: pckAccepted,
      packer_outstanding: packerOutstanding,
      open_alteration_qty: openAlt,
      defective_qty: defectiveQty,
      bottleneck,
      days_open: daysOpen,
      labour_cost: round2(lotLabour),
      created_at: l.createdAt.toISOString(),
    };
  });

  return {
    report_type: 'lot-wip',
    summary: {
      total_lots: rows.length,
      active_lots: rows.filter((r) => r.status === 'PLANNED' || r.status === 'IN_PROGRESS').length,
      total_planned_pcs: totalPlanned,
      total_packed_accepted_pcs: totalPackedAccepted,
      total_open_alteration_pcs: totalOpenAlteration,
      total_packer_held_pcs: totalPackerHeld,
      total_labour_cost: round2(totalLabourDec),
    },
    rows,
  };
}

// ===========================================================================
// REPORT 2: Packing Quality, Alteration & Defect Scorecard
// ===========================================================================
export async function getPackingQualityReport(companyId: string, filters: ReportFilter = {}) {
  const [splitRows, lotRows, prodRows, workerRows, balRows] = await Promise.all([
    db.select().from(packingSplitEntries).where(eq(packingSplitEntries.companyId, companyId)).orderBy(desc(packingSplitEntries.createdAt)),
    db.select().from(lots).where(eq(lots.companyId, companyId)),
    db.select().from(products).where(eq(products.companyId, companyId)),
    db.select().from(workers).where(eq(workers.companyId, companyId)),
    db.select().from(packerPieceBalances).where(eq(packerPieceBalances.companyId, companyId)).orderBy(asc(packerPieceBalances.createdAt)),
  ]);

  const lotMap = new Map(lotRows.map((l) => [l.id, l]));
  const prodMap = new Map(prodRows.map((p) => [p.id, p]));
  const workerMap = new Map(workerRows.map((w) => [w.id, w]));

  const filteredSplits = splitRows.filter((s) => {
    const lot = lotMap.get(s.lotId);
    const prod = lot ? prodMap.get(lot.productId) : undefined;
    if (filters.lotId && s.lotId !== filters.lotId) return false;
    if (filters.productGroupId && (prod?.productGroupId ?? lot?.snapshotMeta?.product_group_id) !== filters.productGroupId) return false;
    if (filters.workerId && s.packerId !== filters.workerId && s.stitcherId !== filters.workerId) return false;
    if (filters.role === 'PACKER' && !s.packerId) return false;
    if (!inDateRange(s.createdAt, filters.from, filters.to)) return false;
    return true;
  });

  let sumInput = 0;
  let sumAccepted = 0;
  let sumAlteration = 0;
  let sumDefective = 0;
  let sumPenalty = new Decimal(0);
  let sumPackerWage = new Decimal(0);

  const rows = filteredSplits.map((s) => {
    const lot = lotMap.get(s.lotId);
    const prod = lot ? prodMap.get(lot.productId) : undefined;
    const packer = workerMap.get(s.packerId);
    const stitcher = s.stitcherId ? workerMap.get(s.stitcherId) : undefined;

    sumInput += s.inputQty;
    sumAccepted += s.acceptedQty;
    sumAlteration += s.alterationQty;
    sumDefective += s.defectiveQty;
    sumPenalty = sumPenalty.plus(dec(s.defectPenaltyAmount));
    sumPackerWage = sumPackerWage.plus(dec(s.packerWage));

    const altPct = s.inputQty > 0 ? round2((s.alterationQty / s.inputQty) * 100) : 0;
    const defPct = s.inputQty > 0 ? round2((s.defectiveQty / s.inputQty) * 100) : 0;

    return {
      split_id: s.id,
      date: s.createdAt.toISOString(),
      lot_id: s.lotId,
      lot_number: lot?.lotNumber || '',
      product_name: prod?.name || '',
      size_code: s.sizeCode,
      packer_id: s.packerId,
      packer_name: packer?.name || 'Unknown',
      stitcher_id: s.stitcherId,
      stitcher_name: stitcher?.name || '—',
      input_qty: s.inputQty,
      accepted_qty: s.acceptedQty,
      alteration_qty: s.alterationQty,
      defective_qty: s.defectiveQty,
      alteration_pct: altPct,
      defect_pct: defPct,
      high_alt_flag: altPct > 5,
      high_defect_flag: defPct > 2,
      alteration_reason: s.alterationReason,
      defect_reason: s.defectReason,
      defect_penalty_amount: round2(s.defectPenaltyAmount),
      packer_wage: round2(s.packerWage),
    };
  });

  // FIFO Packer Piece Balances table (honors same filters as split entries)
  const filteredBalances = balRows
    .filter((b) => {
      const lot = lotMap.get(b.lotId);
      const prod = prodMap.get(b.productId);
      if (filters.lotId && b.lotId !== filters.lotId) return false;
      if (filters.workerId && b.packerId !== filters.workerId && b.originalStitcherId !== filters.workerId) return false;
      if (filters.productGroupId && (prod?.productGroupId ?? lot?.snapshotMeta?.product_group_id) !== filters.productGroupId) return false;
      if (!inDateRange(b.createdAt, filters.from, filters.to)) return false;
      return true;
    })
    .map((b) => ({
      balance_id: b.id,
      lot_id: b.lotId,
      lot_number: lotMap.get(b.lotId)?.lotNumber || '',
      product_name: prodMap.get(b.productId)?.name || '',
      packer_name: workerMap.get(b.packerId)?.name || '',
      original_stitcher_name: b.originalStitcherId ? workerMap.get(b.originalStitcherId)?.name || '' : '—',
      size_code: b.sizeCode,
      initial_qty: b.initialQty,
      reconciled_qty: b.reconciledQty,
      outstanding_qty: b.outstandingQty,
      status: b.status,
      created_at: b.createdAt.toISOString(),
    }));

  return {
    report_type: 'packing-quality',
    summary: {
      entries: rows.length,
      total_input: sumInput,
      total_accepted: sumAccepted,
      total_alteration: sumAlteration,
      total_defective: sumDefective,
      split_balanced: sumInput === sumAccepted + sumAlteration + sumDefective,
      alteration_pct: sumInput > 0 ? round2((sumAlteration / sumInput) * 100) : 0,
      defect_pct: sumInput > 0 ? round2((sumDefective / sumInput) * 100) : 0,
      total_defect_penalty: round2(sumPenalty),
      total_packer_wage: round2(sumPackerWage),
      open_packer_pieces: filteredBalances.reduce((acc, b) => acc + b.outstanding_qty, 0),
    },
    rows,
    packer_balances: filteredBalances,
  };
}

// ===========================================================================
// REPORT 3: Worker Wage Earnings, Hold & Payout Statement (+ Pay Slip lines)
// ===========================================================================
export async function getWorkerStatementReport(companyId: string, filters: ReportFilter = {}) {
  const [workerRows, ledgerRows, paymentRows, advanceRows, lotRows, prodRows] = await Promise.all([
    db.select().from(workers).where(eq(workers.companyId, companyId)).orderBy(asc(workers.name)),
    db
      .select()
      .from(workerEarningsLedger)
      .where(and(eq(workerEarningsLedger.companyId, companyId), ne(workerEarningsLedger.status, 'REVERSED')))
      .orderBy(desc(workerEarningsLedger.createdAt)),
    db.select().from(workerPayments).where(eq(workerPayments.companyId, companyId)).orderBy(desc(workerPayments.paymentDate)),
    db.select().from(workerAdvances).where(eq(workerAdvances.companyId, companyId)),
    db.select().from(lots).where(eq(lots.companyId, companyId)),
    db.select().from(products).where(eq(products.companyId, companyId)),
  ]);

  const lotMap = new Map(lotRows.map((l) => [l.id, l]));
  const prodMap = new Map(prodRows.map((p) => [p.id, p]));

  const filteredWorkers = workerRows.filter((w) => {
    if (filters.workerId && w.id !== filters.workerId) return false;
    if (filters.role && w.primaryCategory !== filters.role) return false;
    return true;
  });

  const filteredLedger = ledgerRows.filter((e) => {
    if (filters.lotId && e.lotId !== filters.lotId) return false;
    const prod = prodMap.get(e.productId);
    const lot = lotMap.get(e.lotId);
    if (filters.productGroupId && (prod?.productGroupId ?? lot?.snapshotMeta?.product_group_id) !== filters.productGroupId) {
      return false;
    }
    if (!inDateRange(e.createdAt, filters.from, filters.to)) return false;
    return true;
  });

  let totGross = new Decimal(0);
  let totPenalty = new Decimal(0);
  let totNet = new Decimal(0);
  let totPerPieceHeld = new Decimal(0);
  let totPerLotHeld = new Decimal(0);
  let totHeld = new Decimal(0);
  let totPayable = new Decimal(0);
  let totPaid = new Decimal(0);
  let totAdvRecovered = new Decimal(0);
  let totNetCashPaid = new Decimal(0);

  const rows = filteredWorkers
    .map((w) => {
      const wEntries = filteredLedger.filter((e) => e.workerId === w.id);
      const wPayments = paymentRows.filter((p) => p.workerId === w.id && inDateRange(p.paymentDate, filters.from, filters.to));
      const wAdvBalance = advanceRows
        .filter((a) => a.workerId === w.id && a.status !== 'RECOVERED')
        .reduce((acc, a) => acc.plus(dec(a.remainingAmount)), new Decimal(0));

      const gross = wEntries.reduce((acc, e) => acc.plus(dec(e.grossAmount)), new Decimal(0));
      const penalty = wEntries.reduce((acc, e) => acc.plus(dec(e.penaltyAmount)), new Decimal(0));
      const net = wEntries.reduce((acc, e) => acc.plus(dec(e.netAmount)), new Decimal(0));
      const perPieceHeld = wEntries.reduce((acc, e) => acc.plus(dec(e.perPieceHeldAmount)), new Decimal(0));
      const perLotHeld = wEntries.reduce((acc, e) => acc.plus(dec(e.perLotHeldAmount)), new Decimal(0));
      const held = wEntries.reduce((acc, e) => acc.plus(dec(e.heldAmount)), new Decimal(0));
      const payable = wEntries.reduce((acc, e) => acc.plus(dec(e.payableAmount)), new Decimal(0));
      const paid = wEntries.reduce((acc, e) => acc.plus(dec(e.paidAmount)), new Decimal(0));
      const advRec = wPayments.reduce((acc, p) => acc.plus(dec(p.advanceRecovered)), new Decimal(0));
      const netCash = wPayments.reduce((acc, p) => acc.plus(dec(p.totalPaid)), new Decimal(0));
      const pcs = wEntries.reduce((acc, e) => acc + e.qty, 0);

      totGross = totGross.plus(gross);
      totPenalty = totPenalty.plus(penalty);
      totNet = totNet.plus(net);
      totPerPieceHeld = totPerPieceHeld.plus(perPieceHeld);
      totPerLotHeld = totPerLotHeld.plus(perLotHeld);
      totHeld = totHeld.plus(held);
      totPayable = totPayable.plus(payable);
      totPaid = totPaid.plus(paid);
      totAdvRecovered = totAdvRecovered.plus(advRec);
      totNetCashPaid = totNetCashPaid.plus(netCash);

      return {
        worker_id: w.id,
        worker_code: w.code,
        worker_name: w.name,
        primary_category: w.primaryCategory,
        phone: w.phone,
        total_pcs: pcs,
        entries_count: wEntries.length,
        gross_earned: round2(gross),
        penalties: round2(penalty),
        net_earned: round2(net),
        per_piece_held: round2(perPieceHeld),
        per_lot_held: round2(perLotHeld),
        effective_held: round2(held),
        payable_balance: round2(payable),
        settled_total: round2(paid),
        advance_recovered: round2(advRec),
        net_cash_paid: round2(netCash),
        open_advance_balance: round2(wAdvBalance),
        equation_balanced: net.minus(held.plus(payable).plus(paid)).abs().lt(0.01),
        lines: wEntries.map((e) => ({
          earning_id: e.id,
          date: e.createdAt.toISOString(),
          lot_number: lotMap.get(e.lotId)?.lotNumber || '',
          product_name: prodMap.get(e.productId)?.name || '',
          stage: e.stage,
          source_type: e.sourceType,
          size_code: e.sizeCode,
          qty: e.qty,
          rate_basis: e.rateBasis,
          rate_snapshot: round2(e.rateSnapshot),
          rate_source: e.rateSource,
          rate_explain: e.rateExplain,
          gross_amount: round2(e.grossAmount),
          penalty_amount: round2(e.penaltyAmount),
          net_amount: round2(e.netAmount),
          per_piece_held: round2(e.perPieceHeldAmount),
          per_lot_held: round2(e.perLotHeldAmount),
          effective_held: round2(e.heldAmount),
          payable_amount: round2(e.payableAmount),
          paid_amount: round2(e.paidAmount),
          status: e.status,
        })),
        payments: wPayments.map((p) => ({
          payment_id: p.id,
          payment_date: p.paymentDate.toISOString(),
          payment_mode: p.paymentMode,
          reference: p.reference,
          gross_settled: round2(p.grossSettled),
          advance_recovered: round2(p.advanceRecovered),
          net_cash_paid: round2(p.totalPaid),
        })),
      };
    })
    .filter((r) => filters.workerId || r.entries_count > 0 || r.open_advance_balance > 0 || r.net_cash_paid > 0);

  const eqDiff = totNet.minus(totHeld.plus(totPayable).plus(totPaid)).abs();

  return {
    report_type: 'worker-statement',
    summary: {
      worker_count: rows.length,
      total_gross_earned: round2(totGross),
      total_penalties: round2(totPenalty),
      total_net_earned: round2(totNet),
      total_per_piece_held: round2(totPerPieceHeld),
      total_per_lot_held: round2(totPerLotHeld),
      total_effective_held: round2(totHeld),
      total_payable: round2(totPayable),
      total_paid: round2(totPaid),
      total_advance_recovered: round2(totAdvRecovered),
      total_net_cash_paid: round2(totNetCashPaid),
      equation_balanced: eqDiff.lt(0.01),
    },
    rows,
  };
}

// ===========================================================================
// REPORT 4: Product & Group Direct Labour Cost Variance Report
// ===========================================================================
export async function getLabourVarianceReport(companyId: string, filters: ReportFilter = {}) {
  const [prodRows, groupRows, grpRateRows, lotRows, ledgerRows] = await Promise.all([
    db.select().from(products).where(eq(products.companyId, companyId)),
    db.select().from(productGroups).where(eq(productGroups.companyId, companyId)),
    db.select().from(productGroupStageRates).where(and(eq(productGroupStageRates.companyId, companyId), eq(productGroupStageRates.active, true))),
    db.select().from(lots).where(eq(lots.companyId, companyId)).orderBy(desc(lots.createdAt)),
    db
      .select()
      .from(workerEarningsLedger)
      .where(and(eq(workerEarningsLedger.companyId, companyId), ne(workerEarningsLedger.status, 'REVERSED'))),
  ]);

  const groupMap = new Map(groupRows.map((g) => [g.id, g]));
  const lotMap = new Map(lotRows.map((l) => [l.id, l]));

  const filteredProds = prodRows.filter((p) => {
    if (filters.productGroupId && p.productGroupId !== filters.productGroupId) return false;
    return true;
  });

  const toDozen = (rate: string | number, basis: string): Decimal | null => {
    if (basis === 'PER_LOT') return null; // Lump-sum lot rates cannot be expressed as per-dozen directly
    const r = dec(rate);
    if (basis === 'PER_PIECE') return r.mul(12);
    return r;
  };

  let grandBaselineDoz = new Decimal(0);
  let grandTotalLabour = new Decimal(0);
  let grandReworkCost = new Decimal(0);
  let grandProducedPcs = 0;

  const rows = filteredProds
    .map((p) => {
      const grp = p.productGroupId ? groupMap.get(p.productGroupId) : undefined;
      const gRates = grp
        ? grpRateRows.filter((gr) => gr.productGroupId === grp.id)
        : [];

      const prodLots = lotRows.filter((l) => {
        if (l.productId !== p.id) return false;
        if (filters.lotId && l.id !== filters.lotId) return false;
        if (!inDateRange(l.createdAt, filters.from, filters.to)) return false;
        return true;
      });

      const prodLotIds = new Set(prodLots.map((l) => l.id));
      const prodLedger = ledgerRows.filter((e) => {
        if (!prodLotIds.has(e.lotId)) return false;
        if (filters.workerId && e.workerId !== filters.workerId) return false;
        return true;
      });

      if (prodLots.length === 0 && (filters.lotId || filters.from || filters.to || filters.workerId)) {
        return null;
      }

      // Group baseline total per dozen across product's active workflow stages
      const stages: ProductionStage[] = p.workflow.PRINTING
        ? ['CUTTING', 'PRINTING', 'STITCHING', 'PACKING']
        : ['CUTTING', 'STITCHING', 'PACKING'];

      let groupBaselineDoz = new Decimal(0);
      let hasPerLotStage = false;
      for (const st of stages) {
        const gr = gRates.find((r) => r.stage === st);
        if (gr) {
          const doz = toDozen(gr.rate, gr.rateBasis);
          if (doz === null) hasPerLotStage = true;
          else groupBaselineDoz = groupBaselineDoz.plus(doz);
        }
      }

      // Stage breakdown across filtered ledger
      const stageBreakdown = stages.map((st) => {
        const gr = gRates.find((r) => r.stage === st);
        const rawDoz = gr ? toDozen(gr.rate, gr.rateBasis) : new Decimal(0);
        const groupDoz = rawDoz ?? new Decimal(0);

        const stEntries = prodLedger.filter((e) => e.stage === st && e.sourceType === 'STAGE_OUTPUT');
        const altEntries = prodLedger.filter((e) => e.stage === st && e.sourceType === 'ALTERATION_RETURN');

        const qty = stEntries.reduce((acc, e) => acc + e.qty, 0);
        const actualCost = stEntries.reduce((acc, e) => acc.plus(dec(e.netAmount)), new Decimal(0));
        const reworkCost = altEntries.reduce((acc, e) => acc.plus(dec(e.netAmount)), new Decimal(0));

        // Average snapshotted rate across lots for this stage (excluding lump-sum PER_LOT rates from per-dozen average)
        let snapSum = new Decimal(0);
        let snapCount = 0;
        for (const l of prodLots) {
          const sr = l.snapshotRates?.find((r) => r.stage === st && !r.worker_id && !r.size_code);
          if (sr && sr.rate_basis !== 'PER_LOT') {
            snapSum = snapSum.plus(dec(sr.rate_per_dozen));
            snapCount++;
          } else if (sr && sr.rate_basis === 'PER_LOT') {
            hasPerLotStage = true;
          }
        }
        const avgSnapshotDoz = snapCount > 0 ? snapSum.div(snapCount) : groupDoz;
        const varianceDoz = avgSnapshotDoz.minus(groupDoz);
        const effectiveDoz = qty > 0 ? actualCost.plus(reworkCost).div(new Decimal(qty).div(12)) : avgSnapshotDoz;

        return {
          stage: st,
          group_baseline_per_doz: round2(groupDoz),
          snapshot_per_doz: round2(avgSnapshotDoz),
          delta_variance_per_doz: round2(varianceDoz),
          qty_processed: qty,
          stage_labour_cost: round2(actualCost),
          rework_alt_cost: round2(reworkCost),
          effective_actual_per_doz: round2(effectiveDoz),
        };
      });

      const lotDrilldown = prodLots.map((l) => {
        const lEntries = prodLedger.filter((e) => e.lotId === l.id);
        const lStageCost = lEntries.filter((e) => e.sourceType === 'STAGE_OUTPUT').reduce((a, e) => a.plus(dec(e.netAmount)), new Decimal(0));
        const lAltCost = lEntries.filter((e) => e.sourceType === 'ALTERATION_RETURN').reduce((a, e) => a.plus(dec(e.netAmount)), new Decimal(0));
        const lTotal = lStageCost.plus(lAltCost);
        const lSnapDoz = (l.snapshotRates || [])
          .filter((r) => !r.worker_id && !r.size_code)
          .reduce((a, r) => a.plus(dec(r.rate_per_dozen)), new Decimal(0));
        const lPlannedVariance = lSnapDoz.minus(groupBaselineDoz);
        const lEffectiveDoz = l.totalPieces > 0 ? lTotal.div(new Decimal(l.totalPieces).div(12)) : new Decimal(0);

        return {
          lot_id: l.id,
          lot_number: l.lotNumber,
          status: l.status,
          planned_qty: l.plannedQty,
          snapshot_per_doz: round2(lSnapDoz),
          variance_per_doz: round2(lPlannedVariance),
          stage_labour_cost: round2(lStageCost),
          rework_alt_cost: round2(lAltCost),
          total_labour_cost: round2(lTotal),
          effective_actual_per_doz: round2(lEffectiveDoz),
        };
      });

      const totalStageCost = prodLedger.filter((e) => e.sourceType === 'STAGE_OUTPUT').reduce((a, e) => a.plus(dec(e.netAmount)), new Decimal(0));
      const totalReworkCost = prodLedger.filter((e) => e.sourceType === 'ALTERATION_RETURN').reduce((a, e) => a.plus(dec(e.netAmount)), new Decimal(0));
      const totalLabour = totalStageCost.plus(totalReworkCost);
      const totalPieces = prodLots.reduce((a, l) => a + l.totalPieces, 0);

      // Weighted average snapshot per dozen from lots (fallback to stageBreakdown sum if 0 lots)
      const avgSnapshotDoz =
        lotDrilldown.length > 0
          ? lotDrilldown.reduce((a, ld) => a.plus(ld.snapshot_per_doz), new Decimal(0)).div(lotDrilldown.length)
          : stageBreakdown.reduce((a, sb) => a.plus(sb.snapshot_per_doz), new Decimal(0));
      const deltaVarianceDoz = avgSnapshotDoz.minus(groupBaselineDoz);

      const effectiveActualDoz =
        totalPieces > 0 ? totalLabour.div(new Decimal(totalPieces).div(12)) : avgSnapshotDoz;
      const effectiveActualPc = effectiveActualDoz.div(12);

      grandBaselineDoz = grandBaselineDoz.plus(groupBaselineDoz);
      grandTotalLabour = grandTotalLabour.plus(totalLabour);
      grandReworkCost = grandReworkCost.plus(totalReworkCost);
      grandProducedPcs += totalPieces;

      return {
        product_id: p.id,
        sku: p.sku,
        name: p.name,
        product_group_name: grp?.name || 'Ungrouped',
        lot_count: prodLots.length,
        total_pieces: totalPieces,
        group_baseline_per_doz: round2(groupBaselineDoz),
        snapshot_per_doz: round2(avgSnapshotDoz),
        variance_per_doz: round2(deltaVarianceDoz),
        stage_labour_cost: round2(totalStageCost),
        rework_alt_cost: round2(totalReworkCost),
        total_labour_cost: round2(totalLabour),
        effective_actual_per_doz: round2(effectiveActualDoz),
        effective_actual_per_pc: round4(effectiveActualPc),
        has_per_lot_stage: hasPerLotStage,
        stages: stageBreakdown,
        lots: lotDrilldown,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  // Verify ledger reconciliation: SUM(Lot Labour) === SUM(Worker Net Earned) with identical filters
  const prodMapLocal = new Map(prodRows.map((p) => [p.id, p]));
  const totalWorkerEarned = ledgerRows
    .filter((e) => {
      const lot = lotMap.get(e.lotId);
      const prod = prodMapLocal.get(e.productId);
      if (filters.lotId && e.lotId !== filters.lotId) return false;
      if (filters.workerId && e.workerId !== filters.workerId) return false;
      if (filters.productGroupId && (prod?.productGroupId ?? lot?.snapshotMeta?.product_group_id) !== filters.productGroupId) {
        return false;
      }
      if (lot && !inDateRange(lot.createdAt, filters.from, filters.to)) return false;
      return true;
    })
    .reduce((a, e) => a.plus(dec(e.netAmount)), new Decimal(0));

  return {
    report_type: 'labour-variance',
    summary: {
      products_count: rows.length,
      total_pieces: grandProducedPcs,
      total_labour_cost: round2(grandTotalLabour),
      total_rework_cost: round2(grandReworkCost),
      worker_earned_tie_out: round2(totalWorkerEarned),
      tie_out_balanced: grandTotalLabour.minus(totalWorkerEarned).abs().lt(0.05),
    },
    rows,
  };
}

// ===========================================================================
// REPORT 5: Active Financial Hold & Release Blocker Register
// ===========================================================================
export async function getFinancialHoldsReport(companyId: string, filters: ReportFilter = {}) {
  const [holdRows, workerRows, lotRows, prodRows] = await Promise.all([
    db.select().from(workerLotHolds).where(eq(workerLotHolds.companyId, companyId)).orderBy(desc(workerLotHolds.createdAt)),
    db.select().from(workers).where(eq(workers.companyId, companyId)),
    db.select().from(lots).where(eq(lots.companyId, companyId)),
    db.select().from(products).where(eq(products.companyId, companyId)),
  ]);

  const workerMap = new Map(workerRows.map((w) => [w.id, w]));
  const lotMap = new Map(lotRows.map((l) => [l.id, l]));
  const prodMap = new Map(prodRows.map((p) => [p.id, p]));

  const filtered = holdRows.filter((h) => {
    const w = workerMap.get(h.workerId);
    const l = lotMap.get(h.lotId);
    const p = prodMap.get(h.productId);
    if (filters.workerId && h.workerId !== filters.workerId) return false;
    if (filters.role && w?.primaryCategory !== filters.role) return false;
    if (filters.lotId && h.lotId !== filters.lotId) return false;
    if (filters.productGroupId && (p?.productGroupId ?? l?.snapshotMeta?.product_group_id) !== filters.productGroupId) {
      return false;
    }
    if (!inDateRange(h.createdAt, filters.from, filters.to)) return false;
    return true;
  });

  let sumPerPiece = new Decimal(0);
  let sumPerLot = new Decimal(0);
  let sumEffective = new Decimal(0);

  const rows = filtered.map((h) => {
    const w = workerMap.get(h.workerId);
    const l = lotMap.get(h.lotId);
    const p = prodMap.get(h.productId);
    const pp = dec(h.perPieceHoldAmount);
    const pl = dec(h.perLotHoldAmount);
    const eff = dec(h.heldAmount);

    if (h.status !== 'RELEASED') {
      sumPerPiece = sumPerPiece.plus(pp);
      sumPerLot = sumPerLot.plus(pl);
      sumEffective = sumEffective.plus(eff);
    }

    const maxProof = Decimal.max(pp, pl);
    const overlappingSaved = pp.gt(0) && pl.gt(0) ? pp.plus(pl).minus(eff) : new Decimal(0);

    return {
      hold_id: h.id,
      lot_id: h.lotId,
      lot_number: l?.lotNumber || '',
      lot_status: l?.status || '',
      worker_id: h.workerId,
      worker_code: w?.code || '',
      worker_name: w?.name || 'Unknown',
      product_name: p?.name || '',
      stage: h.stage,
      original_qty: h.originalQty,
      unresolved_qty: h.unresolvedQty,
      gross_amount: round2(h.grossAmount),
      per_piece_held: round2(pp),
      per_lot_held: round2(pl),
      effective_held: round2(eff),
      max_formula_verified: eff.minus(maxProof).abs().lt(0.02) || h.status === 'RELEASED',
      double_count_prevented: round2(overlappingSaved),
      applied_scope: h.appliedScope,
      blocker_reason: [h.perPieceReason, h.perLotReason, h.otherReason].filter(Boolean).join(' • ') || '—',
      release_condition: h.releaseCondition,
      manual_override: h.manualOverride,
      manual_release_reason: h.manualReleaseReason,
      status: h.status,
      created_at: h.createdAt.toISOString(),
    };
  });

  return {
    report_type: 'holds',
    summary: {
      total_holds: rows.length,
      active_holds: rows.filter((r) => r.status !== 'RELEASED').length,
      total_per_piece_held: round2(sumPerPiece),
      total_per_lot_held: round2(sumPerLot),
      total_effective_held: round2(sumEffective),
      overlapping_savings: round2(rows.reduce((a, r) => a.plus(r.double_count_prevented), new Decimal(0))),
    },
    rows,
  };
}

// ===========================================================================
// REPORT 6: Worker Advance Aging & Recovery Exposure Report
// ===========================================================================
export async function getAdvancesExposureReport(companyId: string, filters: ReportFilter = {}) {
  const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
  const maxPctDec = dec(company?.maxAdvanceRecoveryPct ?? '50.00');

  const [advRows, workerRows, ledgerRows] = await Promise.all([
    db.select().from(workerAdvances).where(eq(workerAdvances.companyId, companyId)).orderBy(asc(workerAdvances.advanceDate)),
    db.select().from(workers).where(eq(workers.companyId, companyId)),
    db
      .select()
      .from(workerEarningsLedger)
      .where(and(eq(workerEarningsLedger.companyId, companyId), ne(workerEarningsLedger.status, 'REVERSED'))),
  ]);

  const workerMap = new Map(workerRows.map((w) => [w.id, w]));
  const now = Date.now();

  const filteredAdvs = advRows.filter((a) => {
    const w = workerMap.get(a.workerId);
    if (filters.workerId && a.workerId !== filters.workerId) return false;
    if (filters.role && w?.primaryCategory !== filters.role) return false;
    if (!inDateRange(a.advanceDate, filters.from, filters.to)) return false;
    return true;
  });

  // Aggregate per worker
  const workerIds = Array.from(new Set(filteredAdvs.map((a) => a.workerId)));
  let totIssued = new Decimal(0);
  let totRecovered = new Decimal(0);
  let totOpen = new Decimal(0);
  let totMaxRecoverable = new Decimal(0);

  const rows = workerIds.map((wId) => {
    const w = workerMap.get(wId);
    const wAdvs = filteredAdvs.filter((a) => a.workerId === wId);
    const wPayable = ledgerRows
      .filter((e) => e.workerId === wId)
      .reduce((acc, e) => acc.plus(dec(e.payableAmount)), new Decimal(0));

    const issued = wAdvs.reduce((acc, a) => acc.plus(dec(a.amount)), new Decimal(0));
    const recovered = wAdvs.reduce((acc, a) => acc.plus(dec(a.recoveredAmount)), new Decimal(0));
    const open = wAdvs.reduce((acc, a) => acc.plus(dec(a.remainingAmount)), new Decimal(0));

    const capAmount = wPayable.mul(maxPctDec).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const maxRecoverableNow = Decimal.min(open, capAmount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const netCashAfterCap = Decimal.max(0, wPayable.minus(maxRecoverableNow)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

    const oldestOpen = wAdvs.find((a) => a.status !== 'RECOVERED');
    const daysOpen = oldestOpen ? Math.max(0, Math.floor((now - oldestOpen.advanceDate.getTime()) / 86400000)) : 0;
    const highExposure = open.gt(0) && open.gt(wPayable);

    totIssued = totIssued.plus(issued);
    totRecovered = totRecovered.plus(recovered);
    totOpen = totOpen.plus(open);
    totMaxRecoverable = totMaxRecoverable.plus(maxRecoverableNow);

    return {
      worker_id: wId,
      worker_code: w?.code || '',
      worker_name: w?.name || 'Unknown',
      primary_category: w?.primaryCategory || '',
      advances_count: wAdvs.length,
      total_issued: round2(issued),
      total_recovered: round2(recovered),
      open_balance: round2(open),
      current_payable: round2(wPayable),
      max_recovery_pct: round2(maxPctDec),
      max_recoverable_now: round2(maxRecoverableNow),
      net_cash_after_cap: round2(netCashAfterCap),
      days_open: daysOpen,
      high_exposure: highExposure,
      items: wAdvs.map((a) => ({
        advance_id: a.id,
        advance_date: a.advanceDate.toISOString(),
        amount: round2(a.amount),
        recovered_amount: round2(a.recoveredAmount),
        remaining_amount: round2(a.remainingAmount),
        payment_mode: a.paymentMode,
        reference: a.reference,
        note: a.note,
        status: a.status,
      })),
    };
  });

  return {
    report_type: 'advances',
    summary: {
      workers_with_advances: rows.length,
      max_recovery_pct: round2(maxPctDec),
      total_issued: round2(totIssued),
      total_recovered: round2(totRecovered),
      total_open_balance: round2(totOpen),
      total_max_recoverable_now: round2(totMaxRecoverable),
      high_exposure_count: rows.filter((r) => r.high_exposure).length,
    },
    rows,
  };
}

// ===========================================================================
// LEGACY / DASHBOARD COMPATIBLE SUMMARY PAYLOAD
// ===========================================================================
export async function getReportsSummary(companyId: string) {
  const [recon, wip, packing, workerStmt, variance, holds, advances] = await Promise.all([
    getReconciliationMetrics(companyId),
    getLotWipReport(companyId),
    getPackingQualityReport(companyId),
    getWorkerStatementReport(companyId),
    getLabourVarianceReport(companyId),
    getFinancialHoldsReport(companyId),
    getAdvancesExposureReport(companyId),
  ]);

  const ledger = await db
    .select()
    .from(workerEarningsLedger)
    .where(and(eq(workerEarningsLedger.companyId, companyId), ne(workerEarningsLedger.status, 'REVERSED')));

  const stages: ProductionStage[] = ['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'];
  const by_stage = stages
    .map((st) => {
      const rows = ledger.filter((e) => e.stage === st);
      return {
        stage: st,
        entries: rows.length,
        total_qty: rows.reduce((a, e) => a + e.qty, 0),
        gross_amount: round2(rows.reduce((a, e) => a.plus(dec(e.grossAmount)), new Decimal(0))),
        held_amount: round2(rows.reduce((a, e) => a.plus(dec(e.heldAmount)), new Decimal(0))),
        payable_amount: round2(rows.reduce((a, e) => a.plus(dec(e.payableAmount)), new Decimal(0))),
        paid_amount: round2(rows.reduce((a, e) => a.plus(dec(e.paidAmount)), new Decimal(0))),
      };
    })
    .filter((s) => s.entries > 0);

  return {
    reconciliation: recon,
    by_stage,
    by_product: variance.rows.map((r) => {
      const rows = ledger.filter((e) => e.productId === r.product_id);
      return {
        product_name: r.name,
        sku: r.sku,
        entries: r.lot_count,
        gross_amount: r.total_labour_cost,
        held_amount: round2(rows.reduce((a, e) => a.plus(dec(e.heldAmount)), new Decimal(0))),
        payable_amount: round2(rows.reduce((a, e) => a.plus(dec(e.payableAmount)), new Decimal(0))),
        paid_amount: round2(rows.reduce((a, e) => a.plus(dec(e.paidAmount)), new Decimal(0))),
      };
    }),
    by_lot: wip.rows.map((l) => {
      const rows = ledger.filter((e) => e.lotId === l.lot_id);
      return {
        lot_id: l.lot_id,
        lot_number: l.lot_number,
        product_name: l.product_name,
        cutter_name: l.cutter_name,
        status: l.status,
        planned_qty: l.planned_qty,
        total_pieces: l.planned_qty,
        total_dozens: round4(l.planned_qty / 12),
        gross_amount: round2(rows.reduce((a, e) => a.plus(dec(e.grossAmount)), new Decimal(0))),
        net_amount: l.labour_cost,
        held_amount: round2(rows.reduce((a, e) => a.plus(dec(e.heldAmount)), new Decimal(0))),
        payable_amount: round2(rows.reduce((a, e) => a.plus(dec(e.payableAmount)), new Decimal(0))),
        paid_amount: round2(rows.reduce((a, e) => a.plus(dec(e.paidAmount)), new Decimal(0))),
        packer_outstanding: l.packer_outstanding,
        pending_alteration: l.open_alteration_qty,
        defective_pieces: l.defective_qty,
      };
    }),
    by_worker: workerStmt.rows.map((w) => ({
      worker_id: w.worker_id,
      code: w.worker_code,
      name: w.worker_name,
      primary_category: w.primary_category,
      total_earned: w.net_earned,
      total_held: w.effective_held,
      total_payable: w.payable_balance,
      total_paid: w.settled_total,
      advance_balance: w.open_advance_balance,
      piece_balance: packing.packer_balances
        .filter((b) => b.packer_name === w.worker_name)
        .reduce((a, b) => a + b.outstanding_qty, 0),
    })),
    packer_balances: packing.packer_balances,
    reports: {
      lot_wip: wip,
      packing_quality: packing,
      worker_statement: workerStmt,
      labour_variance: variance,
      holds,
      advances,
    },
  };
}

export function buildReportCsv(reportType: string, data: Record<string, unknown>): { filename: string; csv: string } {
  const rows = Array.isArray(data.rows) ? (data.rows as Array<Record<string, unknown>>) : [];
  if (reportType === 'lot-wip') {
    return {
      filename: 'nexus-lot-wip-report.csv',
      csv: toUtf8BomCsv(
        ['Lot Number', 'Product', 'SKU', 'Group', 'Cutter', 'Status', 'Planned', 'Cutting', 'Printing', 'Stitching', 'Pack Input', 'Pack Accepted', 'Packer Held', 'Open Alt', 'Defective', 'Bottleneck', 'Days Open', 'Labour Cost (INR)'],
        rows.map((r) => [
          r.lot_number, r.product_name, r.product_sku, r.product_group_name, r.cutter_name, r.status,
          r.planned_qty, r.cutting_qty, r.printing_applicable ? r.printing_qty : 'N/A',
          r.stitching_qty, r.packing_input_qty, r.packing_accepted_qty, r.packer_outstanding,
          r.open_alteration_qty, r.defective_qty, r.bottleneck, r.days_open, r.labour_cost,
        ])
      ),
    };
  }
  if (reportType === 'packing-quality') {
    return {
      filename: 'nexus-packing-quality-report.csv',
      csv: toUtf8BomCsv(
        ['Date', 'Lot', 'Product', 'Size', 'Packer', 'Stitcher', 'Input', 'Accepted', 'Alteration', 'Defective', 'Alt %', 'Defect %', 'Alt Reason', 'Defect Reason', 'Penalty (INR)', 'Packer Wage (INR)'],
        rows.map((r) => [
          r.date, r.lot_number, r.product_name, r.size_code, r.packer_name, r.stitcher_name,
          r.input_qty, r.accepted_qty, r.alteration_qty, r.defective_qty, r.alteration_pct, r.defect_pct,
          r.alteration_reason, r.defect_reason, r.defect_penalty_amount, r.packer_wage,
        ])
      ),
    };
  }
  if (reportType === 'worker-statement') {
    return {
      filename: 'nexus-worker-statement-report.csv',
      csv: toUtf8BomCsv(
        ['Worker Code', 'Worker Name', 'Category', 'Pieces', 'Gross Earned', 'Penalties', 'Net Earned', 'Per-Piece Held', 'Per-Lot Held', 'Effective Held', 'Payable', 'Settled Total', 'Advance Recovered', 'Net Cash Paid', 'Open Advance'],
        rows.map((r) => [
          r.worker_code, r.worker_name, r.primary_category, r.total_pcs, r.gross_earned, r.penalties,
          r.net_earned, r.per_piece_held, r.per_lot_held, r.effective_held, r.payable_balance,
          r.settled_total, r.advance_recovered, r.net_cash_paid, r.open_advance_balance,
        ])
      ),
    };
  }
  if (reportType === 'labour-variance') {
    return {
      filename: 'nexus-labour-variance-report.csv',
      csv: toUtf8BomCsv(
        ['SKU', 'Product Name', 'Group', 'Lots', 'Total Pcs', 'Group Baseline (/doz)', 'Snapshot (/doz)', 'Variance (/doz)', 'Stage Labour (INR)', 'Rework/Alt (INR)', 'Total Labour (INR)', 'Effective Actual (/doz)', 'Effective Actual (/pc)'],
        rows.map((r) => [
          r.sku, r.name, r.product_group_name, r.lot_count, r.total_pieces, r.group_baseline_per_doz,
          r.snapshot_per_doz, r.variance_per_doz, r.stage_labour_cost, r.rework_alt_cost,
          r.total_labour_cost, r.effective_actual_per_doz, r.effective_actual_per_pc,
        ])
      ),
    };
  }
  if (reportType === 'holds') {
    return {
      filename: 'nexus-financial-holds-report.csv',
      csv: toUtf8BomCsv(
        ['Hold ID', 'Lot', 'Lot Status', 'Worker', 'Product', 'Stage', 'Unresolved Pcs', 'Gross (INR)', 'Per-Piece Held', 'Per-Lot Held', 'Effective Held', 'Scope Override', 'Blocker Reason', 'Release Condition', 'Status'],
        rows.map((r) => [
          r.hold_id, r.lot_number, r.lot_status, r.worker_name, r.product_name, r.stage,
          r.unresolved_qty, r.gross_amount, r.per_piece_held, r.per_lot_held, r.effective_held,
          r.applied_scope, r.blocker_reason, r.release_condition, r.status,
        ])
      ),
    };
  }
  return {
    filename: 'nexus-advances-exposure-report.csv',
    csv: toUtf8BomCsv(
      ['Worker Code', 'Worker Name', 'Category', 'Advances Count', 'Total Issued', 'Recovered', 'Open Balance', 'Current Payable', 'Max Recovery %', 'Max Recoverable Now', 'Net Cash After Cap', 'Days Open', 'High Exposure'],
      rows.map((r) => [
        r.worker_code, r.worker_name, r.primary_category, r.advances_count, r.total_issued,
        r.total_recovered, r.open_balance, r.current_payable, r.max_recovery_pct, r.max_recoverable_now,
        r.net_cash_after_cap, r.days_open, r.high_exposure ? 'YES' : 'NO',
      ])
    ),
  };
}
