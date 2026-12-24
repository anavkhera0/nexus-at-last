import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// ---------------------------------------------------------------------------
// 1. AUTHENTICATION & MULTI-COMPANY TENANCY
// ---------------------------------------------------------------------------
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  fullName: text('full_name').notNull().default(''),
  isInstallationOwner: boolean('is_installation_owner').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastActiveAt: timestamp('last_active_at', { withTimezone: true }),
});

export const companies = pgTable('companies', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  legalName: text('legal_name').notNull(),
  shortCode: text('short_code').notNull(),
  businessType: text('business_type').notNull().default('Garment Manufacturing'),
  industry: text('industry').notNull().default('Apparel'),
  city: text('city').notNull().default('Surat'),
  state: text('state').notNull().default('Gujarat'),
  country: text('country').notNull().default('India'),
  address: text('address').notNull().default(''),
  postalCode: text('postal_code').notNull().default(''),
  phone: text('phone').notNull().default(''),
  email: text('email').notNull().default(''),
  ownerUserId: integer('owner_user_id')
    .references(() => users.id)
    .notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  status: text('status').notNull().default('ACTIVE'), // ACTIVE | ARCHIVED
  archivedAt: timestamp('archived_at', { withTimezone: true }),

  // WLO & Financial Policy Settings (Company-level defaults)
  baseCurrency: text('base_currency').notNull().default('INR'),
  decimalPrecision: integer('decimal_precision').notNull().default(2),
  dateFormat: text('date_format').notNull().default('DD-MMM-YYYY'),
  lotPrefix: text('lot_prefix').notNull().default('LOT'),
  nextLotSeq: integer('next_lot_seq').notNull().default(1),
  cutterRangeMode: text('cutter_range_mode').notNull().default('WARN'), // WARN | STRICT
  requireStageConfirmation: boolean('require_stage_confirmation').notNull().default(true),
  packingSplitStrict: boolean('packing_split_strict').notNull().default(true),
  partialReturnEnabled: boolean('partial_return_enabled').notNull().default(true),
  reinspectionRequired: boolean('reinspection_required').notNull().default(false),
  perPieceHoldEnabled: boolean('per_piece_hold_enabled').notNull().default(true),
  perLotHoldEnabled: boolean('per_lot_hold_enabled').notNull().default(false),
  holdEffectiveDate: text('hold_effective_date').notNull().default('2026-01-01'),
  defaultPerPieceHold: numeric('default_per_piece_hold', { precision: 12, scale: 4 }).notNull().default('0.0000'),
  defaultPerLotHoldPct: numeric('default_per_lot_hold_pct', { precision: 5, scale: 2 }).notNull().default('100.00'),
  allowPartialPayments: boolean('allow_partial_payments').notNull().default(true),
  autoAdvanceRecovery: boolean('auto_advance_recovery').notNull().default(false),
  maxAdvanceRecoveryPct: numeric('max_advance_recovery_pct', { precision: 5, scale: 2 }).notNull().default('50.00'),
  paymentModes: jsonb('payment_modes').$type<string[]>().notNull().default(['Cash', 'Bank', 'UPI']),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const companyMemberships = pgTable(
  'company_memberships',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    role: text('role').notNull().default('STAFF'), // ADMIN | STAFF
    status: text('status').notNull().default('ACTIVE'), // ACTIVE | INACTIVE
    permissions: jsonb('permissions').$type<Record<string, boolean>>().notNull(),
    lastAccessedAt: timestamp('last_accessed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('company_memberships_user_company_idx').on(t.userId, t.companyId)]
);

export const userPreferences = pgTable('user_preferences', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  activeCompanyId: text('active_company_id').references(() => companies.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// 2. MASTERS: SIZE GROUPS, PRODUCT GROUPS, TYPES, BRANDS, PRODUCTS & RATES
// ---------------------------------------------------------------------------
export interface SizeGroupEntry {
  size_id: string;
  name: string;
  display_order: number;
  active: boolean;
}

export const sizeGroups = pgTable(
  'size_groups',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    displayOrder: integer('display_order').notNull().default(10),
    sizes: jsonb('sizes').$type<SizeGroupEntry[]>().notNull().default([]),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('size_groups_company_name_idx').on(t.companyId, t.name)]
);

export const productGroups = pgTable(
  'product_groups',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    code: text('code'),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    defaultSizeGroupId: text('default_size_group_id').references(() => sizeGroups.id, { onDelete: 'set null' }),
    defaultWorkflow: jsonb('default_workflow')
      .$type<{ CUTTING: boolean; PRINTING: boolean; STITCHING: boolean; PACKING: boolean }>()
      .notNull()
      .default({ CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true }),
    defaultAltHoldEnabled: boolean('default_alt_hold_enabled').notNull().default(true),
    defaultAltHoldQtyCap: integer('default_alt_hold_qty_cap'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('product_groups_company_name_idx').on(t.companyId, t.name)]
);

export const productGroupStageRates = pgTable('product_group_stage_rates', {
  id: text('id').primaryKey(),
  companyId: text('company_id')
    .references(() => companies.id, { onDelete: 'cascade' })
    .notNull(),
  productGroupId: text('product_group_id')
    .references(() => productGroups.id, { onDelete: 'cascade' })
    .notNull(),
  stage: text('stage').notNull(), // CUTTING | PRINTING | STITCHING | PACKING
  workerCategory: text('worker_category').notNull(), // CUTTER | PRINTING_WORKER | STITCHER | PACKER
  rateBasis: text('rate_basis').notNull().default('PER_DOZEN'), // PER_PIECE | PER_DOZEN | PER_LOT
  rate: numeric('rate', { precision: 12, scale: 4 }).notNull(),
  alterationRate: numeric('alteration_rate', { precision: 12, scale: 4 }).notNull().default('0.0000'),
  effectiveFrom: text('effective_from').notNull().default('2026-01-01'),
  version: integer('version').notNull().default(1),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const productTypes = pgTable('product_types', {
  id: text('id').primaryKey(),
  companyId: text('company_id')
    .references(() => companies.id, { onDelete: 'cascade' })
    .notNull(),
  name: text('name').notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const brands = pgTable('brands', {
  id: text('id').primaryKey(),
  companyId: text('company_id')
    .references(() => companies.id, { onDelete: 'cascade' })
    .notNull(),
  name: text('name').notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const products = pgTable(
  'products',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    sku: text('sku').notNull(),
    productCode: text('product_code'),
    name: text('name').notNull(),
    category: text('category').notNull().default('Finished Goods'),
    unit: text('unit').notNull().default('PCS'),
    productGroupId: text('product_group_id').references(() => productGroups.id, { onDelete: 'set null' }),
    productTypeId: text('product_type_id').references(() => productTypes.id, { onDelete: 'set null' }),
    brandId: text('brand_id').references(() => brands.id, { onDelete: 'set null' }),
    sizeGroupId: text('size_group_id').references(() => sizeGroups.id, { onDelete: 'set null' }),
    defaultCutterId: text('default_cutter_id').references((): AnyPgColumn => workers.id, { onDelete: 'set null' }),
    defaultDefectRuleId: text('default_defect_rule_id').references((): AnyPgColumn => defectPenaltyRules.id, { onDelete: 'set null' }),
    sizeGroupName: text('size_group_name').notNull().default(''),
    sizeMode: text('size_mode').notNull().default('SIZE_GROUP'), // SIZE_GROUP | CUSTOM
    customSizes: jsonb('custom_sizes').$type<string[]>().notNull().default([]),
    sizes: jsonb('sizes').$type<string[]>().notNull().default([]),
    sellingPrice: numeric('selling_price', { precision: 12, scale: 2 }).notNull().default('0.00'),
    status: text('status').notNull().default('ACTIVE'), // DRAFT | ACTIVE | INACTIVE
    printingApplicable: boolean('printing_applicable').notNull().default(true),
    workflow: jsonb('workflow')
      .$type<{ CUTTING: boolean; PRINTING: boolean; STITCHING: boolean; PACKING: boolean }>()
      .notNull()
      .default({ CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true }),
    workflowInherited: boolean('workflow_inherited').notNull().default(true),
    altHoldEnabled: boolean('alt_hold_enabled').notNull().default(true),
    altHoldQtyCap: integer('alt_hold_qty_cap'),
    notes: text('notes').notNull().default(''),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('products_company_sku_idx').on(t.companyId, t.sku)]
);

export const productRates = pgTable('product_rates', {
  id: text('id').primaryKey(),
  companyId: text('company_id')
    .references(() => companies.id, { onDelete: 'cascade' })
    .notNull(),
  productId: text('product_id')
    .references(() => products.id, { onDelete: 'cascade' })
    .notNull(),
  stage: text('stage').notNull(), // CUTTING | PRINTING | STITCHING | PACKING
  workerCategory: text('worker_category').notNull(),
  workerId: text('worker_id').references((): AnyPgColumn => workers.id, { onDelete: 'set null' }),
  sizeCode: text('size_code'),
  pricingMode: text('pricing_mode').notNull().default('INHERIT_GROUP'), // INHERIT_GROUP | GROUP_DELTA | FIXED_OVERRIDE
  rateBasis: text('rate_basis').notNull().default('PER_DOZEN'),
  rate: numeric('rate', { precision: 12, scale: 4 }).notNull().default('0.0000'),
  deltaAmount: numeric('delta_amount', { precision: 12, scale: 4 }).notNull().default('0.0000'),
  deltaBasis: text('delta_basis'),
  overrideReason: text('override_reason').notNull().default(''),
  alterationRate: numeric('alteration_rate', { precision: 12, scale: 4 }).notNull().default('0.0000'),
  effectiveFrom: text('effective_from').notNull().default('2026-01-01'),
  version: integer('version').notNull().default(1),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// 3. WORKERS, REASONS, DEFECT PENALTIES & HOLD OVERRIDES
// ---------------------------------------------------------------------------
export const workers = pgTable(
  'workers',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    primaryCategory: text('primary_category').notNull(), // CUTTER | PRINTING_WORKER | STITCHER | PACKER
    eligibleStages: jsonb('eligible_stages').$type<string[]>().notNull().default([]),
    phone: text('phone').notNull().default(''),
    cutterLotRangeStart: integer('cutter_lot_range_start'),
    cutterLotRangeEnd: integer('cutter_lot_range_end'),
    preferredPaymentMode: text('preferred_payment_mode'),
    advanceBalance: numeric('advance_balance', { precision: 12, scale: 2 }).notNull().default('0.00'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('workers_company_code_idx').on(t.companyId, t.code)]
);

export const reasonMasters = pgTable('reason_masters', {
  id: text('id').primaryKey(),
  companyId: text('company_id')
    .references(() => companies.id, { onDelete: 'cascade' })
    .notNull(),
  reasonType: text('reason_type').notNull(), // ALTERATION | DEFECT | HOLD_RELEASE | ADJUSTMENT
  code: text('code').notNull(),
  name: text('name').notNull(),
  penaltyMode: text('penalty_mode').notNull().default('NONE'), // NONE | FIXED | PER_PIECE
  penaltyAmount: numeric('penalty_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
  defaultPenaltyRuleId: text('default_penalty_rule_id').references((): AnyPgColumn => defectPenaltyRules.id, { onDelete: 'set null' }),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const defectPenaltyRules = pgTable('defect_penalty_rules', {
  id: text('id').primaryKey(),
  companyId: text('company_id')
    .references(() => companies.id, { onDelete: 'cascade' })
    .notNull(),
  productId: text('product_id').references(() => products.id, { onDelete: 'set null' }),
  stage: text('stage'),
  defectCategory: text('defect_category').notNull(),
  penaltyBasis: text('penalty_basis').notNull().default('PER_PIECE'), // FIXED | PER_PIECE
  penaltyAmount: numeric('penalty_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const holdRuleOverrides = pgTable(
  'hold_rule_overrides',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    scopeType: text('scope_type').notNull(), // CATEGORY | STAGE | PRODUCT | WORKER
    scopeId: text('scope_id').notNull(),
    scopeLabel: text('scope_label').notNull(),
    perPieceHoldEnabled: boolean('per_piece_hold_enabled'),
    perLotHoldEnabled: boolean('per_lot_hold_enabled'),
    perPieceRate: numeric('per_piece_rate', { precision: 12, scale: 4 }),
    perLotHoldPct: numeric('per_lot_hold_pct', { precision: 5, scale: 2 }),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('hold_overrides_company_scope_idx').on(t.companyId, t.scopeType, t.scopeId)]
);

// ---------------------------------------------------------------------------
// 4. LOTS, SNAPSHOTS, PRODUCTION & 3-WAY PACKING SPLIT
// ---------------------------------------------------------------------------
export interface SnapshotRateItem {
  rate_id: string;
  stage: 'CUTTING' | 'PRINTING' | 'STITCHING' | 'PACKING';
  worker_category: string;
  worker_id: string | null;
  size_code: string | null;
  pricing_mode: 'INHERIT_GROUP' | 'GROUP_DELTA' | 'FIXED_OVERRIDE';
  rate_basis: 'PER_PIECE' | 'PER_DOZEN' | 'PER_LOT';
  rate: number;
  rate_per_dozen: number;
  rate_per_piece: number;
  delta_amount: number;
  alteration_rate: number;
  override_reason?: string;
  explain: string;
}

export interface LotSnapshotMeta {
  product_group_id: string | null;
  product_group_name: string | null;
  size_mode: 'SIZE_GROUP' | 'CUSTOM';
  size_group_name: string;
  ordered_sizes: string[];
  printing_applicable: boolean;
  workflow: { CUTTING: boolean; PRINTING: boolean; STITCHING: boolean; PACKING: boolean };
  alteration_hold_enabled: boolean;
  alteration_hold_qty_cap: number | null;
  captured_at: string;
}

export const lots = pgTable(
  'lots',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    lotNumber: text('lot_number').notNull(),
    productId: text('product_id')
      .references(() => products.id)
      .notNull(),
    productGroupId: text('product_group_id').references(() => productGroups.id, { onDelete: 'set null' }),
    sizeGroupId: text('size_group_id').references(() => sizeGroups.id, { onDelete: 'set null' }),
    cutterId: text('cutter_id').references(() => workers.id),
    plannedQty: integer('planned_qty').notNull(),
    totalPieces: integer('total_pieces').notNull(),
    totalDozens: numeric('total_dozens', { precision: 12, scale: 4 }).notNull(),
    orderedSizes: jsonb('ordered_sizes').$type<string[]>().notNull().default([]),
    sizesQty: jsonb('sizes_qty').$type<Record<string, number>>().notNull().default({}),
    status: text('status').notNull().default('IN_PROGRESS'), // PLANNED | IN_PROGRESS | COMPLETED | CLOSED
    snapshotRates: jsonb('snapshot_rates').$type<SnapshotRateItem[]>().notNull().default([]),
    snapshotMeta: jsonb('snapshot_meta').$type<LotSnapshotMeta>().notNull(),
    notes: text('notes').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('lots_company_number_idx').on(t.companyId, t.lotNumber),
    index('lots_company_status_idx').on(t.companyId, t.status),
    check('lots_planned_qty_positive_check', sql`${t.plannedQty} > 0`),
    check('lots_total_pieces_nonneg_check', sql`${t.totalPieces} >= 0`),
  ]
);

export const productionEntries = pgTable(
  'production_entries',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    lotId: text('lot_id')
      .references(() => lots.id, { onDelete: 'cascade' })
      .notNull(),
    stage: text('stage').notNull(), // CUTTING | PRINTING | STITCHING | PACKING
    workerId: text('worker_id')
      .references(() => workers.id)
      .notNull(),
    sizeCode: text('size_code').notNull().default('ALL'),
    assignedQty: integer('assigned_qty').notNull(),
    acceptedQty: integer('accepted_qty').notNull(),
    alterationQty: integer('alteration_qty').notNull().default(0),
    defectiveQty: integer('defective_qty').notNull().default(0),
    eligibleQty: integer('eligible_qty').notNull(),
    rateApplied: numeric('rate_applied', { precision: 12, scale: 4 }).notNull(),
    rateBasis: text('rate_basis').notNull(),
    rateSource: text('rate_source').notNull().default('LOT_SNAPSHOT'),
    rateExplain: text('rate_explain').notNull().default(''),
    grossWage: numeric('gross_wage', { precision: 12, scale: 2 }).notNull(),
    status: text('status').notNull().default('COMPLETED'), // COMPLETED | REVERSED
    reversedAt: timestamp('reversed_at', { withTimezone: true }),
    reversalReason: text('reversal_reason'),
    reversedByUserId: integer('reversed_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('production_entries_company_lot_stage_idx').on(t.companyId, t.lotId, t.stage),
    check('prod_entries_assigned_positive_check', sql`${t.assignedQty} > 0`),
    check('prod_entries_qtys_nonneg_check', sql`${t.acceptedQty} >= 0 AND ${t.alterationQty} >= 0 AND ${t.defectiveQty} >= 0 AND ${t.eligibleQty} >= 0`),
  ]
);

export const packingSplitEntries = pgTable(
  'packing_split_entries',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    lotId: text('lot_id')
      .references(() => lots.id, { onDelete: 'cascade' })
      .notNull(),
    productionEntryId: text('production_entry_id')
      .references(() => productionEntries.id, { onDelete: 'cascade' })
      .notNull(),
    packerId: text('packer_id')
      .references(() => workers.id)
      .notNull(),
    stitcherId: text('stitcher_id').references(() => workers.id),
    sizeCode: text('size_code').notNull().default('ALL'),
    inputQty: integer('input_qty').notNull(),
    acceptedQty: integer('accepted_qty').notNull(),
    alterationQty: integer('alteration_qty').notNull().default(0),
    defectiveQty: integer('defective_qty').notNull().default(0),
    alterationReason: text('alteration_reason').notNull().default(''),
    defectReason: text('defect_reason').notNull().default(''),
    defectPenaltyRuleId: text('defect_penalty_rule_id').references(() => defectPenaltyRules.id, { onDelete: 'set null' }),
    defectPenaltyAmount: numeric('defect_penalty_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    packerWage: numeric('packer_wage', { precision: 12, scale: 2 }).notNull(),
    rateApplied: numeric('rate_applied', { precision: 12, scale: 4 }).notNull(),
    rateSource: text('rate_source').notNull().default('LOT_SNAPSHOT'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'packing_split_3way_check',
      sql`${t.acceptedQty} + ${t.alterationQty} + ${t.defectiveQty} = ${t.inputQty}`
    ),
  ]
);

// ---------------------------------------------------------------------------
// 5. PACKER PIECE BALANCE, ALTERATIONS & DEFECTS
// ---------------------------------------------------------------------------
export const packerPieceBalances = pgTable(
  'packer_piece_balances',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    packerId: text('packer_id')
      .references(() => workers.id)
      .notNull(),
    lotId: text('lot_id')
      .references(() => lots.id, { onDelete: 'cascade' })
      .notNull(),
    productId: text('product_id')
      .references(() => products.id)
      .notNull(),
    packingSplitEntryId: text('packing_split_entry_id').references(() => packingSplitEntries.id, { onDelete: 'set null' }),
    originalStitcherId: text('original_stitcher_id').references(() => workers.id),
    sizeCode: text('size_code').notNull().default('ALL'),
    initialQty: integer('initial_qty').notNull(),
    reconciledQty: integer('reconciled_qty').notNull().default(0),
    outstandingQty: integer('outstanding_qty').notNull(),
    status: text('status').notNull().default('OPEN'), // OPEN | PARTIALLY_RECONCILED | RECONCILED
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('packer_balances_company_packer_status_idx').on(t.companyId, t.packerId, t.status),
    check('packer_balance_initial_pos_check', sql`${t.initialQty} > 0`),
    check('packer_balance_qtys_nonneg_check', sql`${t.reconciledQty} >= 0 AND ${t.outstandingQty} >= 0`),
    check('packer_balance_sum_check', sql`${t.reconciledQty} + ${t.outstandingQty} = ${t.initialQty}`),
  ]
);

export const packerReconciliations = pgTable('packer_reconciliations', {
  id: text('id').primaryKey(),
  companyId: text('company_id')
    .references(() => companies.id, { onDelete: 'cascade' })
    .notNull(),
  balanceId: text('balance_id')
    .references(() => packerPieceBalances.id, { onDelete: 'cascade' })
    .notNull(),
  alterationId: text('alteration_id').references((): AnyPgColumn => alterations.id, { onDelete: 'set null' }),
  packerId: text('packer_id')
    .references(() => workers.id)
    .notNull(),
  lotId: text('lot_id')
    .references(() => lots.id, { onDelete: 'cascade' })
    .notNull(),
  sizeCode: text('size_code').notNull(),
  qtyReconciled: integer('qty_reconciled').notNull(),
  notes: text('notes').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const alterations = pgTable(
  'alterations',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    lotId: text('lot_id')
      .references(() => lots.id, { onDelete: 'cascade' })
      .notNull(),
    productId: text('product_id')
      .references(() => products.id)
      .notNull(),
    packingSplitEntryId: text('packing_split_entry_id').references(() => packingSplitEntries.id, { onDelete: 'set null' }),
    sourceBalanceId: text('source_balance_id').references(() => packerPieceBalances.id, { onDelete: 'set null' }),
    packerId: text('packer_id')
      .references(() => workers.id)
      .notNull(),
    originalStitcherId: text('original_stitcher_id').references(() => workers.id),
    alterationWorkerId: text('alteration_worker_id').references(() => workers.id),
    sizeCode: text('size_code').notNull().default('ALL'),
    qty: integer('qty').notNull(),
    returnedQty: integer('returned_qty').notNull().default(0),
    reason: text('reason').notNull().default(''),
    alterationRateSnapshot: numeric('alteration_rate_snapshot', { precision: 12, scale: 4 }).notNull().default('0.0000'),
    alterationRateBasisSnapshot: text('alteration_rate_basis_snapshot').notNull().default('PER_DOZEN'),
    status: text('status').notNull().default('PENDING'), // PENDING | IN_STITCHING | PARTIALLY_RETURNED | CORRECTED_RETURNED
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('alterations_company_lot_status_idx').on(t.companyId, t.lotId, t.status),
    check('alterations_qty_positive_check', sql`${t.qty} > 0`),
    check('alterations_returned_bounds_check', sql`${t.returnedQty} >= 0 AND ${t.returnedQty} <= ${t.qty}`),
  ]
);

export const defects = pgTable('defects', {
  id: text('id').primaryKey(),
  companyId: text('company_id')
    .references(() => companies.id, { onDelete: 'cascade' })
    .notNull(),
  lotId: text('lot_id')
    .references(() => lots.id, { onDelete: 'cascade' })
    .notNull(),
  productId: text('product_id')
    .references(() => products.id)
    .notNull(),
  productionEntryId: text('production_entry_id').references(() => productionEntries.id, { onDelete: 'set null' }),
  packingSplitEntryId: text('packing_split_entry_id').references(() => packingSplitEntries.id, { onDelete: 'set null' }),
  stage: text('stage').notNull(),
  workerId: text('worker_id')
    .references(() => workers.id)
    .notNull(),
  sizeCode: text('size_code').notNull().default('ALL'),
  qty: integer('qty').notNull(),
  defectType: text('defect_type').notNull(),
  penaltyRuleId: text('penalty_rule_id').references(() => defectPenaltyRules.id, { onDelete: 'set null' }),
  penaltyAmount: numeric('penalty_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
  actualDeductedAmount: numeric('actual_deducted_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
  attributionStatus: text('attribution_status').notNull().default('NO_PENALTY'), // NO_PENALTY | APPLIED | CAPPED_AT_UNPAID | UNATTRIBUTED
  status: text('status').notNull().default('LOGGED'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// 6. WORKER EARNINGS LEDGER, HOLDS, ADVANCES & PAYMENTS
// ---------------------------------------------------------------------------
export const workerEarningsLedger = pgTable(
  'worker_earnings_ledger',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    lotId: text('lot_id')
      .references(() => lots.id, { onDelete: 'cascade' })
      .notNull(),
    productId: text('product_id')
      .references(() => products.id)
      .notNull(),
    workerId: text('worker_id')
      .references(() => workers.id)
      .notNull(),
    assignmentId: text('assignment_id'),
    productionEntryId: text('production_entry_id').references(() => productionEntries.id, { onDelete: 'set null' }),
    alterationId: text('alteration_id').references(() => alterations.id, { onDelete: 'set null' }),
    stage: text('stage').notNull(),
    sourceType: text('source_type').notNull().default('STAGE_OUTPUT'), // STAGE_OUTPUT | ALTERATION_RETURN
    sizeCode: text('size_code').notNull().default('ALL'),
    qty: integer('qty').notNull(),
    rateBasis: text('rate_basis').notNull(),
    rateSnapshot: numeric('rate_snapshot', { precision: 12, scale: 4 }).notNull(),
    rateSource: text('rate_source').notNull().default('LOT_SNAPSHOT'),
    rateExplain: text('rate_explain').notNull().default(''),
    grossAmount: numeric('gross_amount', { precision: 12, scale: 2 }).notNull(),
    penaltyAmount: numeric('penalty_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    netAmount: numeric('net_amount', { precision: 12, scale: 2 }).notNull(),
    perPieceHeldAmount: numeric('per_piece_held_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    perLotHeldAmount: numeric('per_lot_held_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    heldAmount: numeric('held_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    payableAmount: numeric('payable_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    paidAmount: numeric('paid_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    holdPolicySnapshot: jsonb('hold_policy_snapshot').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status').notNull().default('PAYABLE'), // ON_HOLD | PAYABLE | PARTIALLY_PAID | PAID | REVERSED
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('earnings_company_worker_status_idx').on(t.companyId, t.workerId, t.status),
    check('earnings_qty_positive_check', sql`${t.qty} > 0`),
    check('earnings_amounts_nonneg_check', sql`${t.grossAmount} >= 0 AND ${t.heldAmount} >= 0 AND ${t.paidAmount} >= 0`),
  ]
);

export const workerLotHolds = pgTable(
  'worker_lot_holds',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    lotId: text('lot_id')
      .references(() => lots.id, { onDelete: 'cascade' })
      .notNull(),
    workerId: text('worker_id')
      .references(() => workers.id, { onDelete: 'cascade' })
      .notNull(),
    productId: text('product_id')
      .references(() => products.id)
      .notNull(),
    stage: text('stage').notNull(),
    originalQty: integer('original_qty').notNull().default(0),
    unresolvedQty: integer('unresolved_qty').notNull().default(0),
    grossAmount: numeric('gross_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    perPieceHoldAmount: numeric('per_piece_hold_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    perLotHoldAmount: numeric('per_lot_hold_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    heldAmount: numeric('held_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    perPieceReason: text('per_piece_reason').notNull().default(''),
    perLotReason: text('per_lot_reason').notNull().default(''),
    otherReason: text('other_reason').notNull().default(''),
    appliedScope: text('applied_scope').notNull().default('Company Default'),
    releaseCondition: text('release_condition').notNull().default('Immediate Payable'),
    manualOverride: boolean('manual_override').notNull().default(false),
    manualReleaseReason: text('manual_release_reason'),
    releasedByUserId: integer('released_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    status: text('status').notNull().default('ACTIVE'), // ACTIVE | RELEASED
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('worker_lot_holds_lot_worker_idx').on(t.lotId, t.workerId)]
);

export const workerAdvances = pgTable(
  'worker_advances',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    workerId: text('worker_id')
      .references(() => workers.id, { onDelete: 'cascade' })
      .notNull(),
    amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
    recoveredAmount: numeric('recovered_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
    remainingAmount: numeric('remaining_amount', { precision: 12, scale: 2 }).notNull(),
    paymentMode: text('payment_mode').notNull().default('Cash'),
    reference: text('reference').notNull().default(''),
    note: text('note').notNull().default(''),
    advanceDate: timestamp('advance_date', { withTimezone: true }).notNull().defaultNow(),
    status: text('status').notNull().default('OPEN'), // OPEN | PARTIALLY_RECOVERED | RECOVERED | REVERSED
    reversedAt: timestamp('reversed_at', { withTimezone: true }),
    reversalReason: text('reversal_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('advances_amount_positive_check', sql`${t.amount} > 0`),
    check('advances_recovery_nonneg_check', sql`${t.recoveredAmount} >= 0 AND ${t.remainingAmount} >= 0`),
  ]
);

export const workerPayments = pgTable(
  'worker_payments',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    workerId: text('worker_id')
      .references(() => workers.id, { onDelete: 'cascade' })
      .notNull(),
    totalPaid: numeric('total_paid', { precision: 12, scale: 2 }).notNull(),
    advanceRecovered: numeric('advance_recovered', { precision: 12, scale: 2 }).notNull().default('0.00'),
    grossSettled: numeric('gross_settled', { precision: 12, scale: 2 }).notNull(),
    maxRecoveryCapApplied: numeric('max_recovery_cap_applied', { precision: 5, scale: 2 }).notNull().default('50.00'),
    paymentMode: text('payment_mode').notNull().default('Cash'),
    reference: text('reference').notNull().default(''),
    note: text('note').notNull().default(''),
    paymentDate: timestamp('payment_date', { withTimezone: true }).notNull().defaultNow(),
    allocations: jsonb('allocations').$type<Array<{ earning_id: string; settled: number }>>().notNull().default([]),
    syncStatus: text('sync_status').notNull().default('SETTLED'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('payments_amounts_nonneg_check', sql`${t.totalPaid} >= 0 AND ${t.advanceRecovered} >= 0`),
    check('payments_gross_tieout_check', sql`${t.grossSettled} = ${t.totalPaid} + ${t.advanceRecovered}`),
  ]
);

export const workerPaymentAllocations = pgTable(
  'worker_payment_allocations',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    paymentId: text('payment_id')
      .references(() => workerPayments.id, { onDelete: 'cascade' })
      .notNull(),
    earningId: text('earning_id').references(() => workerEarningsLedger.id, { onDelete: 'set null' }),
    advanceId: text('advance_id').references(() => workerAdvances.id, { onDelete: 'set null' }),
    allocationType: text('allocation_type').notNull(), // EARNING | ADVANCE_RECOVERY
    allocatedAmount: numeric('allocated_amount', { precision: 12, scale: 2 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('payment_allocations_company_payment_idx').on(t.companyId, t.paymentId),
    uniqueIndex('payment_allocations_payment_earning_idx').on(t.paymentId, t.earningId),
    check('payment_alloc_amount_positive_check', sql`${t.allocatedAmount} > 0`),
  ]
);

// ---------------------------------------------------------------------------
// 7. AUDIT LOGS, SECURITY EVENTS & JSON BACKUPS
// ---------------------------------------------------------------------------
export const companyAuditLogs = pgTable('company_audit_logs', {
  id: text('id').primaryKey(),
  companyId: text('company_id')
    .references(() => companies.id, { onDelete: 'cascade' })
    .notNull(),
  actorUserId: integer('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  action: text('action').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const securityEvents = pgTable('security_events', {
  id: text('id').primaryKey(),
  eventType: text('event_type').notNull(),
  actorUserId: integer('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  companyId: text('company_id'),
  outcome: text('outcome').notNull(), // ALLOWED | DENIED | INFO | WARNING
  message: text('message').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const backupRecords = pgTable('backup_records', {
  id: text('id').primaryKey(),
  companyId: text('company_id').references(() => companies.id, { onDelete: 'cascade' }),
  scope: text('scope').notNull().default('COMPANY'), // COMPANY | FULL
  filename: text('filename').notNull(),
  checksumSha256: text('checksum_sha256').notNull(),
  encrypted: boolean('encrypted').notNull().default(false),
  sizeBytes: integer('size_bytes').notNull().default(0),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
  status: text('status').notNull().default('VERIFIED'),
  createdByUserId: integer('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: text('id').primaryKey(),
    companyId: text('company_id')
      .references(() => companies.id, { onDelete: 'cascade' })
      .notNull(),
    endpoint: text('endpoint').notNull(),
    key: text('key').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: jsonb('response_body').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('idempotency_company_endpoint_key_idx').on(t.companyId, t.endpoint, t.key)]
);
