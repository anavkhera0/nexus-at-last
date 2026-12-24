import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ensureDir, getCompaniesDir, resolveSafeCompanyDbPath } from '../config';
import { InstallationDb } from './installationDb';

export const CURRENT_COMPANY_SCHEMA_VERSION = 3;

export const COMPANY_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS company_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  legal_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  trade_name TEXT DEFAULT '',
  short_code TEXT NOT NULL,
  business_type TEXT NOT NULL DEFAULT 'Garment Manufacturing',
  industry TEXT NOT NULL DEFAULT 'Apparel & Textiles',
  phone TEXT DEFAULT '',
  email TEXT DEFAULT '',
  website TEXT DEFAULT '',
  country TEXT NOT NULL DEFAULT 'India',
  state TEXT DEFAULT '',
  city TEXT DEFAULT '',
  address TEXT DEFAULT '',
  postal_code TEXT DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS company_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  base_currency TEXT NOT NULL DEFAULT 'INR',
  fy_start TEXT NOT NULL DEFAULT '04-01',
  fy_end TEXT NOT NULL DEFAULT '03-31',
  time_zone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  default_payment_terms_days INTEGER NOT NULL DEFAULT 15,
  decimal_precision INTEGER NOT NULL DEFAULT 2,
  lot_prefix TEXT NOT NULL DEFAULT 'LOT',
  sku_prefix TEXT NOT NULL DEFAULT 'SKU',
  next_lot_seq INTEGER NOT NULL DEFAULT 68,
  next_sku_seq INTEGER NOT NULL DEFAULT 1,
  cutter_min_size TEXT NOT NULL DEFAULT '22/26',
  cutter_max_size TEXT NOT NULL DEFAULT '34/38',
  per_piece_hold_enabled INTEGER NOT NULL DEFAULT 1,
  per_lot_hold_enabled INTEGER NOT NULL DEFAULT 0,
  hold_effective_date TEXT NOT NULL,
  payment_modes_json TEXT NOT NULL DEFAULT '["Cash","Bank","UPI"]',
  allow_partial_payments INTEGER NOT NULL DEFAULT 1,
  auto_advance_recovery INTEGER NOT NULL DEFAULT 0,
  max_advance_recovery_pct INTEGER NOT NULL DEFAULT 50,
  date_format TEXT NOT NULL DEFAULT 'DD-MMM-YYYY',
  cutter_range_mode TEXT NOT NULL DEFAULT 'WARN',
  require_stage_confirmation INTEGER NOT NULL DEFAULT 1,
  packing_split_strict INTEGER NOT NULL DEFAULT 1,
  partial_return_enabled INTEGER NOT NULL DEFAULT 1,
  reinspection_required INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hold_rule_overrides (
  override_id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('CATEGORY', 'STAGE', 'PRODUCT', 'WORKER')),
  scope_id TEXT NOT NULL,
  scope_label TEXT NOT NULL,
  per_piece_hold_enabled INTEGER CHECK (per_piece_hold_enabled IN (0, 1)),
  per_lot_hold_enabled INTEGER CHECK (per_lot_hold_enabled IN (0, 1)),
  effective_date TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (scope_type, scope_id)
);

CREATE TABLE IF NOT EXISTS product_groups (
  product_group_id TEXT PRIMARY KEY,
  code TEXT UNIQUE,
  name TEXT NOT NULL UNIQUE,
  description TEXT DEFAULT '',
  default_size_group_id TEXT REFERENCES size_groups(size_group_id),
  default_workflow_json TEXT NOT NULL DEFAULT '{"CUTTING":true,"PRINTING":true,"STITCHING":true,"PACKING":true}',
  default_alteration_hold_enabled INTEGER NOT NULL DEFAULT 1 CHECK (default_alteration_hold_enabled IN (0, 1)),
  default_alteration_hold_qty_cap INTEGER,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_group_rates (
  group_rate_id TEXT PRIMARY KEY,
  product_group_id TEXT NOT NULL REFERENCES product_groups(product_group_id),
  stage TEXT NOT NULL CHECK (stage IN ('CUTTING', 'PRINTING', 'STITCHING', 'PACKING')),
  worker_category TEXT NOT NULL CHECK (worker_category IN ('CUTTER', 'PRINTING_WORKER', 'STITCHER', 'PACKER')),
  rate_basis TEXT NOT NULL CHECK (rate_basis IN ('PER_PIECE', 'PER_DOZEN', 'PER_LOT')),
  rate REAL NOT NULL CHECK (rate > 0),
  alteration_rate REAL DEFAULT 0,
  effective_from TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_types (
  product_type_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS brands (
  brand_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS size_groups (
  size_group_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT DEFAULT '',
  display_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sizes (
  size_id TEXT PRIMARY KEY,
  size_group_id TEXT NOT NULL REFERENCES size_groups(size_group_id),
  name TEXT NOT NULL,
  display_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (size_group_id, name)
);

CREATE TABLE IF NOT EXISTS reason_masters (
  reason_id TEXT PRIMARY KEY,
  reason_type TEXT NOT NULL CHECK (reason_type IN ('ALTERATION', 'DEFECT', 'HOLD_RELEASE', 'ADJUSTMENT')),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  penalty_mode TEXT NOT NULL DEFAULT 'NONE' CHECK (penalty_mode IN ('NONE', 'FIXED', 'PER_PIECE')),
  penalty_amount REAL NOT NULL DEFAULT 0 CHECK (penalty_amount >= 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  product_id TEXT PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE,
  product_code TEXT UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Finished Goods',
  unit TEXT NOT NULL DEFAULT 'PCS',
  product_group_id TEXT REFERENCES product_groups(product_group_id),
  product_type_id TEXT REFERENCES product_types(product_type_id),
  brand_id TEXT REFERENCES brands(brand_id),
  size_group_id TEXT REFERENCES size_groups(size_group_id),
  size_group_name TEXT NOT NULL DEFAULT 'Custom',
  size_mode TEXT NOT NULL DEFAULT 'SIZE_GROUP' CHECK (size_mode IN ('SIZE_GROUP', 'CUSTOM')),
  custom_sizes_json TEXT NOT NULL DEFAULT '[]',
  sizes_json TEXT NOT NULL DEFAULT '["S","M","L","XL"]',
  selling_price REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('DRAFT', 'ACTIVE', 'INACTIVE')),
  printing_applicable INTEGER NOT NULL DEFAULT 1 CHECK (printing_applicable IN (0, 1)),
  workflow_json TEXT NOT NULL DEFAULT '{"CUTTING":true,"PRINTING":true,"STITCHING":true,"PACKING":true}',
  workflow_inherited INTEGER NOT NULL DEFAULT 1 CHECK (workflow_inherited IN (0, 1)),
  alteration_hold_enabled INTEGER NOT NULL DEFAULT 1 CHECK (alteration_hold_enabled IN (0, 1)),
  alteration_hold_qty_cap INTEGER,
  notes TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workers (
  worker_id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  primary_category TEXT NOT NULL CHECK (primary_category IN ('CUTTER', 'PRINTING_WORKER', 'STITCHER', 'PACKER')),
  eligible_stages_json TEXT NOT NULL,
  phone TEXT DEFAULT '',
  cutter_lot_range_start INTEGER,
  cutter_lot_range_end INTEGER,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_worker_rates (
  rate_id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(product_id),
  stage TEXT NOT NULL CHECK (stage IN ('CUTTING', 'PRINTING', 'STITCHING', 'PACKING')),
  worker_category TEXT NOT NULL CHECK (worker_category IN ('CUTTER', 'PRINTING_WORKER', 'STITCHER', 'PACKER')),
  worker_id TEXT REFERENCES workers(worker_id),
  size_code TEXT,
  rate_basis TEXT NOT NULL CHECK (rate_basis IN ('PER_PIECE', 'PER_DOZEN', 'PER_LOT')),
  rate REAL NOT NULL DEFAULT 0 CHECK (rate >= 0),
  pricing_mode TEXT NOT NULL DEFAULT 'FIXED_OVERRIDE' CHECK (pricing_mode IN ('INHERIT_GROUP', 'GROUP_DELTA', 'FIXED_OVERRIDE')),
  delta_amount REAL NOT NULL DEFAULT 0,
  delta_basis TEXT CHECK (delta_basis IN ('PER_PIECE', 'PER_DOZEN', 'PER_LOT') OR delta_basis IS NULL),
  override_reason TEXT DEFAULT '',
  alteration_rate REAL,
  effective_from TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  currency TEXT NOT NULL DEFAULT 'INR',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lots (
  lot_id TEXT PRIMARY KEY,
  lot_number TEXT NOT NULL UNIQUE,
  product_id TEXT NOT NULL REFERENCES products(product_id),
  cutter_id TEXT REFERENCES workers(worker_id),
  status TEXT NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED', 'IN_PROGRESS', 'COMPLETED', 'CLOSED')),
  planned_qty INTEGER NOT NULL CHECK (planned_qty > 0),
  total_pieces INTEGER NOT NULL DEFAULT 0,
  total_dozens REAL NOT NULL DEFAULT 0,
  sizes_json TEXT NOT NULL,
  rate_snapshot_json TEXT NOT NULL,
  material_reconciled INTEGER NOT NULL DEFAULT 0 CHECK (material_reconciled IN (0, 1)),
  defects_resolved INTEGER NOT NULL DEFAULT 1 CHECK (defects_resolved IN (0, 1)),
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS lot_stage_assignments (
  assignment_id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  lot_id TEXT NOT NULL REFERENCES lots(lot_id),
  product_id TEXT NOT NULL REFERENCES products(product_id),
  stage TEXT NOT NULL CHECK (stage IN ('CUTTING', 'PRINTING', 'STITCHING', 'PACKING')),
  worker_id TEXT NOT NULL REFERENCES workers(worker_id),
  size_code TEXT NOT NULL DEFAULT 'ALL',
  assigned_qty INTEGER NOT NULL CHECK (assigned_qty > 0),
  eligible_qty INTEGER NOT NULL CHECK (eligible_qty >= 0),
  rejected_qty INTEGER NOT NULL DEFAULT 0 CHECK (rejected_qty >= 0),
  accepted_qty INTEGER NOT NULL DEFAULT 0 CHECK (accepted_qty >= 0),
  alteration_qty INTEGER NOT NULL DEFAULT 0 CHECK (alteration_qty >= 0),
  defective_qty INTEGER NOT NULL DEFAULT 0 CHECK (defective_qty >= 0),
  rate_basis_snapshot TEXT NOT NULL CHECK (rate_basis_snapshot IN ('PER_PIECE', 'PER_DOZEN', 'PER_LOT')),
  rate_snapshot REAL NOT NULL CHECK (rate_snapshot > 0),
  status TEXT NOT NULL DEFAULT 'ASSIGNED' CHECK (status IN ('ASSIGNED', 'IN_PROGRESS', 'COMPLETED')),
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS worker_earnings_ledger (
  earning_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  worker_id TEXT NOT NULL REFERENCES workers(worker_id),
  product_id TEXT NOT NULL REFERENCES products(product_id),
  lot_id TEXT NOT NULL REFERENCES lots(lot_id),
  stage TEXT NOT NULL CHECK (stage IN ('CUTTING', 'PRINTING', 'STITCHING', 'PACKING')),
  source_type TEXT NOT NULL CHECK (source_type IN ('PRODUCTION', 'ALTERATION', 'ADJUSTMENT')),
  source_ref_id TEXT NOT NULL,
  size_code TEXT NOT NULL DEFAULT 'ALL',
  qty INTEGER NOT NULL CHECK (qty >= 0),
  rate_basis TEXT NOT NULL CHECK (rate_basis IN ('PER_PIECE', 'PER_DOZEN', 'PER_LOT')),
  rate_snapshot REAL NOT NULL CHECK (rate_snapshot >= 0),
  rate_explain TEXT DEFAULT '',
  gross_amount REAL NOT NULL CHECK (gross_amount >= 0),
  penalty_amount REAL NOT NULL DEFAULT 0 CHECK (penalty_amount >= 0),
  adjustment_amount REAL NOT NULL DEFAULT 0,
  advance_recovery_amount REAL NOT NULL DEFAULT 0 CHECK (advance_recovery_amount >= 0),
  net_amount REAL NOT NULL CHECK (net_amount >= 0),
  held_amount REAL NOT NULL DEFAULT 0 CHECK (held_amount >= 0),
  per_piece_held_amount REAL NOT NULL DEFAULT 0 CHECK (per_piece_held_amount >= 0),
  per_lot_held_amount REAL NOT NULL DEFAULT 0 CHECK (per_lot_held_amount >= 0),
  payable_amount REAL NOT NULL DEFAULT 0 CHECK (payable_amount >= 0),
  paid_amount REAL NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  status TEXT NOT NULL CHECK (status IN ('ON_HOLD', 'PAYABLE', 'PARTIALLY_PAID', 'PAID', 'REVERSED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (ROUND(held_amount, 2) <= ROUND(net_amount - paid_amount + 0.001, 2))
);

CREATE TABLE IF NOT EXISTS worker_hold_ledger (
  hold_id TEXT PRIMARY KEY,
  earning_id TEXT NOT NULL UNIQUE REFERENCES worker_earnings_ledger(earning_id),
  worker_id TEXT NOT NULL REFERENCES workers(worker_id),
  product_id TEXT NOT NULL REFERENCES products(product_id),
  lot_id TEXT NOT NULL REFERENCES lots(lot_id),
  stage TEXT NOT NULL CHECK (stage IN ('CUTTING', 'PRINTING', 'STITCHING', 'PACKING')),
  original_qty INTEGER NOT NULL CHECK (original_qty >= 0),
  unresolved_qty INTEGER NOT NULL CHECK (unresolved_qty >= 0),
  gross_amount REAL NOT NULL CHECK (gross_amount >= 0),
  held_amount REAL NOT NULL CHECK (held_amount >= 0),
  per_piece_hold_amount REAL NOT NULL DEFAULT 0 CHECK (per_piece_hold_amount >= 0),
  per_lot_hold_amount REAL NOT NULL DEFAULT 0 CHECK (per_lot_hold_amount >= 0),
  per_piece_reason TEXT DEFAULT '',
  per_lot_reason TEXT DEFAULT '',
  other_reason TEXT DEFAULT '',
  release_condition TEXT DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'PARTIALLY_RELEASED', 'RELEASED')),
  release_ref TEXT,
  created_at TEXT NOT NULL,
  released_at TEXT
);

CREATE TABLE IF NOT EXISTS packer_piece_balance (
  balance_id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  packer_id TEXT NOT NULL REFERENCES workers(worker_id),
  lot_id TEXT NOT NULL REFERENCES lots(lot_id),
  product_id TEXT NOT NULL REFERENCES products(product_id),
  size_code TEXT NOT NULL DEFAULT 'ALL',
  color TEXT DEFAULT '',
  original_stitcher_id TEXT REFERENCES workers(worker_id),
  original_assignment_id TEXT,
  original_earning_id TEXT REFERENCES worker_earnings_ledger(earning_id),
  initial_qty INTEGER NOT NULL CHECK (initial_qty > 0),
  outstanding_qty INTEGER NOT NULL CHECK (outstanding_qty >= 0),
  reconciled_qty INTEGER NOT NULL DEFAULT 0 CHECK (reconciled_qty >= 0),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'PARTIALLY_RECONCILED', 'RECONCILED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (outstanding_qty + reconciled_qty = initial_qty)
);

-- HARD INVARIANT: Physical Worker Piece Balance belongs EXCLUSIVELY to eligible PACKERS
CREATE TRIGGER IF NOT EXISTS trg_packer_balance_only_packers_insert
BEFORE INSERT ON packer_piece_balance
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'Worker Piece Balance belongs exclusively to active Packing workers')
  WHERE NOT EXISTS (
    SELECT 1 FROM workers
    WHERE worker_id = NEW.packer_id
      AND primary_category = 'PACKER'
      AND active = 1
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_packer_balance_only_packers_update
BEFORE UPDATE OF packer_id ON packer_piece_balance
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'Worker Piece Balance belongs exclusively to active Packing workers')
  WHERE NOT EXISTS (
    SELECT 1 FROM workers
    WHERE worker_id = NEW.packer_id
      AND primary_category = 'PACKER'
      AND active = 1
  );
END;

CREATE TABLE IF NOT EXISTS packer_reconciliation_logs (
  recon_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  packer_id TEXT NOT NULL REFERENCES workers(worker_id),
  balance_id TEXT NOT NULL REFERENCES packer_piece_balance(balance_id),
  lot_id TEXT NOT NULL REFERENCES lots(lot_id),
  product_id TEXT NOT NULL REFERENCES products(product_id),
  size_code TEXT NOT NULL,
  qty_reconciled INTEGER NOT NULL CHECK (qty_reconciled > 0),
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS defects (
  defect_id TEXT PRIMARY KEY,
  lot_id TEXT NOT NULL REFERENCES lots(lot_id),
  product_id TEXT NOT NULL REFERENCES products(product_id),
  stage TEXT NOT NULL CHECK (stage IN ('CUTTING', 'PRINTING', 'STITCHING', 'PACKING')),
  worker_id TEXT NOT NULL REFERENCES workers(worker_id),
  size_code TEXT NOT NULL DEFAULT 'ALL',
  qty INTEGER NOT NULL CHECK (qty > 0),
  defect_type TEXT NOT NULL,
  penalty_amount REAL NOT NULL DEFAULT 0 CHECK (penalty_amount >= 0),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS defect_penalty_rules (
  penalty_rule_id TEXT PRIMARY KEY,
  product_id TEXT REFERENCES products(product_id),
  stage TEXT CHECK (stage IN ('CUTTING', 'PRINTING', 'STITCHING', 'PACKING')),
  defect_category TEXT NOT NULL,
  penalty_basis TEXT NOT NULL CHECK (penalty_basis IN ('FIXED', 'PER_PIECE')),
  penalty_amount REAL NOT NULL DEFAULT 0 CHECK (penalty_amount >= 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alterations (
  alteration_id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  lot_id TEXT NOT NULL REFERENCES lots(lot_id),
  product_id TEXT NOT NULL REFERENCES products(product_id),
  size_code TEXT NOT NULL DEFAULT 'ALL',
  packer_id TEXT NOT NULL REFERENCES workers(worker_id),
  source_balance_id TEXT REFERENCES packer_piece_balance(balance_id),
  original_stitcher_id TEXT REFERENCES workers(worker_id),
  alteration_worker_id TEXT REFERENCES workers(worker_id),
  qty INTEGER NOT NULL CHECK (qty > 0),
  returned_qty INTEGER NOT NULL DEFAULT 0 CHECK (returned_qty >= 0),
  reason TEXT NOT NULL,
  alteration_rate_snapshot REAL NOT NULL DEFAULT 0 CHECK (alteration_rate_snapshot >= 0),
  alteration_earning_id TEXT REFERENCES worker_earnings_ledger(earning_id),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'IN_STITCHING', 'PARTIALLY_RETURNED', 'CORRECTED_RETURNED', 'CANCELLED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

-- HARD INVARIANT: Alteration can ONLY be assigned to a worker eligible for STITCHING
CREATE TRIGGER IF NOT EXISTS trg_alteration_stitching_only_update
BEFORE UPDATE OF alteration_worker_id ON alterations
FOR EACH ROW
WHEN NEW.alteration_worker_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'Alteration can only be performed by an eligible Stitching worker')
  WHERE NOT EXISTS (
    SELECT 1 FROM workers
    WHERE worker_id = NEW.alteration_worker_id
      AND active = 1
      AND eligible_stages_json LIKE '%"STITCHING"%'
  );
END;

CREATE TABLE IF NOT EXISTS worker_advances (
  advance_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  worker_id TEXT NOT NULL REFERENCES workers(worker_id),
  amount REAL NOT NULL CHECK (amount > 0),
  recovered_amount REAL NOT NULL DEFAULT 0 CHECK (recovered_amount >= 0),
  remaining_amount REAL NOT NULL CHECK (remaining_amount >= 0),
  payment_mode TEXT NOT NULL DEFAULT 'Cash',
  reference TEXT DEFAULT '',
  advance_date TEXT NOT NULL,
  notes TEXT DEFAULT '',
  voucher_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'PARTIALLY_RECOVERED', 'RECOVERED')),
  created_at TEXT NOT NULL,
  CHECK (ROUND(recovered_amount + remaining_amount, 2) = ROUND(amount, 2))
);

CREATE TABLE IF NOT EXISTS worker_payments (
  payment_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  worker_id TEXT NOT NULL REFERENCES workers(worker_id),
  total_paid REAL NOT NULL CHECK (total_paid >= 0),
  advance_recovered REAL NOT NULL DEFAULT 0 CHECK (advance_recovered >= 0),
  payment_mode TEXT NOT NULL,
  reference TEXT DEFAULT '',
  payment_date TEXT NOT NULL,
  notes TEXT DEFAULT '',
  voucher_id TEXT,
  sync_status TEXT NOT NULL DEFAULT 'POSTED' CHECK (sync_status IN ('PENDING_SYNC', 'POSTING', 'POSTED', 'FAILED', 'REVERSED')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_payment_allocations (
  alloc_id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES worker_payments(payment_id),
  earning_id TEXT NOT NULL REFERENCES worker_earnings_ledger(earning_id),
  amount_paid REAL NOT NULL CHECK (amount_paid >= 0),
  advance_recovered REAL NOT NULL DEFAULT 0 CHECK (advance_recovered >= 0)
);

CREATE TABLE IF NOT EXISTS company_audit_log (
  audit_id TEXT PRIMARY KEY,
  actor_user_id TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS legacy_local_users (
  local_user_id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT,
  role TEXT NOT NULL CHECK (role IN ('ADMIN', 'STAFF')),
  migrated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rates_product ON product_worker_rates(product_id, stage);
CREATE INDEX IF NOT EXISTS idx_lots_product ON lots(product_id);
CREATE INDEX IF NOT EXISTS idx_earnings_worker ON worker_earnings_ledger(worker_id, lot_id);
CREATE INDEX IF NOT EXISTS idx_holds_worker ON worker_hold_ledger(worker_id, status);
CREATE INDEX IF NOT EXISTS idx_packer_fifo ON packer_piece_balance(packer_id, status, created_at ASC, balance_id ASC);
CREATE INDEX IF NOT EXISTS idx_alterations_lot ON alterations(lot_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_created ON company_audit_log(created_at DESC);
`;

export class CompanyDbManager {
  private readonly connections = new Map<string, DatabaseSync>();
  private readonly installDb: InstallationDb;

  constructor(installDb: InstallationDb) {
    this.installDb = installDb;
    ensureDir(getCompaniesDir(installDb.dataDir));
  }

  public getCompanyDbById(companyId: string): DatabaseSync {
    const existing = this.connections.get(companyId);
    if (existing) return existing;

    const entry = this.installDb.getCompanyById(companyId);
    if (!entry) {
      throw new Error(`Company ${companyId} not found in trusted directory`);
    }

    const dbPath = resolveSafeCompanyDbPath(entry.database_reference, this.installDb.dataDir);
    if (!fs.existsSync(dbPath)) {
      throw new Error(`Database file missing for company ${entry.display_name}`);
    }

    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.ensureV2Columns(db);
    this.connections.set(companyId, db);
    return db;
  }

  public openRawCompanyDb(databaseReference: string): DatabaseSync {
    ensureDir(getCompaniesDir(this.installDb.dataDir));
    const dbPath = resolveSafeCompanyDbPath(databaseReference, this.installDb.dataDir);
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    return db;
  }

  public ensureV2Columns(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_groups (
        product_group_id TEXT PRIMARY KEY,
        code TEXT UNIQUE,
        name TEXT NOT NULL UNIQUE,
        description TEXT DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS product_types (
        product_type_id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS brands (
        brand_id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS size_groups (
        size_group_id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT DEFAULT '',
        display_order INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sizes (
        size_id TEXT PRIMARY KEY,
        size_group_id TEXT NOT NULL REFERENCES size_groups(size_group_id),
        name TEXT NOT NULL,
        display_order INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (size_group_id, name)
      );
      CREATE TABLE IF NOT EXISTS reason_masters (
        reason_id TEXT PRIMARY KEY,
        reason_type TEXT NOT NULL CHECK (reason_type IN ('ALTERATION', 'DEFECT', 'HOLD_RELEASE', 'ADJUSTMENT')),
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        penalty_mode TEXT NOT NULL DEFAULT 'NONE' CHECK (penalty_mode IN ('NONE', 'FIXED', 'PER_PIECE')),
        penalty_amount REAL NOT NULL DEFAULT 0 CHECK (penalty_amount >= 0),
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS product_group_rates (
        group_rate_id TEXT PRIMARY KEY,
        product_group_id TEXT NOT NULL REFERENCES product_groups(product_group_id),
        stage TEXT NOT NULL CHECK (stage IN ('CUTTING', 'PRINTING', 'STITCHING', 'PACKING')),
        worker_category TEXT NOT NULL CHECK (worker_category IN ('CUTTER', 'PRINTING_WORKER', 'STITCHER', 'PACKER')),
        rate_basis TEXT NOT NULL CHECK (rate_basis IN ('PER_PIECE', 'PER_DOZEN', 'PER_LOT')),
        rate REAL NOT NULL CHECK (rate > 0),
        alteration_rate REAL DEFAULT 0,
        effective_from TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS defect_penalty_rules (
        penalty_rule_id TEXT PRIMARY KEY,
        product_id TEXT REFERENCES products(product_id),
        stage TEXT CHECK (stage IN ('CUTTING', 'PRINTING', 'STITCHING', 'PACKING')),
        defect_category TEXT NOT NULL,
        penalty_basis TEXT NOT NULL CHECK (penalty_basis IN ('FIXED', 'PER_PIECE')),
        penalty_amount REAL NOT NULL DEFAULT 0 CHECK (penalty_amount >= 0),
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const addIfMissing = (table: string, col: string, defSql: string) => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (cols.length > 0 && !cols.some((c) => c.name === col)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
      }
    };

    addIfMissing('product_groups', 'default_size_group_id', 'TEXT REFERENCES size_groups(size_group_id)');
    addIfMissing('product_groups', 'default_workflow_json', 'TEXT NOT NULL DEFAULT \'{"CUTTING":true,"PRINTING":true,"STITCHING":true,"PACKING":true}\'');
    addIfMissing('product_groups', 'default_alteration_hold_enabled', 'INTEGER NOT NULL DEFAULT 1');
    addIfMissing('product_groups', 'default_alteration_hold_qty_cap', 'INTEGER');
    addIfMissing('products', 'product_code', 'TEXT');
    addIfMissing('products', 'product_group_id', 'TEXT REFERENCES product_groups(product_group_id)');
    addIfMissing('products', 'product_type_id', 'TEXT REFERENCES product_types(product_type_id)');
    addIfMissing('products', 'brand_id', 'TEXT REFERENCES brands(brand_id)');
    addIfMissing('products', 'size_group_id', 'TEXT REFERENCES size_groups(size_group_id)');
    addIfMissing('products', 'size_group_name', "TEXT NOT NULL DEFAULT 'Custom'");
    addIfMissing('products', 'size_mode', "TEXT NOT NULL DEFAULT 'SIZE_GROUP'");
    addIfMissing('products', 'custom_sizes_json', "TEXT NOT NULL DEFAULT '[]'");
    addIfMissing('products', 'status', "TEXT NOT NULL DEFAULT 'ACTIVE'");
    addIfMissing('products', 'printing_applicable', 'INTEGER NOT NULL DEFAULT 1');
    addIfMissing('products', 'workflow_json', 'TEXT NOT NULL DEFAULT \'{"CUTTING":true,"PRINTING":true,"STITCHING":true,"PACKING":true}\'');
    addIfMissing('products', 'workflow_inherited', 'INTEGER NOT NULL DEFAULT 1');
    addIfMissing('products', 'alteration_hold_enabled', 'INTEGER NOT NULL DEFAULT 1');
    addIfMissing('products', 'alteration_hold_qty_cap', 'INTEGER');
    addIfMissing('products', 'notes', "TEXT DEFAULT ''");
    addIfMissing('product_worker_rates', 'effective_from', "TEXT NOT NULL DEFAULT ''");
    addIfMissing('product_worker_rates', 'version', 'INTEGER NOT NULL DEFAULT 1');
    addIfMissing('product_worker_rates', 'pricing_mode', "TEXT NOT NULL DEFAULT 'FIXED_OVERRIDE'");
    addIfMissing('product_worker_rates', 'delta_amount', 'REAL NOT NULL DEFAULT 0');
    addIfMissing('product_worker_rates', 'delta_basis', 'TEXT');
    addIfMissing('product_worker_rates', 'override_reason', "TEXT DEFAULT ''");
    addIfMissing('worker_earnings_ledger', 'rate_explain', "TEXT DEFAULT ''");
    addIfMissing('workers', 'cutter_lot_range_start', 'INTEGER');
    addIfMissing('workers', 'cutter_lot_range_end', 'INTEGER');
    addIfMissing('lots', 'cutter_id', 'TEXT REFERENCES workers(worker_id)');
    addIfMissing('lots', 'total_pieces', 'INTEGER NOT NULL DEFAULT 0');
    addIfMissing('lots', 'total_dozens', 'REAL NOT NULL DEFAULT 0');
    addIfMissing('lot_stage_assignments', 'accepted_qty', 'INTEGER NOT NULL DEFAULT 0');
    addIfMissing('lot_stage_assignments', 'alteration_qty', 'INTEGER NOT NULL DEFAULT 0');
    addIfMissing('lot_stage_assignments', 'defective_qty', 'INTEGER NOT NULL DEFAULT 0');
    addIfMissing('alterations', 'returned_qty', 'INTEGER NOT NULL DEFAULT 0');
    addIfMissing('company_settings', 'date_format', "TEXT NOT NULL DEFAULT 'DD-MMM-YYYY'");
    addIfMissing('company_settings', 'cutter_range_mode', "TEXT NOT NULL DEFAULT 'WARN'");
    addIfMissing('company_settings', 'require_stage_confirmation', 'INTEGER NOT NULL DEFAULT 1');
    addIfMissing('company_settings', 'packing_split_strict', 'INTEGER NOT NULL DEFAULT 1');
    addIfMissing('company_settings', 'partial_return_enabled', 'INTEGER NOT NULL DEFAULT 1');
    addIfMissing('company_settings', 'reinspection_required', 'INTEGER NOT NULL DEFAULT 0');

    // Rebuild product_worker_rates on older DBs if CHECK (rate > 0) still blocks INHERIT_GROUP / GROUP_DELTA rows
    const pwrMaster = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'product_worker_rates'").get() as
      | { sql: string }
      | undefined;
    if (pwrMaster && pwrMaster.sql.includes('CHECK (rate > 0)')) {
      db.exec(`
        PRAGMA foreign_keys = OFF;
        ALTER TABLE product_worker_rates RENAME TO _pwr_old;
        CREATE TABLE product_worker_rates (
          rate_id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL REFERENCES products(product_id),
          stage TEXT NOT NULL CHECK (stage IN ('CUTTING', 'PRINTING', 'STITCHING', 'PACKING')),
          worker_category TEXT NOT NULL CHECK (worker_category IN ('CUTTER', 'PRINTING_WORKER', 'STITCHER', 'PACKER')),
          worker_id TEXT REFERENCES workers(worker_id),
          size_code TEXT,
          rate_basis TEXT NOT NULL CHECK (rate_basis IN ('PER_PIECE', 'PER_DOZEN', 'PER_LOT')),
          rate REAL NOT NULL DEFAULT 0 CHECK (rate >= 0),
          pricing_mode TEXT NOT NULL DEFAULT 'FIXED_OVERRIDE' CHECK (pricing_mode IN ('INHERIT_GROUP', 'GROUP_DELTA', 'FIXED_OVERRIDE')),
          delta_amount REAL NOT NULL DEFAULT 0,
          delta_basis TEXT CHECK (delta_basis IN ('PER_PIECE', 'PER_DOZEN', 'PER_LOT') OR delta_basis IS NULL),
          override_reason TEXT DEFAULT '',
          alteration_rate REAL,
          effective_from TEXT NOT NULL DEFAULT '',
          version INTEGER NOT NULL DEFAULT 1,
          currency TEXT NOT NULL DEFAULT 'INR',
          active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO product_worker_rates (
          rate_id, product_id, stage, worker_category, worker_id, size_code,
          rate_basis, rate, pricing_mode, delta_amount, delta_basis, override_reason,
          alteration_rate, effective_from, version, currency, active, created_at, updated_at
        )
        SELECT rate_id, product_id, stage, worker_category, worker_id, size_code,
               rate_basis, rate, COALESCE(pricing_mode, 'FIXED_OVERRIDE'), COALESCE(delta_amount, 0),
               delta_basis, COALESCE(override_reason, ''), alteration_rate,
               effective_from, version, currency, active, created_at, updated_at
        FROM _pwr_old;
        DROP TABLE _pwr_old;
        CREATE INDEX IF NOT EXISTS idx_rates_product ON product_worker_rates(product_id, stage);
        PRAGMA foreign_keys = ON;
      `);
    }

    // Ensure alterations table CHECK constraint supports PARTIALLY_RETURNED on older DBs
    const altMaster = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'alterations'").get() as
      | { sql: string }
      | undefined;
    if (altMaster && !altMaster.sql.includes('PARTIALLY_RETURNED')) {
      db.exec(`
        PRAGMA foreign_keys = OFF;
        ALTER TABLE alterations RENAME TO _alterations_old;
        CREATE TABLE alterations (
          alteration_id TEXT PRIMARY KEY,
          idempotency_key TEXT UNIQUE,
          lot_id TEXT NOT NULL REFERENCES lots(lot_id),
          product_id TEXT NOT NULL REFERENCES products(product_id),
          size_code TEXT NOT NULL DEFAULT 'ALL',
          packer_id TEXT NOT NULL REFERENCES workers(worker_id),
          source_balance_id TEXT REFERENCES packer_piece_balance(balance_id),
          original_stitcher_id TEXT REFERENCES workers(worker_id),
          alteration_worker_id TEXT REFERENCES workers(worker_id),
          qty INTEGER NOT NULL CHECK (qty > 0),
          returned_qty INTEGER NOT NULL DEFAULT 0 CHECK (returned_qty >= 0),
          reason TEXT NOT NULL,
          alteration_rate_snapshot REAL NOT NULL DEFAULT 0 CHECK (alteration_rate_snapshot >= 0),
          alteration_earning_id TEXT REFERENCES worker_earnings_ledger(earning_id),
          status TEXT NOT NULL CHECK (status IN ('PENDING', 'IN_STITCHING', 'PARTIALLY_RETURNED', 'CORRECTED_RETURNED', 'CANCELLED')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        INSERT INTO alterations (
          alteration_id, idempotency_key, lot_id, product_id, size_code, packer_id, source_balance_id,
          original_stitcher_id, alteration_worker_id, qty, returned_qty, reason, alteration_rate_snapshot,
          alteration_earning_id, status, created_at, updated_at, completed_at
        )
        SELECT alteration_id, idempotency_key, lot_id, product_id, size_code, packer_id, source_balance_id,
               original_stitcher_id, alteration_worker_id, qty, COALESCE(returned_qty, 0), reason, alteration_rate_snapshot,
               alteration_earning_id, status, created_at, updated_at, completed_at
        FROM _alterations_old;
        DROP TABLE _alterations_old;
        CREATE TRIGGER IF NOT EXISTS trg_alteration_stitching_only_update
        BEFORE UPDATE OF alteration_worker_id ON alterations
        FOR EACH ROW
        WHEN NEW.alteration_worker_id IS NOT NULL
        BEGIN
          SELECT RAISE(ABORT, 'Alteration can only be performed by an eligible Stitching worker')
          WHERE NOT EXISTS (
            SELECT 1 FROM workers
            WHERE worker_id = NEW.alteration_worker_id
              AND active = 1
              AND eligible_stages_json LIKE '%"STITCHING"%'
          );
        END;
        CREATE INDEX IF NOT EXISTS idx_alterations_lot ON alterations(lot_id, status);
        PRAGMA foreign_keys = ON;
      `);
    }

    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_products_code_unique ON products(product_code) WHERE product_code IS NOT NULL AND product_code != ''");
    this.seedDefaultMasterData(db);

    db.prepare(
      `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(String(CURRENT_COMPANY_SCHEMA_VERSION));
  }

  public seedDefaultMasterData(db: DatabaseSync): void {
    const now = '2026-12-20T09:00:00.000Z';

    const sizeGroupsCount = Number((db.prepare('SELECT COUNT(*) AS c FROM size_groups').get() as { c: number }).c);
    if (sizeGroupsCount === 0) {
      const defaults: Array<{ id: string; name: string; desc: string; order: number; sizes: string[] }> = [
        { id: 'sg_6_piece', name: '6 Piece', desc: 'Standard 6-piece kids & lower size scale', order: 1, sizes: ['0', '22/26', '28/32', '34/38', '40'] },
        { id: 'sg_3_piece_suit', name: '3 Piece Suit', desc: 'Standard 3-piece suit size scale', order: 2, sizes: ['0', '14', '16', '18', '20', '22/26'] },
        { id: 'sg_t_shirt', name: 'T-Shirt', desc: 'Standard tee size scale', order: 3, sizes: ['24/28', '30/34', '36'] },
      ];
      const insSg = db.prepare(
        'INSERT OR IGNORE INTO size_groups (size_group_id, name, description, display_order, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
      );
      const insSz = db.prepare(
        'INSERT OR IGNORE INTO sizes (size_id, size_group_id, name, display_order, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
      );
      for (const g of defaults) {
        insSg.run(g.id, g.name, g.desc, g.order, now, now);
        g.sizes.forEach((sz, idx) => {
          insSz.run(`${g.id}_${idx + 1}`, g.id, sz, idx + 1, now, now);
        });
      }
    }

    const reasonCount = Number((db.prepare('SELECT COUNT(*) AS c FROM reason_masters').get() as { c: number }).c);
    if (reasonCount === 0) {
      const reasons: Array<[string, string, string, string, string, number]> = [
        ['rsn_alt_stitch', 'ALTERATION', 'ALT-LOOSE', 'Loose Stitch / Open Seam', 'NONE', 0],
        ['rsn_alt_size', 'ALTERATION', 'ALT-SIZE', 'Size / Measurement Mismatch', 'NONE', 0],
        ['rsn_alt_elastic', 'ALTERATION', 'ALT-ELAST', 'Elastic / Waistband Tension', 'NONE', 0],
        ['rsn_def_tear', 'DEFECT', 'DEF-TEAR', 'Fabric Tear / Cut Damage', 'PER_PIECE', 0],
        ['rsn_def_stain', 'DEFECT', 'DEF-STAIN', 'Oil / Ink Stain', 'NONE', 0],
        ['rsn_def_print', 'DEFECT', 'DEF-PRINT', 'Print Misalignment', 'NONE', 0],
        ['rsn_hld_verified', 'HOLD_RELEASE', 'HLD-VER', 'Supervisor Verified Completion', 'NONE', 0],
        ['rsn_adj_bonus', 'ADJUSTMENT', 'ADJ-INC', 'Production Incentive / Bonus', 'NONE', 0],
      ];
      const insRsn = db.prepare(
        `INSERT OR IGNORE INTO reason_masters (reason_id, reason_type, code, name, penalty_mode, penalty_amount, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
      );
      for (const r of reasons) insRsn.run(...r, now, now);
    }
  }

  public applyMigrations(db: DatabaseSync): void {
    db.exec(COMPANY_SCHEMA);
    this.ensureV2Columns(db);
  }

  public runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  public closeCompany(companyId: string): void {
    const conn = this.connections.get(companyId);
    if (conn) {
      conn.close();
      this.connections.delete(companyId);
    }
  }

  public closeAll(): void {
    for (const [, conn] of this.connections) {
      try {
        conn.close();
      } catch {
        // ignore already closed
      }
    }
    this.connections.clear();
  }
}
