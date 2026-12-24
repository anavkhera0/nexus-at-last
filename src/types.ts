export type CompanyRole = 'ADMIN' | 'STAFF';
export type ProductionStage = 'CUTTING' | 'PRINTING' | 'STITCHING' | 'PACKING';
export type WorkerCategory = 'CUTTER' | 'PRINTING_WORKER' | 'STITCHER' | 'PACKER';
export type RateBasis = 'PER_PIECE' | 'PER_DOZEN' | 'PER_LOT';
export type RatePricingMode = 'INHERIT_GROUP' | 'GROUP_DELTA' | 'FIXED_OVERRIDE';
export type ProductWorkflow = Record<ProductionStage, boolean>;
export type ThemeMode = 'dark' | 'light' | 'system';

export type CompanyPermissions = {
  manageCompanyProfile: boolean;
  manageUsers: boolean;
  manageSettings: boolean;
  manageBackups: boolean;
  manageArchive: boolean;
  manageProducts: boolean;
  manageWorkers: boolean;
  manageLots: boolean;
  manageProduction: boolean;
  manageHolds: boolean;
  manualReleaseHolds: boolean;
  overrideAdvanceRecoveryCap?: boolean;
  overrideWorkflowWarnings?: boolean;
  reverseEntries?: boolean;
  managePayments: boolean;
  manageAdvances: boolean;
  viewReports: boolean;
  viewAudit: boolean;
};

export interface GlobalUser {
  global_user_id: string;
  username: string;
  full_name: string;
  email: string | null;
  account_status: 'ACTIVE' | 'INACTIVE';
  is_installation_owner: number;
  created_at: string;
  last_active_at: string | null;
}

export interface AuthorizedCompany {
  company_id: string;
  company_name: string;
  display_name: string;
  company_short_code: string;
  business_type: string;
  location: string;
  company_status: 'ACTIVE' | 'ARCHIVED';
  provisioning_status: 'PROVISIONING' | 'ACTIVE' | 'FAILED';
  company_owner_user_id: string;
  is_default: number;
  role: CompanyRole;
  membership_status: 'ACTIVE' | 'INACTIVE';
  permissions: CompanyPermissions;
  last_accessed_at: string | null;
  created_at: string;
  archived_at: string | null;
}

export interface NexusSessionContext {
  session_id: string;
  user: GlobalUser;
  active_company: AuthorizedCompany | null;
  authorized_companies: AuthorizedCompany[];
  archived_companies: AuthorizedCompany[];
  integration_status: 'CONNECTED' | 'DEGRADED';
}

export type AppNavView =
  | 'dashboard'
  | 'masters'
  | 'lots'
  | 'production'
  | 'alteration'
  | 'packer-balance'
  | 'worker-pay'
  | 'payroll'
  | 'reports'
  | 'settings';

export interface ProductGroupRate {
  group_rate_id?: string;
  product_group_id?: string;
  stage: ProductionStage;
  worker_category: WorkerCategory;
  rate_basis: RateBasis;
  rate: number;
  alteration_rate?: number;
  effective_from?: string;
  version?: number;
}

export interface ProductGroup {
  product_group_id: string;
  code: string | null;
  name: string;
  description: string;
  default_size_group_id?: string | null;
  default_size_group_name?: string | null;
  default_workflow?: ProductWorkflow;
  default_alteration_hold_enabled?: number;
  default_alteration_hold_qty_cap?: number | null;
  active: number;
  product_count?: number;
  rates?: ProductGroupRate[];
}

export interface ProductType {
  product_type_id: string;
  name: string;
  active: number;
  product_count?: number;
}

export interface Brand {
  brand_id: string;
  name: string;
  active: number;
  product_count?: number;
}

export interface SizeItem {
  size_id: string;
  size_group_id: string;
  name: string;
  display_order: number;
  active: number;
}

export interface SizeGroup {
  size_group_id: string;
  name: string;
  description: string;
  display_order: number;
  active: number;
  product_count?: number;
  sizes: SizeItem[];
  all_sizes?: SizeItem[];
}

export interface ReasonMaster {
  reason_id: string;
  reason_type: 'ALTERATION' | 'DEFECT' | 'HOLD_RELEASE' | 'ADJUSTMENT';
  code: string;
  name: string;
  penalty_mode: 'NONE' | 'FIXED' | 'PER_PIECE';
  penalty_amount: number;
  default_penalty_rule_id?: string | null;
  active: number;
}

export interface DefectPenaltyRule {
  penalty_rule_id: string;
  product_id: string | null;
  product_name?: string | null;
  product_sku?: string | null;
  stage: ProductionStage | null;
  defect_category: string;
  penalty_basis: 'FIXED' | 'PER_PIECE';
  penalty_amount: number;
  active: number;
}
