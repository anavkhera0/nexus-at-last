import { CompanyDbManager } from './companyDb';
import { InstallationDb } from './installationDb';
import { ProvisioningEngine } from './provisioning';
import { WorkerPayEngine } from '../services/workerPayEngine';
import { defaultPermissionsForRole } from '../types';
import { generateId } from '../security';

/**
 * Seeds a clean fresh installation with realistic multi-company Lot Management + Worker Pay records:
 * - Global identities: anav (Owner), rahul (Staff in Deva only), meera (Admin in Kaarya only)
 * - Company 1: Deva Collection (DEVA) — Lot 67, Kids Lower, Sufiyan/Pankaj exact scenario + Cutter ranges
 * - Company 2: Kaarya Manufacturing (KAAR) — Isolated DB, Denim Work Jacket, Both holds ON
 */
export function seedInitialInstallation(
  installDb: InstallationDb,
  companyDbManager: CompanyDbManager,
  provisioning: ProvisioningEngine,
  workerPay: WorkerPayEngine
): void {
  if (installDb.hasAnyUsers()) {
    return;
  }

  const anav = installDb.createGlobalUser({
    globalUserId: 'usr_anav',
    username: 'anav',
    fullName: 'Anav Kulkarni',
    email: 'anav@nexusfactory.in',
    isOwner: true,
  });
  const rahul = installDb.createGlobalUser({
    globalUserId: 'usr_rahul',
    username: 'rahul',
    fullName: 'Rahul Sharma',
    email: 'rahul@nexusfactory.in',
    isOwner: false,
  });
  const meera = installDb.createGlobalUser({
    globalUserId: 'usr_meera',
    username: 'meera',
    fullName: 'Meera Nair',
    email: 'meera@nexusfactory.in',
    isOwner: false,
  });

  installDb.setSetting('installation_owner_id', anav.global_user_id);

  // Company 1: Deva Collection
  const deva = provisioning.provisionCompany(anav.global_user_id, {
    fixedCompanyId: 'comp_deva',
    legal_name: 'Deva Collection Pvt. Ltd.',
    display_name: 'Deva Collection',
    short_code: 'DEVA',
    business_type: 'Garment Manufacturing',
    industry: 'Kids & Casual Wear',
    city: 'Surat',
    state: 'Gujarat',
    country: 'India',
    address: 'Plot 42, GIDC Apparel Park',
    postal_code: '395003',
    phone: '+91 98250 11220',
    email: 'ops@devacollection.in',
    base_currency: 'INR',
    fy_start: '04-01',
    fy_end: '03-31',
    time_zone: 'Asia/Kolkata',
    lot_prefix: 'LOT',
    next_lot_seq: 68,
    per_piece_hold_enabled: true,
    per_lot_hold_enabled: false,
    is_default: true,
  });

  installDb.upsertMembership({
    globalUserId: rahul.global_user_id,
    companyId: deva.company_id,
    role: 'STAFF',
    permissions: defaultPermissionsForRole('STAFF'),
    invitedBy: anav.global_user_id,
  });

  seedDevaData(companyDbManager.getCompanyDbById(deva.company_id), workerPay, anav.global_user_id);

  // Company 2: Kaarya Manufacturing
  const kaarya = provisioning.provisionCompany(anav.global_user_id, {
    fixedCompanyId: 'comp_kaarya',
    legal_name: 'Kaarya Manufacturing LLP',
    display_name: 'Kaarya Manufacturing',
    short_code: 'KAAR',
    business_type: 'Workwear & Outerwear',
    industry: 'Industrial Apparel',
    city: 'Bengaluru',
    state: 'Karnataka',
    country: 'India',
    address: 'Unit 8, Peenya Industrial Estate',
    postal_code: '560058',
    phone: '+91 98450 55667',
    email: 'ops@kaaryamfg.in',
    base_currency: 'INR',
    fy_start: '04-01',
    fy_end: '03-31',
    time_zone: 'Asia/Kolkata',
    lot_prefix: 'KLOT',
    next_lot_seq: 2,
    per_piece_hold_enabled: true,
    per_lot_hold_enabled: true,
    is_default: false,
  });

  installDb.upsertMembership({
    globalUserId: meera.global_user_id,
    companyId: kaarya.company_id,
    role: 'ADMIN',
    permissions: defaultPermissionsForRole('ADMIN'),
    invitedBy: anav.global_user_id,
  });

  seedKaaryaData(companyDbManager.getCompanyDbById(kaarya.company_id), workerPay, anav.global_user_id);

  installDb.setSetting(`last_active_company_${anav.global_user_id}`, deva.company_id);
}

function seedDevaData(db: ReturnType<CompanyDbManager['getCompanyDbById']>, workerPay: WorkerPayEngine, actorId: string): void {
  const now = '2026-12-20T09:00:00.000Z';

  // Normalized Product Groups (with default templates & labour rates), Types & Brands
  const defaultWf = JSON.stringify({ CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true });
  db.prepare(
    `INSERT OR IGNORE INTO product_groups (
       product_group_id, code, name, description, default_size_group_id, default_workflow_json,
       default_alteration_hold_enabled, default_alteration_hold_qty_cap, active, created_at, updated_at
     ) VALUES ('pg_kids', 'PG-KIDS', 'Kids Wear', 'Children lowers, tees, and casual sets', 'sg_6_piece', ?, 1, NULL, 1, ?, ?)`
  ).run(defaultWf, now, now);
  db.prepare(
    `INSERT OR IGNORE INTO product_groups (
       product_group_id, code, name, description, default_size_group_id, default_workflow_json,
       default_alteration_hold_enabled, default_alteration_hold_qty_cap, active, created_at, updated_at
     ) VALUES ('pg_casual', 'PG-CAS', 'Casual Tops', 'Polo and crew-neck knitwear', 'sg_t_shirt', ?, 1, NULL, 1, ?, ?)`
  ).run(defaultWf, now, now);

  // Default Labour Rate Cards for Product Groups (₹/doz)
  const groupRates: Array<[string, string, string, string, string, number, number]> = [
    ['gr_kids_cut', 'pg_kids', 'CUTTING', 'CUTTER', 'PER_DOZEN', 72, 0],
    ['gr_kids_prt', 'pg_kids', 'PRINTING', 'PRINTING_WORKER', 'PER_DOZEN', 60, 0],
    ['gr_kids_sti', 'pg_kids', 'STITCHING', 'STITCHER', 'PER_DOZEN', 144, 3],
    ['gr_kids_pak', 'pg_kids', 'PACKING', 'PACKER', 'PER_DOZEN', 48, 0],
    ['gr_cas_cut', 'pg_casual', 'CUTTING', 'CUTTER', 'PER_DOZEN', 60, 0],
    ['gr_cas_prt', 'pg_casual', 'PRINTING', 'PRINTING_WORKER', 'PER_DOZEN', 48, 0],
    ['gr_cas_sti', 'pg_casual', 'STITCHING', 'STITCHER', 'PER_DOZEN', 180, 4],
    ['gr_cas_pak', 'pg_casual', 'PACKING', 'PACKER', 'PER_DOZEN', 42, 0],
  ];
  const insertGroupRate = db.prepare(
    `INSERT OR IGNORE INTO product_group_rates (
       group_rate_id, product_group_id, stage, worker_category, rate_basis, rate, alteration_rate,
       effective_from, version, active, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, '2026-12-20', 1, 1, ?, ?)`
  );
  for (const gr of groupRates) insertGroupRate.run(...gr, now, now);

  db.prepare(
    `INSERT OR IGNORE INTO product_types (product_type_id, name, active, created_at, updated_at)
     VALUES ('pt_lower', 'Lower', 1, ?, ?), ('pt_tshirt', 'T-Shirt', 1, ?, ?), ('pt_suit', '3 Piece Suit', 1, ?, ?)`
  ).run(now, now, now, now, now, now);

  db.prepare(
    `INSERT OR IGNORE INTO brands (brand_id, name, active, created_at, updated_at)
     VALUES ('brd_deva', 'Deva Kids', 1, ?, ?)`
  ).run(now, now);

  // Products with normalized Groups & Size Groups
  db.prepare(
    `INSERT INTO products (
       product_id, sku, product_code, name, category, unit,
       product_group_id, product_type_id, brand_id, size_group_id, size_group_name,
       size_mode, custom_sizes_json, sizes_json, selling_price, status, printing_applicable, workflow_json, workflow_inherited,
       alteration_hold_enabled, alteration_hold_qty_cap, notes, active, created_at, updated_at
     ) VALUES (
       'prd_kids_lower', 'KL-101', 'KL-101', 'Kids Lower', 'Kids Wear', 'PCS',
       'pg_kids', 'pt_lower', 'brd_deva', 'sg_6_piece', '6 Piece',
       'SIZE_GROUP', '[]', ?, 280, 'ACTIVE', 1, ?, 1, 1, NULL, 'Flagship seasonal kids lower (inherits Kids Wear group rates)', 1, ?, ?
     )`
  ).run(JSON.stringify(['0', '22/26', '28/32', '34/38', '40']), defaultWf, now, now);

  db.prepare(
    `INSERT INTO products (
       product_id, sku, product_code, name, category, unit,
       product_group_id, product_type_id, brand_id, size_group_id, size_group_name,
       size_mode, custom_sizes_json, sizes_json, selling_price, status, printing_applicable, workflow_json, workflow_inherited,
       alteration_hold_enabled, alteration_hold_qty_cap, notes, active, created_at, updated_at
     ) VALUES (
       'prd_kids_lower_heavy', 'KL-102', 'KL-102', 'Kids Lower Heavy Stitch', 'Kids Wear', 'PCS',
       'pg_kids', 'pt_lower', 'brd_deva', 'sg_6_piece', '6 Piece',
       'SIZE_GROUP', '[]', ?, 310, 'ACTIVE', 1, ?, 1, 1, NULL, 'Heavy contrast double stitch (+₹12/doz Stitching delta over Kids Wear)', 1, ?, ?
     )`
  ).run(JSON.stringify(['0', '22/26', '28/32', '34/38', '40']), defaultWf, now, now);

  db.prepare(
    `INSERT INTO products (
       product_id, sku, product_code, name, category, unit,
       product_group_id, product_type_id, brand_id, size_group_id, size_group_name,
       size_mode, custom_sizes_json, sizes_json, selling_price, status, printing_applicable, workflow_json, workflow_inherited,
       alteration_hold_enabled, alteration_hold_qty_cap, notes, active, created_at, updated_at
     ) VALUES (
       'prd_polo', 'PT-204', 'PT-204', 'Cotton Polo T-Shirt', 'Casual Tops', 'PCS',
       'pg_casual', 'pt_tshirt', 'brd_deva', 'sg_t_shirt', 'T-Shirt',
       'SIZE_GROUP', '[]', ?, 420, 'ACTIVE', 1, ?, 1, 1, NULL, 'Standard combed cotton polo', 1, ?, ?
     )`
  ).run(JSON.stringify(['24/28', '30/34', '36']), defaultWf, now, now);

  // Workers with configurable Cutter Lot-Number Ranges
  const workers: Array<[string, string, string, string, string, string, number | null, number | null]> = [
    ['wrk_ramesh', 'W-01', 'Ramesh Yadav', 'CUTTER', JSON.stringify(['CUTTING']), '9825000001', 1, 100],
    ['wrk_vikram', 'W-06', 'Vikram Chauhan', 'CUTTER', JSON.stringify(['CUTTING']), '9825000006', 101, 200],
    ['wrk_deepak', 'W-02', 'Deepak Verma', 'PRINTING_WORKER', JSON.stringify(['PRINTING']), '9825000002', null, null],
    ['wrk_sufiyan', 'W-03', 'Sufiyan Shaikh', 'STITCHER', JSON.stringify(['STITCHING']), '9825000003', null, null],
    ['wrk_imran', 'W-04', 'Imran Ansari', 'STITCHER', JSON.stringify(['STITCHING']), '9825000004', null, null],
    ['wrk_pankaj', 'W-05', 'Pankaj Patel', 'PACKER', JSON.stringify(['PACKING']), '9825000005', null, null],
  ];
  const insertWorker = db.prepare(
    `INSERT INTO workers (worker_id, code, name, primary_category, eligible_stages_json, phone, cutter_lot_range_start, cutter_lot_range_end, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  );
  for (const w of workers) insertWorker.run(...w, now, now);

  // Product Worker Rates (Kids Lower inherits Kids Wear group; KL-102 adds +₹12/doz Stitching delta; Polo uses INHERIT_GROUP)
  const rates: Array<[string, string, string, string, string, number, string, number, string | null, number, string]> = [
    ['rate_kl_cut', 'prd_kids_lower', 'CUTTING', 'CUTTER', 'PER_DOZEN', 72, 'INHERIT_GROUP', 0, null, 0, ''],
    ['rate_kl_prt', 'prd_kids_lower', 'PRINTING', 'PRINTING_WORKER', 'PER_DOZEN', 60, 'INHERIT_GROUP', 0, null, 0, ''],
    ['rate_kl_sti', 'prd_kids_lower', 'STITCHING', 'STITCHER', 'PER_DOZEN', 144, 'INHERIT_GROUP', 0, null, 3, ''],
    ['rate_kl_pak', 'prd_kids_lower', 'PACKING', 'PACKER', 'PER_DOZEN', 48, 'INHERIT_GROUP', 0, null, 0, ''],
    ['rate_klh_cut', 'prd_kids_lower_heavy', 'CUTTING', 'CUTTER', 'PER_DOZEN', 72, 'INHERIT_GROUP', 0, null, 0, ''],
    ['rate_klh_prt', 'prd_kids_lower_heavy', 'PRINTING', 'PRINTING_WORKER', 'PER_DOZEN', 60, 'INHERIT_GROUP', 0, null, 0, ''],
    ['rate_klh_sti', 'prd_kids_lower_heavy', 'STITCHING', 'STITCHER', 'PER_DOZEN', 156, 'GROUP_DELTA', 12, 'PER_DOZEN', 3, 'Heavy contrast double stitch'],
    ['rate_klh_pak', 'prd_kids_lower_heavy', 'PACKING', 'PACKER', 'PER_DOZEN', 48, 'INHERIT_GROUP', 0, null, 0, ''],
    ['rate_pt_cut', 'prd_polo', 'CUTTING', 'CUTTER', 'PER_DOZEN', 60, 'INHERIT_GROUP', 0, null, 0, ''],
    ['rate_pt_prt', 'prd_polo', 'PRINTING', 'PRINTING_WORKER', 'PER_DOZEN', 48, 'INHERIT_GROUP', 0, null, 0, ''],
    ['rate_pt_sti', 'prd_polo', 'STITCHING', 'STITCHER', 'PER_DOZEN', 180, 'INHERIT_GROUP', 0, null, 4, ''],
    ['rate_pt_pak', 'prd_polo', 'PACKING', 'PACKER', 'PER_DOZEN', 42, 'INHERIT_GROUP', 0, null, 0, ''],
  ];
  const insertRate = db.prepare(
    `INSERT INTO product_worker_rates (
       rate_id, product_id, stage, worker_category, worker_id, size_code,
       rate_basis, rate, pricing_mode, delta_amount, delta_basis, override_reason, alteration_rate,
       effective_from, version, currency, active, created_at, updated_at
     ) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, '2026-12-20', 1, 'INR', 1, ?, ?)`
  );
  for (const r of rates) {
    insertRate.run(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], now, now);
  }

  // Lot 67 — Kids Lower exact scenario
  const klSnapshot = rates
    .filter((r) => r[1] === 'prd_kids_lower')
    .map((r) => ({
      rate_id: r[0],
      stage: r[2],
      worker_category: r[3],
      worker_id: null,
      size_code: null,
      rate_basis: r[4],
      rate: r[5],
      alteration_rate: r[6],
    }));

  db.prepare(
    `INSERT INTO lots (
       lot_id, lot_number, product_id, cutter_id, status, planned_qty, total_pieces, total_dozens, sizes_json, rate_snapshot_json,
       material_reconciled, defects_resolved, notes, created_at, updated_at
     ) VALUES ('lot_67', 'LOT-067', 'prd_kids_lower', 'wrk_ramesh', 'IN_PROGRESS', 100, 100, 8.33, ?, ?, 0, 1, 'Kids Lower seasonal run with active packing reconciliation', ?, ?)`
  ).run(JSON.stringify({ '22/26': 35, '28/32': 30, '34/38': 35 }), JSON.stringify(klSnapshot), now, now);

  // Assignments
  db.prepare(
    `INSERT INTO lot_stage_assignments (
       assignment_id, idempotency_key, lot_id, product_id, stage, worker_id, size_code,
       assigned_qty, eligible_qty, rejected_qty, accepted_qty, alteration_qty, defective_qty,
       rate_basis_snapshot, rate_snapshot, status, created_at, completed_at
     ) VALUES ('asg_67_cut', 'seed_asg_67_cut', 'lot_67', 'prd_kids_lower', 'CUTTING', 'wrk_ramesh', 'ALL', 100, 100, 0, 100, 0, 0, 'PER_PIECE', 6, 'COMPLETED', ?, ?)`
  ).run(now, now);

  db.prepare(
    `INSERT INTO lot_stage_assignments (
       assignment_id, idempotency_key, lot_id, product_id, stage, worker_id, size_code,
       assigned_qty, eligible_qty, rejected_qty, accepted_qty, alteration_qty, defective_qty,
       rate_basis_snapshot, rate_snapshot, status, created_at, completed_at
     ) VALUES ('asg_67_sti', 'seed_asg_67_sti', 'lot_67', 'prd_kids_lower', 'STITCHING', 'wrk_sufiyan', 'ALL', 100, 100, 0, 100, 0, 0, 'PER_PIECE', 12, 'COMPLETED', ?, ?)`
  ).run(now, now);

  // Earnings: Ramesh (600) + Sufiyan (1200)
  db.prepare(
    `INSERT INTO worker_earnings_ledger (
       earning_id, idempotency_key, worker_id, product_id, lot_id, stage, source_type, source_ref_id,
       size_code, qty, rate_basis, rate_snapshot, gross_amount, penalty_amount, adjustment_amount, advance_recovery_amount,
       net_amount, held_amount, per_piece_held_amount, per_lot_held_amount, payable_amount, paid_amount, status, created_at, updated_at
     ) VALUES ('ern_67_cut', 'seed_ern_67_cut', 'wrk_ramesh', 'prd_kids_lower', 'lot_67', 'CUTTING', 'PRODUCTION', 'asg_67_cut',
       'ALL', 100, 'PER_PIECE', 6, 600, 0, 0, 0, 600, 0, 0, 0, 600, 0, 'PAYABLE', ?, ?)`
  ).run(now, now);

  db.prepare(
    `INSERT INTO worker_earnings_ledger (
       earning_id, idempotency_key, worker_id, product_id, lot_id, stage, source_type, source_ref_id,
       size_code, qty, rate_basis, rate_snapshot, gross_amount, penalty_amount, adjustment_amount, advance_recovery_amount,
       net_amount, held_amount, per_piece_held_amount, per_lot_held_amount, payable_amount, paid_amount, status, created_at, updated_at
     ) VALUES ('ern_67_sti', 'seed_ern_67_sti', 'wrk_sufiyan', 'prd_kids_lower', 'lot_67', 'STITCHING', 'PRODUCTION', 'asg_67_sti',
       'ALL', 100, 'PER_PIECE', 12, 1200, 0, 0, 0, 1200, 0, 0, 0, 1200, 0, 'PAYABLE', ?, ?)`
  ).run(now, now);

  // Packer Piece Balance for Pankaj ONLY (30 pieces: 22/26=11, 28/32=7, 34/38=12)
  const balances: Array<[string, string, number, string]> = [
    ['bal_67_22', '22/26', 11, '2026-12-20T10:00:00.000Z'],
    ['bal_67_28', '28/32', 7, '2026-12-20T10:01:00.000Z'],
    ['bal_67_34', '34/38', 12, '2026-12-20T10:02:00.000Z'],
  ];
  const insertBal = db.prepare(
    `INSERT INTO packer_piece_balance (
       balance_id, idempotency_key, packer_id, lot_id, product_id, size_code, color,
       original_stitcher_id, original_assignment_id, original_earning_id,
       initial_qty, outstanding_qty, reconciled_qty, status, created_at, updated_at
     ) VALUES (?, ?, 'wrk_pankaj', 'lot_67', 'prd_kids_lower', ?, 'Navy',
       'wrk_sufiyan', 'asg_67_sti', 'ern_67_sti', ?, ?, 0, 'OPEN', ?, ?)`
  );
  for (const [id, size, qty, ts] of balances) {
    insertBal.run(id, `seed_${id}`, size, qty, qty, ts, ts);
  }

  // Pending alteration case (6 pieces flagged by Pankaj, ready for Stitching worker)
  db.prepare(
    `INSERT INTO alterations (
       alteration_id, idempotency_key, lot_id, product_id, size_code, packer_id, source_balance_id,
       original_stitcher_id, alteration_worker_id, qty, reason, alteration_rate_snapshot, status, created_at, updated_at
     ) VALUES ('alt_67_1', 'seed_alt_67_1', 'lot_67', 'prd_kids_lower', '22/26', 'wrk_pankaj', 'bal_67_22',
       'wrk_sufiyan', NULL, 6, 'Elastic waistband tension correction', 3, 'PENDING', ?, ?)`
  ).run('2026-12-20T11:00:00.000Z', '2026-12-20T11:00:00.000Z');

  // Re-evaluate Lot 67 holds -> Sufiyan: Held ₹360, Payable ₹840, Piece Balance 0; Pankaj Piece Balance 30!
  workerPay.reevaluateLotHolds(db, 'lot_67');

  db.prepare('UPDATE company_settings SET next_lot_seq = 68 WHERE id = 1').run();

  db.prepare(
    `INSERT INTO company_audit_log (audit_id, actor_user_id, action, entity_type, entity_id, details_json, created_at)
     VALUES (?, ?, 'WORKSPACE_INITIALIZED', 'COMPANY', 'comp_deva', ?, ?)`
  ).run(generateId('aud'), actorId, JSON.stringify({ seeded_lot: 'LOT-067' }), now);
}

function seedKaaryaData(db: ReturnType<CompanyDbManager['getCompanyDbById']>, workerPay: WorkerPayEngine, actorId: string): void {
  const now = '2026-12-21T09:00:00.000Z';

  db.prepare(
    `INSERT OR IGNORE INTO product_groups (product_group_id, code, name, description, active, created_at, updated_at)
     VALUES ('pg_workwear', 'PG-WORK', 'Workwear Jackets', 'Heavyweight industrial outerwear', 1, ?, ?)`
  ).run(now, now);
  db.prepare(
    `INSERT OR IGNORE INTO product_types (product_type_id, name, active, created_at, updated_at)
     VALUES ('pt_jacket', 'Jacket', 1, ?, ?)`
  ).run(now, now);
  db.prepare(
    `INSERT OR IGNORE INTO brands (brand_id, name, active, created_at, updated_at)
     VALUES ('brd_kaarya', 'Kaarya Pro', 1, ?, ?)`
  ).run(now, now);

  db.prepare(
    `INSERT INTO products (
       product_id, sku, product_code, name, category, unit,
       product_group_id, product_type_id, brand_id, size_group_id, size_group_name,
       sizes_json, selling_price, status, printing_applicable, alteration_hold_enabled,
       alteration_hold_qty_cap, notes, active, created_at, updated_at
     ) VALUES (
       'prd_denim_jkt', 'DJ-501', 'DJ-501', 'Denim Work Jacket', 'Workwear Jackets', 'PCS',
       'pg_workwear', 'pt_jacket', 'brd_kaarya', 'sg_3_piece_suit', '3 Piece Suit',
       ?, 1450, 'ACTIVE', 1, 1, NULL, 'Heavy duty workwear jacket', 1, ?, ?
     )`
  ).run(JSON.stringify(['0', '14', '16', '18', '20', '22/26']), now, now);

  db.prepare(
    `INSERT INTO workers (worker_id, code, name, primary_category, eligible_stages_json, phone, cutter_lot_range_start, cutter_lot_range_end, active, created_at, updated_at)
     VALUES ('wrk_k_suresh', 'KW-00', 'Suresh Naik', 'CUTTER', ?, '9845001000', 1, 50, 1, ?, ?)`
  ).run(JSON.stringify(['CUTTING']), now, now);
  db.prepare(
    `INSERT INTO workers (worker_id, code, name, primary_category, eligible_stages_json, phone, active, created_at, updated_at)
     VALUES ('wrk_k_arjun', 'KW-01', 'Arjun Rao', 'STITCHER', ?, '9845001001', 1, ?, ?)`
  ).run(JSON.stringify(['STITCHING']), now, now);
  db.prepare(
    `INSERT INTO workers (worker_id, code, name, primary_category, eligible_stages_json, phone, active, created_at, updated_at)
     VALUES ('wrk_k_kiran', 'KW-02', 'Kiran Gowda', 'PACKER', ?, '9845001002', 1, ?, ?)`
  ).run(JSON.stringify(['PACKING']), now, now);

  const rates: Array<[string, string, string, string, number, number]> = [
    ['rate_dj_cut', 'CUTTING', 'CUTTER', 'PER_PIECE', 18, 0],
    ['rate_dj_prt', 'PRINTING', 'PRINTING_WORKER', 'PER_PIECE', 10, 0],
    ['rate_dj_sti', 'STITCHING', 'STITCHER', 'PER_PIECE', 45, 12],
    ['rate_dj_pak', 'PACKING', 'PACKER', 'PER_PIECE', 12, 0],
  ];
  const insertRate = db.prepare(
    `INSERT INTO product_worker_rates (
       rate_id, product_id, stage, worker_category, worker_id, size_code,
       rate_basis, rate, alteration_rate, effective_from, version, currency, active, created_at, updated_at
     ) VALUES (?, 'prd_denim_jkt', ?, ?, NULL, NULL, ?, ?, ?, '2026-12-21', 1, 'INR', 1, ?, ?)`
  );
  for (const r of rates) insertRate.run(...r, now, now);

  const snapshot = rates.map((r) => ({
    rate_id: r[0],
    stage: r[1],
    worker_category: r[2],
    worker_id: null,
    size_code: null,
    rate_basis: r[3],
    rate: r[4],
    alteration_rate: r[5],
  }));

  db.prepare(
    `INSERT INTO lots (
       lot_id, lot_number, product_id, cutter_id, status, planned_qty, total_pieces, total_dozens, sizes_json, rate_snapshot_json,
       material_reconciled, defects_resolved, notes, created_at, updated_at
     ) VALUES ('lot_k_01', 'KLOT-001', 'prd_denim_jkt', 'wrk_k_suresh', 'IN_PROGRESS', 40, 40, 3.33, ?, ?, 0, 1, 'Industrial jacket batch — both Per-Piece and Per-Lot hold active', ?, ?)`
  ).run(JSON.stringify({ '14': 12, '16': 16, '18': 12 }), JSON.stringify(snapshot), now, now);

  db.prepare(
    `INSERT INTO lot_stage_assignments (
       assignment_id, idempotency_key, lot_id, product_id, stage, worker_id, size_code,
       assigned_qty, eligible_qty, rejected_qty, accepted_qty, alteration_qty, defective_qty,
       rate_basis_snapshot, rate_snapshot, status, created_at, completed_at
     ) VALUES ('asg_k_1', 'seed_asg_k_1', 'lot_k_01', 'prd_denim_jkt', 'STITCHING', 'wrk_k_arjun', 'ALL', 40, 40, 0, 40, 0, 0, 'PER_PIECE', 45, 'COMPLETED', ?, ?)`
  ).run(now, now);

  db.prepare(
    `INSERT INTO worker_earnings_ledger (
       earning_id, idempotency_key, worker_id, product_id, lot_id, stage, source_type, source_ref_id,
       size_code, qty, rate_basis, rate_snapshot, gross_amount, penalty_amount, adjustment_amount, advance_recovery_amount,
       net_amount, held_amount, per_piece_held_amount, per_lot_held_amount, payable_amount, paid_amount, status, created_at, updated_at
     ) VALUES ('ern_k_1', 'seed_ern_k_1', 'wrk_k_arjun', 'prd_denim_jkt', 'lot_k_01', 'STITCHING', 'PRODUCTION', 'asg_k_1',
       'ALL', 40, 'PER_PIECE', 45, 1800, 0, 0, 0, 1800, 0, 0, 0, 1800, 0, 'PAYABLE', ?, ?)`
  ).run(now, now);

  db.prepare(
    `INSERT INTO packer_piece_balance (
       balance_id, idempotency_key, packer_id, lot_id, product_id, size_code, color,
       original_stitcher_id, original_assignment_id, original_earning_id,
       initial_qty, outstanding_qty, reconciled_qty, status, created_at, updated_at
     ) VALUES ('bal_k_1', 'seed_bal_k_1', 'wrk_k_kiran', 'lot_k_01', 'prd_denim_jkt', '14', 'Indigo',
       'wrk_k_arjun', 'asg_k_1', 'ern_k_1', 12, 12, 0, 'OPEN', ?, ?)`
  ).run(now, now);

  // Both holds ON -> Per-Piece = ₹540, Per-Lot = ₹1800, Total Held = ₹1800 (NOT ₹2340!)
  workerPay.reevaluateLotHolds(db, 'lot_k_01');
  db.prepare('UPDATE company_settings SET next_lot_seq = 2 WHERE id = 1').run();

  db.prepare(
    `INSERT INTO company_audit_log (audit_id, actor_user_id, action, entity_type, entity_id, details_json, created_at)
     VALUES (?, ?, 'WORKSPACE_INITIALIZED', 'COMPANY', 'comp_kaarya', ?, ?)`
  ).run(generateId('aud'), actorId, JSON.stringify({ seeded_lot: 'KLOT-001' }), now);
}
