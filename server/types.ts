export type CompanyRole = 'ADMIN' | 'STAFF';
export type CompanyStatus = 'ACTIVE' | 'ARCHIVED';
export type ProvisioningStatus = 'PROVISIONING' | 'ACTIVE' | 'FAILED';
export type ProductionStage = 'CUTTING' | 'PRINTING' | 'STITCHING' | 'PACKING';
export type WorkerCategory = 'CUTTER' | 'PRINTING_WORKER' | 'STITCHER' | 'PACKER';
export type RateBasis = 'PER_PIECE' | 'PER_DOZEN' | 'PER_LOT';
export type RatePricingMode = 'INHERIT_GROUP' | 'GROUP_DELTA' | 'FIXED_OVERRIDE';
export type ProductWorkflow = Record<ProductionStage, boolean>;

export interface CompanyPermissions {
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
  managePayments: boolean;
  manageAdvances: boolean;
  viewReports: boolean;
  viewAudit: boolean;
}

export function defaultPermissionsForRole(role: CompanyRole): CompanyPermissions {
  if (role === 'ADMIN') {
    return {
      manageCompanyProfile: true,
      manageUsers: true,
      manageSettings: true,
      manageBackups: true,
      manageArchive: true,
      manageProducts: true,
      manageWorkers: true,
      manageLots: true,
      manageProduction: true,
      manageHolds: true,
      manualReleaseHolds: true,
      managePayments: true,
      manageAdvances: true,
      viewReports: true,
      viewAudit: true,
    };
  }
  return {
    manageCompanyProfile: false,
    manageUsers: false,
    manageSettings: false,
    manageBackups: false,
    manageArchive: false,
    manageProducts: false,
    manageWorkers: false,
    manageLots: true,
    manageProduction: true,
    manageHolds: false,
    manualReleaseHolds: false,
    managePayments: false,
    manageAdvances: false,
    viewReports: true,
    viewAudit: false,
  };
}

export interface GlobalUser {
  global_user_id: string;
  username: string;
  full_name: string;
  email: string | null;
  account_status: 'ACTIVE' | 'INACTIVE';
  is_installation_owner: number;
  created_at: string;
  updated_at: string;
  last_active_at: string | null;
}

export interface CompanyDirectoryEntry {
  company_id: string;
  company_name: string;
  display_name: string;
  company_short_code: string;
  business_type: string;
  location: string;
  database_reference: string;
  company_status: CompanyStatus;
  provisioning_status: ProvisioningStatus;
  company_owner_user_id: string;
  is_default: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface AuthorizedCompany extends CompanyDirectoryEntry {
  role: CompanyRole;
  membership_status: 'ACTIVE' | 'INACTIVE';
  permissions: CompanyPermissions;
  last_accessed_at: string | null;
}

export interface NexusSessionContext {
  session_id: string;
  user: GlobalUser;
  active_company: AuthorizedCompany | null;
  authorized_companies: AuthorizedCompany[];
  archived_companies: AuthorizedCompany[];
  integration_status: 'CONNECTED' | 'DEGRADED';
}

export interface HoldSettings {
  per_piece_hold_enabled: boolean;
  per_lot_hold_enabled: boolean;
  effective_date: string;
  payment_modes: string[];
  allow_partial_payments: boolean;
  auto_advance_recovery: boolean;
  max_advance_recovery_pct: number;
}

export interface HoldRuleOverride {
  override_id: string;
  scope_type: 'CATEGORY' | 'STAGE' | 'PRODUCT' | 'WORKER';
  scope_id: string;
  scope_label: string;
  per_piece_hold_enabled: number | null;
  per_lot_hold_enabled: number | null;
  effective_date: string;
  created_at: string;
}

export interface EffectiveHoldPolicy {
  per_piece_hold_enabled: boolean;
  per_lot_hold_enabled: boolean;
  sources: {
    company_default: { per_piece: boolean; per_lot: boolean };
    overrides_applied: Array<{
      scope_type: string;
      scope_label: string;
      per_piece: number | null;
      per_lot: number | null;
    }>;
  };
}
