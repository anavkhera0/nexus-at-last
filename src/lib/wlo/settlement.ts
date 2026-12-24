import Decimal from 'decimal.js';
import { dec, round2 } from './rates.ts';

export interface SettlementEarningRow {
  id: string;
  payableAmount: string | number;
  paidAmount: string | number;
  heldAmount: string | number;
}

export interface SettlementAdvanceRow {
  id: string;
  remainingAmount: string | number;
  recoveredAmount: string | number;
}

export interface PlannedSettlementResult {
  cashPaid: number;
  advanceRecovered: number;
  grossSettled: number;
  maxAllowedRecovery: number;
  earningAllocations: Array<{
    earning_id: string;
    settled: number;
    nextPaidAmount: number;
    nextPayableAmount: number;
    nextStatus: 'PARTIALLY_PAID' | 'PAID';
  }>;
  advanceAllocations: Array<{
    advance_id: string;
    recovered: number;
    nextRecoveredAmount: number;
    nextRemainingAmount: number;
    nextStatus: 'PARTIALLY_RECOVERED' | 'RECOVERED';
  }>;
  nextWorkerAdvanceBalance: number;
}

export class SettlementValidationError extends Error {
  constructor(
    message: string,
    public readonly code: string
  ) {
    super(message);
  }
}

export function planWorkerPaymentSettlement(params: {
  cashPaid: string | number;
  advanceRecovered: string | number;
  maxAdvanceRecoveryPct: string | number;
  allowPartialPayments: boolean;
  allowRecoveryOverride?: boolean;
  earningRows: SettlementEarningRow[];
  openAdvanceRows: SettlementAdvanceRow[];
}): PlannedSettlementResult {
  const cashDec = dec(params.cashPaid).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const advRecDec = dec(params.advanceRecovered).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  if (cashDec.lt(0) || advRecDec.lt(0)) {
    throw new SettlementValidationError('Cash paid and advance recovery cannot be negative', 'NEGATIVE_PAYMENT');
  }

  const grossSettledDec = cashDec.plus(advRecDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (grossSettledDec.lte(0)) {
    throw new SettlementValidationError('Total payment + advance recovery must exceed ₹0.00', 'ZERO_PAYMENT');
  }

  const totalPayableDec = params.earningRows
    .reduce((acc, row) => acc.plus(dec(row.payableAmount)), new Decimal(0))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  if (totalPayableDec.lte(0)) {
    throw new SettlementValidationError('Worker has no payable balance available for settlement', 'NO_PAYABLE_BALANCE');
  }

  if (grossSettledDec.gt(totalPayableDec)) {
    throw new SettlementValidationError(
      `Gross settlement (₹${grossSettledDec.toFixed(2)}) exceeds available payable balance (₹${totalPayableDec.toFixed(2)})`,
      'PAYABLE_EXCEEDED'
    );
  }

  if (!params.allowPartialPayments && grossSettledDec.lt(totalPayableDec)) {
    throw new SettlementValidationError(
      `Partial payments are disabled for this company. Full payable amount of ₹${totalPayableDec.toFixed(2)} must be settled.`,
      'PARTIAL_PAYMENT_DISABLED'
    );
  }

  const openAdvanceDec = params.openAdvanceRows
    .reduce((acc, row) => acc.plus(dec(row.remainingAmount)), new Decimal(0))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  if (advRecDec.gt(openAdvanceDec)) {
    throw new SettlementValidationError(
      `Advance recovery (₹${advRecDec.toFixed(2)}) exceeds worker's open advance balance (₹${openAdvanceDec.toFixed(2)})`,
      'ADVANCE_BALANCE_EXCEEDED'
    );
  }

  const maxPctDec = dec(params.maxAdvanceRecoveryPct);
  const maxAllowedRecoveryDec = grossSettledDec.mul(maxPctDec).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  if (advRecDec.gt(maxAllowedRecoveryDec) && !params.allowRecoveryOverride) {
    throw new SettlementValidationError(
      `Advance recovery ₹${advRecDec.toFixed(2)} exceeds ${maxPctDec.toFixed(0)}% cap (Max ₹${maxAllowedRecoveryDec.toFixed(2)}) without supervisor override`,
      'ADVANCE_RECOVERY_CAP_EXCEEDED'
    );
  }

  // Allocate gross settlement across earning rows FIFO
  let remToSettle = grossSettledDec;
  const earningAllocations: PlannedSettlementResult['earningAllocations'] = [];
  for (const row of params.earningRows) {
    if (remToSettle.lte(0)) break;
    const rowPayable = dec(row.payableAmount);
    if (rowPayable.lte(0)) continue;

    const take = Decimal.min(remToSettle, rowPayable).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (take.lte(0)) continue;

    const nextPaid = dec(row.paidAmount).plus(take).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const nextPayable = Decimal.max(0, rowPayable.minus(take)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const rowHeld = dec(row.heldAmount);
    const nextStatus: 'PARTIALLY_PAID' | 'PAID' = nextPayable.lte(0) && rowHeld.lte(0) ? 'PAID' : 'PARTIALLY_PAID';

    earningAllocations.push({
      earning_id: row.id,
      settled: round2(take),
      nextPaidAmount: round2(nextPaid),
      nextPayableAmount: round2(nextPayable),
      nextStatus,
    });
    remToSettle = remToSettle.minus(take).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }

  // Allocate advance recovery across open advance rows FIFO
  let remToRecover = advRecDec;
  const advanceAllocations: PlannedSettlementResult['advanceAllocations'] = [];
  for (const adv of params.openAdvanceRows) {
    if (remToRecover.lte(0)) break;
    const remAdv = dec(adv.remainingAmount);
    if (remAdv.lte(0)) continue;

    const take = Decimal.min(remToRecover, remAdv).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (take.lte(0)) continue;

    const nextRecovered = dec(adv.recoveredAmount).plus(take).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const nextRemaining = Decimal.max(0, remAdv.minus(take)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const nextStatus: 'PARTIALLY_RECOVERED' | 'RECOVERED' = nextRemaining.lte(0) ? 'RECOVERED' : 'PARTIALLY_RECOVERED';

    advanceAllocations.push({
      advance_id: adv.id,
      recovered: round2(take),
      nextRecoveredAmount: round2(nextRecovered),
      nextRemainingAmount: round2(nextRemaining),
      nextStatus,
    });
    remToRecover = remToRecover.minus(take).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }

  return {
    cashPaid: round2(cashDec),
    advanceRecovered: round2(advRecDec),
    grossSettled: round2(grossSettledDec),
    maxAllowedRecovery: round2(maxAllowedRecoveryDec),
    earningAllocations,
    advanceAllocations,
    nextWorkerAdvanceBalance: round2(Decimal.max(0, openAdvanceDec.minus(advRecDec))),
  };
}
