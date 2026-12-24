import { and, asc, eq } from 'drizzle-orm';
import { db } from './index.ts';
import { companies, companyMemberships, userPreferences, users } from './schema.ts';
import type { AuthorizedCompany, CompanyPermissions, CompanyRole, NexusSessionContext } from '../types.ts';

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
      overrideAdvanceRecoveryCap: true,
      overrideWorkflowWarnings: true,
      reverseEntries: true,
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
    manageProducts: true,
    manageWorkers: true,
    manageLots: true,
    manageProduction: true,
    manageHolds: false,
    manualReleaseHolds: false,
    overrideAdvanceRecoveryCap: false,
    overrideWorkflowWarnings: false,
    reverseEntries: false,
    managePayments: false,
    manageAdvances: false,
    viewReports: true,
    viewAudit: false,
  };
}

export async function getOrCreateUser(uid: string, email: string, fullName?: string) {
  try {
    const cleanEmail = email || `${uid}@nexus.local`;
    const cleanName = fullName?.trim() || cleanEmail.split('@')[0] || 'Nexus User';
    const result = await db
      .insert(users)
      .values({
        uid,
        email: cleanEmail,
        fullName: cleanName,
        lastActiveAt: new Date(),
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email: cleanEmail,
          ...(fullName?.trim() ? { fullName: fullName.trim() } : {}),
          lastActiveAt: new Date(),
        },
      })
      .returning();
    return result[0];
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function buildSessionContextForUser(
  userId: number,
  preferredCompanyId?: string | null
): Promise<NexusSessionContext> {
  const [userRow] = await db.select().from(users).where(eq(users.id, userId));
  if (!userRow) throw new Error('Authenticated user record missing');

  const rows = await db
    .select({
      membership: companyMemberships,
      company: companies,
    })
    .from(companyMemberships)
    .innerJoin(companies, eq(companyMemberships.companyId, companies.id))
    .where(and(eq(companyMemberships.userId, userId), eq(companyMemberships.status, 'ACTIVE')))
    .orderBy(asc(companies.createdAt));

  const mapCompany = (r: (typeof rows)[number]): AuthorizedCompany => {
    const role = (r.membership.role === 'ADMIN' ? 'ADMIN' : 'STAFF') as CompanyRole;
    return {
      company_id: r.company.id,
      company_name: r.company.legalName,
      display_name: r.company.name,
      company_short_code: r.company.shortCode,
      business_type: r.company.businessType,
      location: `${r.company.city}, ${r.company.state}`,
      company_status: r.company.status === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE',
      provisioning_status: 'ACTIVE',
      company_owner_user_id: String(r.company.ownerUserId),
      is_default: r.company.isDefault ? 1 : 0,
      role,
      membership_status: r.membership.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
      permissions: (() => {
        const merged: CompanyPermissions = {
          ...defaultPermissionsForRole(role),
          ...(r.membership.permissions as Partial<CompanyPermissions>),
        };
        const isSup =
          role === 'ADMIN' ||
          r.company.ownerUserId === userId ||
          Boolean(userRow.isInstallationOwner) ||
          Boolean(merged.manualReleaseHolds);
        return {
          ...merged,
          overrideAdvanceRecoveryCap: isSup || Boolean(merged.overrideAdvanceRecoveryCap),
          overrideWorkflowWarnings: isSup || Boolean(merged.overrideWorkflowWarnings),
          reverseEntries: isSup || Boolean(merged.reverseEntries),
        };
      })(),
      last_accessed_at: r.membership.lastAccessedAt ? r.membership.lastAccessedAt.toISOString() : null,
      created_at: r.company.createdAt.toISOString(),
      archived_at: r.company.archivedAt ? r.company.archivedAt.toISOString() : null,
    };
  };

  const allMapped = rows.map(mapCompany);
  const activeCompanies = allMapped.filter((c) => c.company_status === 'ACTIVE');
  const archivedCompanies = allMapped.filter((c) => c.company_status === 'ARCHIVED');

  const [pref] = await db.select().from(userPreferences).where(eq(userPreferences.userId, userId));
  let chosenId = preferredCompanyId ?? pref?.activeCompanyId ?? null;
  let activeCompany = activeCompanies.find((c) => c.company_id === chosenId) ?? null;

  if (!activeCompany && activeCompanies.length > 0) {
    activeCompany = activeCompanies.find((c) => c.is_default === 1) ?? activeCompanies[0];
    chosenId = activeCompany.company_id;
  }

  if (activeCompany) {
    await db
      .insert(userPreferences)
      .values({ userId, activeCompanyId: activeCompany.company_id, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: { activeCompanyId: activeCompany.company_id, updatedAt: new Date() },
      });
  }

  return {
    session_id: `fb_${userRow.uid}`,
    user: {
      global_user_id: String(userRow.id),
      username: userRow.email.split('@')[0] || userRow.uid.slice(0, 12),
      full_name: userRow.fullName || userRow.email,
      email: userRow.email,
      account_status: 'ACTIVE',
      is_installation_owner: userRow.isInstallationOwner ? 1 : 0,
      created_at: userRow.createdAt.toISOString(),
      last_active_at: userRow.lastActiveAt ? userRow.lastActiveAt.toISOString() : null,
    },
    active_company: activeCompany,
    authorized_companies: activeCompanies,
    archived_companies: archivedCompanies,
    integration_status: 'CONNECTED',
  };
}
