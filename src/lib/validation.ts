import type { ProductionStage, RateBasis } from '../types';

export function formatCurrency(amount: number, currency = 'INR'): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(safe);
  } catch {
    return `₹${safe.toFixed(2)}`;
  }
}

export function formatNumber(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return new Intl.NumberFormat('en-IN').format(safe);
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

export function normalizeShortCode(input: string): string {
  return input.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 12);
}

export function isValidShortCode(input: string): boolean {
  const norm = normalizeShortCode(input);
  return norm.length >= 2 && norm.length <= 12;
}

export function isValidEmail(email: string): boolean {
  if (!email.trim()) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

export function calculateStageEarnings(qty: number, rate: number, basis: RateBasis): number {
  if (rate <= 0) return 0;
  if (qty <= 0 && basis !== 'PER_LOT') return 0;
  const raw = basis === 'PER_PIECE' ? qty * rate : basis === 'PER_DOZEN' ? (qty / 12) * rate : rate;
  return Math.round((raw + Number.EPSILON) * 100) / 100;
}

/**
 * Safe recursive-descent arithmetic evaluator (no eval/Function!).
 * Accepts plain numbers or calculator expressions like "=12*20", "100+25", "(24*5)/12".
 */
export function evaluateCalcExpression(rawInput: string): { ok: boolean; value: number; error?: string } {
  const cleaned = rawInput.trim().replace(/^=/, '').replace(/\s+/g, '');
  if (!cleaned) return { ok: false, value: 0, error: 'Empty input' };
  if (!/^[0-9+\-*/().]+$/.test(cleaned)) {
    return { ok: false, value: 0, error: 'Only digits and + - * / ( ) are allowed' };
  }

  let pos = 0;
  const peek = () => cleaned[pos] ?? '';
  const consume = () => cleaned[pos++];

  const parseNumber = (): number => {
    const start = pos;
    let dots = 0;
    while (pos < cleaned.length && ((cleaned[pos] >= '0' && cleaned[pos] <= '9') || cleaned[pos] === '.')) {
      if (cleaned[pos] === '.') dots++;
      if (dots > 1) throw new Error('Malformed decimal number');
      pos++;
    }
    if (start === pos) throw new Error('Expected number');
    const n = Number(cleaned.slice(start, pos));
    if (!Number.isFinite(n)) throw new Error('Invalid number');
    return n;
  };

  const parseFactor = (): number => {
    if (peek() === '+') {
      consume();
      return parseFactor();
    }
    if (peek() === '-') {
      consume();
      return -parseFactor();
    }
    if (peek() === '(') {
      consume();
      const val = parseExpr();
      if (consume() !== ')') throw new Error('Unmatched parenthesis');
      return val;
    }
    return parseNumber();
  };

  const parseTerm = (): number => {
    let left = parseFactor();
    while (peek() === '*' || peek() === '/') {
      const op = consume();
      const right = parseFactor();
      if (op === '*') left *= right;
      else {
        if (right === 0) throw new Error('Division by zero');
        left /= right;
      }
    }
    return left;
  };

  const parseExpr = (): number => {
    let left = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = consume();
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };

  try {
    const result = parseExpr();
    if (pos !== cleaned.length) {
      return { ok: false, value: 0, error: 'Unexpected trailing character' };
    }
    if (!Number.isFinite(result)) {
      return { ok: false, value: 0, error: 'Result is not finite' };
    }
    const rounded = Math.round((result + Number.EPSILON) * 10000) / 10000;
    return { ok: true, value: rounded };
  } catch (err) {
    return { ok: false, value: 0, error: err instanceof Error ? err.message : 'Invalid expression' };
  }
}

export function extractLotNumericPart(lotNumber: string): number | null {
  const matches = lotNumber.trim().match(/\d+/g);
  if (!matches || matches.length === 0) return null;
  const num = Number(matches[matches.length - 1]);
  return Number.isFinite(num) ? num : null;
}

export interface CutterCandidate {
  worker_id: string;
  name: string;
  primary_category: string;
  active: number;
  cutter_lot_range_start?: number | null;
  cutter_lot_range_end?: number | null;
}

export function findMatchingCutter<T extends CutterCandidate>(lotNumber: string, workers: T[]): T | null {
  const lotNum = extractLotNumericPart(lotNumber);
  if (lotNum === null) return null;
  return (
    workers.find(
      (w) =>
        w.active === 1 &&
        w.primary_category === 'CUTTER' &&
        w.cutter_lot_range_start !== null &&
        w.cutter_lot_range_start !== undefined &&
        w.cutter_lot_range_end !== null &&
        w.cutter_lot_range_end !== undefined &&
        lotNum >= Number(w.cutter_lot_range_start) &&
        lotNum <= Number(w.cutter_lot_range_end)
    ) ?? null
  );
}

export function computeSizeQuantitiesSummary(sizeMap: Record<string, number>): {
  totalPieces: number;
  totalDozens: number;
} {
  let totalPieces = 0;
  for (const qty of Object.values(sizeMap)) {
    const clean = Math.max(0, Math.floor(Number(qty) || 0));
    totalPieces += clean;
  }
  const totalDozens = Math.round(((totalPieces / 12) + Number.EPSILON) * 100) / 100;
  return { totalPieces, totalDozens };
}

export function distributeTotalAcrossSizes(
  sizes: string[],
  totalPieces: number,
  mode: 'EVEN' | 'PERCENTAGE' | 'CUSTOM',
  weights: Record<string, number> = {}
): Record<string, number> {
  const cleanTotal = Math.max(0, Math.floor(Number(totalPieces) || 0));
  const out: Record<string, number> = {};
  if (sizes.length === 0 || cleanTotal === 0) {
    for (const s of sizes) out[s] = 0;
    return out;
  }

  if (mode === 'EVEN') {
    const base = Math.floor(cleanTotal / sizes.length);
    let rem = cleanTotal - base * sizes.length;
    sizes.forEach((s) => {
      out[s] = base + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
    });
    return out;
  }

  const rawWeights = sizes.map((s) => Math.max(0, Number(weights[s]) || 0));
  const sumWeights = rawWeights.reduce((a, b) => a + b, 0);
  if (sumWeights <= 0) {
    return distributeTotalAcrossSizes(sizes, cleanTotal, 'EVEN');
  }

  let allocated = 0;
  const remainders: Array<{ size: string; frac: number }> = [];
  sizes.forEach((s, i) => {
    const exact = (rawWeights[i] / sumWeights) * cleanTotal;
    const floored = Math.floor(exact);
    out[s] = floored;
    allocated += floored;
    remainders.push({ size: s, frac: exact - floored });
  });

  remainders.sort((a, b) => b.frac - a.frac);
  let left = cleanTotal - allocated;
  for (let i = 0; i < remainders.length && left > 0; i++) {
    out[remainders[i].size] += 1;
    left--;
  }
  return out;
}

export function validatePackingSplit(
  assignedQty: number,
  acceptedQty: number,
  alterationQty: number,
  defectiveQty: number
): { valid: boolean; remaining: number; error: string | null } {
  const assigned = Math.floor(Number(assignedQty) || 0);
  const acc = Math.floor(Number(acceptedQty) || 0);
  const alt = Math.floor(Number(alterationQty) || 0);
  const def = Math.floor(Number(defectiveQty) || 0);
  if (assigned <= 0) return { valid: false, remaining: 0, error: 'Assigned qty must be positive' };
  if (acc < 0 || alt < 0 || def < 0) return { valid: false, remaining: 0, error: 'Quantities cannot be negative' };
  const remaining = assigned - (acc + alt + def);
  if (remaining !== 0) {
    return {
      valid: false,
      remaining,
      error: `Split sum (${acc + alt + def}) must equal Assigned (${assigned}) — ${remaining > 0 ? `${remaining} remaining` : `${Math.abs(remaining)} over`}`,
    };
  }
  return { valid: true, remaining: 0, error: null };
}

export function computeStandardLabourCost(
  rates: Array<{ stage: ProductionStage; rate_basis: RateBasis; rate: number; worker_id?: string | null; size_code?: string | null }>,
  printingApplicable: boolean
): { perPiece: number; perDozen: number; perLotOnly: number; missingStages: ProductionStage[] } {
  const reqStages: ProductionStage[] = printingApplicable
    ? ['CUTTING', 'PRINTING', 'STITCHING', 'PACKING']
    : ['CUTTING', 'STITCHING', 'PACKING'];
  let perPiece = 0;
  let perLotOnly = 0;
  const missingStages: ProductionStage[] = [];

  for (const st of reqStages) {
    const match =
      rates.find((r) => r.stage === st && r.rate > 0 && !r.worker_id && !r.size_code) ||
      rates.find((r) => r.stage === st && r.rate > 0);
    if (!match) {
      missingStages.push(st);
    } else if (match.rate_basis === 'PER_PIECE') {
      perPiece += match.rate;
    } else if (match.rate_basis === 'PER_DOZEN') {
      perPiece += match.rate / 12;
    } else if (match.rate_basis === 'PER_LOT') {
      perLotOnly += match.rate;
    }
  }

  return {
    perPiece: Math.round((perPiece + Number.EPSILON) * 100) / 100,
    perDozen: Math.round((perPiece * 12 + Number.EPSILON) * 100) / 100,
    perLotOnly: Math.round((perLotOnly + Number.EPSILON) * 100) / 100,
    missingStages,
  };
}

export function parseProductsCsv(csvText: string): Array<{ sku: string; name: string; category: string; sizes: string[]; selling_price: number }> {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  const startIdx = lines[0].toLowerCase().includes('sku') ? 1 : 0;
  const result: Array<{ sku: string; name: string; category: string; sizes: string[]; selling_price: number }> = [];
  for (let i = startIdx; i < lines.length; i++) {
    const parts = lines[i].split(',').map((p) => p.trim());
    if (!parts[0] || !parts[1]) continue;
    result.push({
      sku: parts[0].toUpperCase(),
      name: parts[1],
      category: parts[2] || 'Finished Goods',
      sizes: parts[3] ? parts[3].split('|').map((s) => s.trim()).filter(Boolean) : ['S', 'M', 'L', 'XL'],
      selling_price: Number(parts[4] || 0) || 0,
    });
  }
  return result;
}

export function categoryLabel(category: string): string {
  switch (category) {
    case 'CUTTER':
      return 'Cutter';
    case 'PRINTING_WORKER':
      return 'Printing Worker';
    case 'STITCHER':
      return 'Stitcher';
    case 'PACKER':
      return 'Packer';
    default:
      return category;
  }
}

export function stageLabel(stage: string): string {
  switch (stage) {
    case 'CUTTING':
      return 'Cutting';
    case 'PRINTING':
      return 'Printing';
    case 'STITCHING':
      return 'Stitching';
    case 'PACKING':
      return 'Packing';
    default:
      return stage;
  }
}

export function basisLabel(basis: string): string {
  switch (basis) {
    case 'PER_PIECE':
      return 'Per Piece';
    case 'PER_DOZEN':
      return 'Per Dozen';
    case 'PER_LOT':
      return 'Per Lot';
    default:
      return basis;
  }
}

export function convertRateDisplay(amount: number, fromBasis: RateBasis, toBasis: RateBasis): number {
  const val = Number(amount || 0);
  if (fromBasis === toBasis) return Math.round((val + Number.EPSILON) * 100) / 100;
  if (fromBasis === 'PER_LOT' || toBasis === 'PER_LOT') return Math.round((val + Number.EPSILON) * 100) / 100;
  if (fromBasis === 'PER_DOZEN' && toBasis === 'PER_PIECE') return Math.round(((val / 12) + Number.EPSILON) * 100) / 100;
  if (fromBasis === 'PER_PIECE' && toBasis === 'PER_DOZEN') return Math.round(((val * 12) + Number.EPSILON) * 100) / 100;
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

export function formatRatePair(rate: number, basis: RateBasis): string {
  const clean = Math.round((Number(rate || 0) + Number.EPSILON) * 100) / 100;
  if (basis === 'PER_LOT') return `₹${clean}/lot`;
  if (basis === 'PER_DOZEN') {
    const pc = convertRateDisplay(clean, 'PER_DOZEN', 'PER_PIECE');
    return `₹${clean}/doz (₹${pc}/pc)`;
  }
  const doz = convertRateDisplay(clean, 'PER_PIECE', 'PER_DOZEN');
  return `₹${clean}/pc (₹${doz}/doz)`;
}

export function exportToCsv(filename: string, headers: string[], rows: Array<Array<string | number | boolean | null | undefined>>): void {
  const escape = (val: string | number | boolean | null | undefined) => {
    const str = val === null || val === undefined ? '' : String(val);
    if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
    return str;
  };
  const lines = [headers.map(escape).join(','), ...rows.map((r) => r.map(escape).join(','))];
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function getProductOrderedSizes(product: {
  size_mode?: string | null;
  custom_sizes?: string[] | null;
  sizes?: string[] | null;
}): string[] {
  const list =
    product.size_mode === 'CUSTOM' && Array.isArray(product.custom_sizes) && product.custom_sizes.length > 0
      ? product.custom_sizes
      : Array.isArray(product.sizes)
      ? product.sizes
      : [];
  return Array.from(new Set(list.map((s) => String(s).trim()).filter(Boolean)));
}
