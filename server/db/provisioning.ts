import fs from 'node:fs';
import { resolveSafeCompanyDbPath } from '../config';
import { generateId, normalizeCode, roundMoney } from '../security';
import { defaultPermissionsForRole } from '../types';
import { CompanyDbManager } from './companyDb';
import { InstallationDb } from './installationDb';

export interface CreateCompanyInput {
  legal_name: string;
  display_name: string;
  trade_name?: string;
  short_code: string;
  business_type?: string;
  industry?: string;
  phone?: string;
  email?: string;
  website?: string;
  country?: string;
  state?: string;
  city?: string;
  address?: string;
  postal_code?: string;
  base_currency?: string;
  fy_start?: string;
  fy_end?: string;
  time_zone?: string;
  default_payment_terms_days?: number;
  decimal_precision?: number;
  lot_prefix?: string;
  next_lot_seq?: number;
  sku_prefix?: string;
  cutter_min_size?: string;
  cutter_max_size?: string;
  per_piece_hold_enabled?: boolean;
  per_lot_hold_enabled?: boolean;
  allow_partial_payments?: boolean;
  auto_advance_recovery?: boolean;
  max_advance_recovery_pct?: number;
  payment_modes?: string[];
  master_setup_mode?: 'FRESH' | 'COPY' | 'IMPORT';
  copy_source_company_id?: string;
  copy_modules?: Array<'PRODUCTS' | 'WORKERS'>;
  imported_products?: Array<{ sku: string; name: string; category?: string; sizes?: string[]; selling_price?: number }>;
  additional_users?: Array<{ global_user_id?: string; username?: string; full_name?: string; email?: string; role: 'ADMIN' | 'STAFF' }>;
  is_default?: boolean;
  /** Used strictly by automated crash-recovery tests */
  injectFailAfterStep?: number;
  fixedCompanyId?: string;
}

export class ProvisioningEngine {
  constructor(
    private readonly installDb: InstallationDb,
    private readonly companyDbManager: CompanyDbManager
  ) {}

  public provisionCompany(creatorUserId: string, input: CreateCompanyInput): { company_id: string; database_reference: string } {
    const creator = this.installDb.getUserById(creatorUserId);
    if (!creator || creator.account_status !== 'ACTIVE') {
      throw new Error('Authenticated active user is required to create a company');
    }

    const shortCode = normalizeCode(input.short_code);
    if (!input.legal_name?.trim() || !input.display_name?.trim() || !shortCode || shortCode.length < 2) {
      throw new Error('Legal name, display name, and a unique short code (min 2 chars) are required');
    }

    const existingCode = this.installDb.getCompanyByShortCode(shortCode);
    if (existingCode) {
      throw new Error(`Company short code "${shortCode}" is already in use`);
    }

    const dupName = this.installDb.db
      .prepare("SELECT company_id FROM company_directory WHERE lower(company_name) = ? AND company_status = 'ACTIVE'")
      .get(input.legal_name.trim().toLowerCase()) as { company_id: string } | undefined;
    if (dupName) {
      throw new Error(`An active company named "${input.legal_name.trim()}" already exists`);
    }

    // Validate copy source authorization upfront
    if (input.master_setup_mode === 'COPY' && input.copy_source_company_id) {
      const sourceAuth = this.installDb.getAuthorizedCompany(creatorUserId, input.copy_source_company_id);
      if (!sourceAuth) {
        throw new Error('Not authorized to copy masters from the selected source company');
      }
    }

    const companyId = input.fixedCompanyId || generateId('comp');
    const databaseReference = `${companyId}.db`;
    const journalId = generateId('prj');
    const now = new Date().toISOString();

    const maybeFail = (step: number) => {
      if (input.injectFailAfterStep === step) {
        throw new Error(`Injected provisioning failure after step ${step}`);
      }
    };

    try {
      // Step 1: Journal & Directory Entry with PROVISIONING status
      this.installDb.runInTransaction(() => {
        this.installDb.db
          .prepare(
            `INSERT INTO provisioning_journal (
               journal_id, company_id, database_reference, creator_user_id,
               company_name, display_name, company_short_code, business_type, location,
               step_reached, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'IN_PROGRESS', ?, ?)`
          )
          .run(
            journalId,
            companyId,
            databaseReference,
            creatorUserId,
            input.legal_name.trim(),
            input.display_name.trim(),
            shortCode,
            input.business_type?.trim() || 'Garment Manufacturing',
            [input.city, input.state, input.country].filter(Boolean).join(', ') || 'India',
            now,
            now
          );

        this.installDb.createCompanyDirectoryEntry({
          companyId,
          companyName: input.legal_name,
          displayName: input.display_name,
          shortCode,
          businessType: input.business_type || 'Garment Manufacturing',
          location: [input.city, input.state, input.country].filter(Boolean).join(', ') || 'India',
          databaseReference,
          ownerUserId: creatorUserId,
          isDefault: input.is_default,
          provisioningStatus: 'PROVISIONING',
        });
      });
      maybeFail(1);

      // Step 2: Create isolated SQLite DB & apply migrations
      const compDb = this.companyDbManager.openRawCompanyDb(databaseReference);
      try {
        this.updateJournalStep(journalId, 2);
        maybeFail(2);

        this.companyDbManager.applyMigrations(compDb);
        this.updateJournalStep(journalId, 3);
        maybeFail(3);

        // Step 4: Initialize profile, settings & numbering inside one transaction
        this.companyDbManager.runInTransaction(compDb, () => {
          compDb
            .prepare(
              `INSERT OR REPLACE INTO company_profile (
                 id, legal_name, display_name, trade_name, short_code, business_type, industry,
                 phone, email, website, country, state, city, address, postal_code, updated_at
               ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              input.legal_name.trim(),
              input.display_name.trim(),
              input.trade_name?.trim() || '',
              shortCode,
              input.business_type?.trim() || 'Garment Manufacturing',
              input.industry?.trim() || 'Apparel & Textiles',
              input.phone?.trim() || '',
              input.email?.trim() || '',
              input.website?.trim() || '',
              input.country?.trim() || 'India',
              input.state?.trim() || '',
              input.city?.trim() || '',
              input.address?.trim() || '',
              input.postal_code?.trim() || '',
              now
            );

          const today = now.slice(0, 10);
          const paymentModes =
            Array.isArray(input.payment_modes) && input.payment_modes.length > 0
              ? JSON.stringify(input.payment_modes)
              : '["Cash","Bank","UPI"]';

          compDb
            .prepare(
              `INSERT OR REPLACE INTO company_settings (
                 id, base_currency, fy_start, fy_end, time_zone,
                 default_payment_terms_days, decimal_precision, lot_prefix, sku_prefix,
                 next_lot_seq, next_sku_seq, cutter_min_size, cutter_max_size,
                 per_piece_hold_enabled, per_lot_hold_enabled,
                 hold_effective_date, payment_modes_json, allow_partial_payments,
                 auto_advance_recovery, max_advance_recovery_pct, updated_at
               ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              input.base_currency?.trim() || 'INR',
              input.fy_start?.trim() || '04-01',
              input.fy_end?.trim() || '03-31',
              input.time_zone?.trim() || 'Asia/Kolkata',
              Number(input.default_payment_terms_days ?? 15),
              Number(input.decimal_precision ?? 2),
              normalizeCode(input.lot_prefix || 'LOT') || 'LOT',
              normalizeCode(input.sku_prefix || 'SKU') || 'SKU',
              Math.max(1, Math.floor(Number(input.next_lot_seq ?? 1))),
              input.cutter_min_size?.trim() || '22/26',
              input.cutter_max_size?.trim() || '34/38',
              input.per_piece_hold_enabled === false ? 0 : 1,
              input.per_lot_hold_enabled ? 1 : 0,
              today,
              paymentModes,
              input.allow_partial_payments === false ? 0 : 1,
              input.auto_advance_recovery ? 1 : 0,
              Math.max(0, Math.min(100, Number(input.max_advance_recovery_pct ?? 50))),
              now
            );

          // Step 5: Optional Master Setup (Copy or Import — NEVER copies transactions!)
          if (input.master_setup_mode === 'COPY' && input.copy_source_company_id) {
            this.copySelectedMasters(compDb, input.copy_source_company_id, input.copy_modules ?? ['PRODUCTS', 'WORKERS']);
          } else if (input.master_setup_mode === 'IMPORT' && input.imported_products?.length) {
            const stmt = compDb.prepare(
              `INSERT OR IGNORE INTO products (product_id, sku, name, category, unit, size_group_name, sizes_json, selling_price, active, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'PCS', 'Custom', ?, ?, 1, ?, ?)`
            );
            for (const p of input.imported_products) {
              if (!p.sku?.trim() || !p.name?.trim()) continue;
              stmt.run(
                generateId('prd'),
                normalizeCode(p.sku),
                p.name.trim(),
                p.category?.trim() || 'Finished Goods',
                JSON.stringify(p.sizes?.length ? p.sizes : ['S', 'M', 'L', 'XL']),
                Number(p.selling_price ?? 0),
                now,
                now
              );
            }
          }

          compDb
            .prepare(
              `INSERT INTO company_audit_log (audit_id, actor_user_id, action, entity_type, entity_id, details_json, created_at)
               VALUES (?, ?, 'COMPANY_PROVISIONED', 'COMPANY', ?, ?, ?)`
            )
            .run(
              generateId('aud'),
              creatorUserId,
              companyId,
              JSON.stringify({
                short_code: shortCode,
                master_setup_mode: input.master_setup_mode ?? 'FRESH',
                creator_assigned_admin: true,
              }),
              now
            );
        });
        this.updateJournalStep(journalId, 4);
        maybeFail(4);
      } finally {
        compDb.close();
      }

      // Step 7: Assign creator automatically as ADMIN & handle optional additional users
      this.installDb.runInTransaction(() => {
        this.installDb.upsertMembership({
          globalUserId: creatorUserId,
          companyId,
          role: 'ADMIN',
          permissions: defaultPermissionsForRole('ADMIN'),
          invitedBy: creatorUserId,
        });

        if (input.additional_users?.length) {
          for (const u of input.additional_users) {
            let targetUserId = u.global_user_id;
            if (!targetUserId && u.username?.trim() && u.full_name?.trim()) {
              const existing = this.installDb.getUserByUsername(u.username);
              targetUserId = existing
                ? existing.global_user_id
                : this.installDb.createGlobalUser({
                    username: u.username,
                    fullName: u.full_name,
                    email: u.email,
                  }).global_user_id;
            }
            if (targetUserId && targetUserId !== creatorUserId) {
              this.installDb.upsertMembership({
                globalUserId: targetUserId,
                companyId,
                role: u.role === 'ADMIN' ? 'ADMIN' : 'STAFF',
                invitedBy: creatorUserId,
              });
            }
          }
        }
      });
      this.updateJournalStep(journalId, 5);
      maybeFail(5);

      // Step 8: Activate company directory entry & complete journal
      this.installDb.runInTransaction(() => {
        this.installDb.db
          .prepare("UPDATE company_directory SET provisioning_status = 'ACTIVE', updated_at = ? WHERE company_id = ?")
          .run(new Date().toISOString(), companyId);
        this.installDb.db
          .prepare("UPDATE provisioning_journal SET status = 'COMPLETED', step_reached = 6, updated_at = ? WHERE journal_id = ?")
          .run(new Date().toISOString(), journalId);
        this.installDb.recordSecurityEvent({
          eventType: 'COMPANY_PROVISIONED',
          actorUserId: creatorUserId,
          companyId,
          outcome: 'INFO',
          message: `Provisioned company ${input.display_name.trim()} (${shortCode}) with creator as ADMIN`,
        });
      });

      return { company_id: companyId, database_reference: databaseReference };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.installDb.db
        .prepare("UPDATE provisioning_journal SET last_error = ?, updated_at = ? WHERE journal_id = ?")
        .run(msg, new Date().toISOString(), journalId);
      throw err;
    }
  }

  /**
   * Runs at server startup to deterministically clean up any incomplete company provisioning
   * interrupted by a crash before final activation.
   */
  public recoverIncompleteProvisioning(): { cleaned: number; details: string[] } {
    const pending = this.installDb.listIncompleteProvisioning();
    const details: string[] = [];

    for (const row of pending) {
      try {
        this.companyDbManager.closeCompany(row.company_id);
        const dbPath = resolveSafeCompanyDbPath(row.database_reference, this.installDb.dataDir);
        for (const suffix of ['', '-wal', '-shm']) {
          const filePath = `${dbPath}${suffix}`;
          if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
          }
        }
        this.installDb.runInTransaction(() => {
          this.installDb.db.prepare('DELETE FROM company_memberships WHERE company_id = ?').run(row.company_id);
          this.installDb.db
            .prepare("DELETE FROM company_directory WHERE company_id = ? AND provisioning_status != 'ACTIVE'")
            .run(row.company_id);
          this.installDb.db
            .prepare("UPDATE provisioning_journal SET status = 'ROLLED_BACK', updated_at = ? WHERE journal_id = ?")
            .run(new Date().toISOString(), row.journal_id);
          this.installDb.recordSecurityEvent({
            eventType: 'PROVISIONING_RECOVERY',
            actorUserId: row.creator_user_id,
            companyId: row.company_id,
            outcome: 'WARNING',
            message: `Rolled back incomplete provisioning for ${row.display_name} (stopped at step ${row.step_reached})`,
          });
        });
        details.push(`Rolled back incomplete company ${row.company_id} (step ${row.step_reached})`);
      } catch (err) {
        details.push(`Failed to clean ${row.company_id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { cleaned: pending.length, details };
  }

  private updateJournalStep(journalId: string, step: number): void {
    this.installDb.db
      .prepare('UPDATE provisioning_journal SET step_reached = ?, updated_at = ? WHERE journal_id = ?')
      .run(step, new Date().toISOString(), journalId);
  }

  private copySelectedMasters(
    destDb: ReturnType<CompanyDbManager['openRawCompanyDb']>,
    sourceCompanyId: string,
    modules: Array<'PRODUCTS' | 'WORKERS'>
  ): void {
    const srcDb = this.companyDbManager.getCompanyDbById(sourceCompanyId);
    const now = new Date().toISOString();
    const productIdMap = new Map<string, string>();
    const workerIdMap = new Map<string, string>();
    const groupIdMap = new Map<string, string>();
    const typeIdMap = new Map<string, string>();
    const brandIdMap = new Map<string, string>();
    const sizeGroupIdMap = new Map<string, string>();

    if (modules.includes('PRODUCTS')) {
      const sgs = srcDb.prepare('SELECT * FROM size_groups').all() as Array<Record<string, string | number | null>>;
      const insSg = destDb.prepare(
        `INSERT OR IGNORE INTO size_groups (size_group_id, name, description, display_order, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const sg of sgs) {
        const existing = destDb.prepare('SELECT size_group_id FROM size_groups WHERE name = ?').get(String(sg.name)) as { size_group_id: string } | undefined;
        const targetId = existing?.size_group_id ?? generateId('sg');
        sizeGroupIdMap.set(String(sg.size_group_id), targetId);
        if (!existing) {
          insSg.run(targetId, sg.name, sg.description ?? '', sg.display_order ?? 0, sg.active ?? 1, now, now);
        }
      }

      const sizes = srcDb.prepare('SELECT * FROM sizes').all() as Array<Record<string, string | number | null>>;
      const insSz = destDb.prepare(
        `INSERT OR IGNORE INTO sizes (size_id, size_group_id, name, display_order, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const sz of sizes) {
        const mappedSgId = sizeGroupIdMap.get(String(sz.size_group_id));
        if (!mappedSgId) continue;
        insSz.run(generateId('sz'), mappedSgId, sz.name, sz.display_order ?? 0, sz.active ?? 1, now, now);
      }

      const pgs = srcDb.prepare('SELECT * FROM product_groups').all() as Array<Record<string, string | number | null>>;
      const insPg = destDb.prepare(
        `INSERT OR IGNORE INTO product_groups (
           product_group_id, code, name, description,
           default_size_group_id, default_workflow_json, default_alteration_hold_enabled, default_alteration_hold_qty_cap,
           active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const pg of pgs) {
        const newId = generateId('pg');
        groupIdMap.set(String(pg.product_group_id), newId);
        insPg.run(
          newId,
          pg.code ?? null,
          pg.name,
          pg.description ?? '',
          pg.default_size_group_id ? sizeGroupIdMap.get(String(pg.default_size_group_id)) ?? null : null,
          pg.default_workflow_json ?? '{"CUTTING":true,"PRINTING":true,"STITCHING":true,"PACKING":true}',
          pg.default_alteration_hold_enabled ?? 1,
          pg.default_alteration_hold_qty_cap ?? null,
          pg.active ?? 1,
          now,
          now
        );
      }

      const pgRates = srcDb.prepare('SELECT * FROM product_group_rates').all() as Array<Record<string, string | number | null>>;
      const insPgRate = destDb.prepare(
        `INSERT INTO product_group_rates (
           group_rate_id, product_group_id, stage, worker_category, rate_basis, rate,
           alteration_rate, effective_from, version, active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const gr of pgRates) {
        const mappedPgId = groupIdMap.get(String(gr.product_group_id));
        if (!mappedPgId) continue;
        insPgRate.run(
          generateId('grt'),
          mappedPgId,
          gr.stage,
          gr.worker_category,
          gr.rate_basis,
          gr.rate,
          gr.alteration_rate ?? 0,
          gr.effective_from || now.slice(0, 10),
          gr.version ?? 1,
          gr.active ?? 1,
          now,
          now
        );
      }

      const pts = srcDb.prepare('SELECT * FROM product_types').all() as Array<Record<string, string | number | null>>;
      const insPt = destDb.prepare(
        `INSERT OR IGNORE INTO product_types (product_type_id, name, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`
      );
      for (const pt of pts) {
        const newId = generateId('pt');
        typeIdMap.set(String(pt.product_type_id), newId);
        insPt.run(newId, pt.name, pt.active ?? 1, now, now);
      }

      const brs = srcDb.prepare('SELECT * FROM brands').all() as Array<Record<string, string | number | null>>;
      const insBr = destDb.prepare(
        `INSERT OR IGNORE INTO brands (brand_id, name, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`
      );
      for (const br of brs) {
        const newId = generateId('brd');
        brandIdMap.set(String(br.brand_id), newId);
        insBr.run(newId, br.name, br.active ?? 1, now, now);
      }

      const products = srcDb.prepare('SELECT * FROM products').all() as Array<Record<string, string | number | null>>;
      const insertP = destDb.prepare(
        `INSERT OR IGNORE INTO products (
           product_id, sku, product_code, name, category, unit,
           product_group_id, product_type_id, brand_id, size_group_id, size_group_name,
           size_mode, custom_sizes_json, sizes_json, selling_price, status,
           printing_applicable, workflow_json, workflow_inherited,
           alteration_hold_enabled, alteration_hold_qty_cap, notes, active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const p of products) {
        const newId = generateId('prd');
        productIdMap.set(String(p.product_id), newId);
        insertP.run(
          newId,
          p.sku,
          p.product_code ?? p.sku,
          p.name,
          p.category,
          p.unit,
          p.product_group_id ? groupIdMap.get(String(p.product_group_id)) ?? null : null,
          p.product_type_id ? typeIdMap.get(String(p.product_type_id)) ?? null : null,
          p.brand_id ? brandIdMap.get(String(p.brand_id)) ?? null : null,
          p.size_group_id ? sizeGroupIdMap.get(String(p.size_group_id)) ?? null : null,
          p.size_group_name ?? 'Custom',
          p.size_mode ?? 'SIZE_GROUP',
          p.custom_sizes_json ?? '[]',
          p.sizes_json,
          p.selling_price,
          p.status ?? 'ACTIVE',
          p.printing_applicable ?? 1,
          p.workflow_json ?? '{"CUTTING":true,"PRINTING":true,"STITCHING":true,"PACKING":true}',
          p.workflow_inherited ?? 1,
          p.alteration_hold_enabled ?? 1,
          p.alteration_hold_qty_cap ?? null,
          p.notes ?? '',
          p.active,
          now,
          now
        );
      }
    }

    if (modules.includes('WORKERS')) {
      const workers = srcDb.prepare('SELECT * FROM workers').all() as Array<Record<string, string | number | null>>;
      const insertW = destDb.prepare(
        `INSERT OR IGNORE INTO workers (
           worker_id, code, name, primary_category, eligible_stages_json, phone,
           cutter_lot_range_start, cutter_lot_range_end, active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const w of workers) {
        const newId = generateId('wrk');
        workerIdMap.set(String(w.worker_id), newId);
        insertW.run(
          newId,
          w.code,
          w.name,
          w.primary_category,
          w.eligible_stages_json,
          w.phone,
          w.cutter_lot_range_start ?? null,
          w.cutter_lot_range_end ?? null,
          w.active,
          now,
          now
        );
      }
    }

    // Copy product worker rates only when PRODUCTS are copied; remap destination IDs!
    if (modules.includes('PRODUCTS')) {
      const rates = srcDb.prepare('SELECT * FROM product_worker_rates').all() as Array<Record<string, string | number | null>>;
      const insertR = destDb.prepare(
        `INSERT INTO product_worker_rates (
           rate_id, product_id, stage, worker_category, worker_id, size_code,
           rate_basis, rate, pricing_mode, delta_amount, delta_basis, override_reason,
           alteration_rate, effective_from, version, currency, active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const r of rates) {
        const mappedProductId = productIdMap.get(String(r.product_id));
        if (!mappedProductId) continue;
        const mappedWorkerId = r.worker_id ? workerIdMap.get(String(r.worker_id)) ?? null : null;
        if (r.worker_id && !mappedWorkerId) continue;
        insertR.run(
          generateId('rate'),
          mappedProductId,
          r.stage,
          r.worker_category,
          mappedWorkerId,
          r.size_code,
          r.rate_basis,
          r.rate,
          r.pricing_mode ?? 'FIXED_OVERRIDE',
          r.delta_amount ?? 0,
          r.delta_basis ?? null,
          r.override_reason ?? '',
          r.alteration_rate,
          r.effective_from || now.slice(0, 10),
          r.version ?? 1,
          r.currency,
          r.active,
          now,
          now
        );
      }
    }
  }
}
