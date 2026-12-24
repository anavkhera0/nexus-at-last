import { count, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  brands,
  companies,
  companyMemberships,
  defectPenaltyRules,
  lots,
  packerPieceBalances,
  packingSplitEntries,
  productGroupStageRates,
  productGroups,
  productRates,
  productTypes,
  productionEntries,
  products,
  reasonMasters,
  sizeGroups,
  userPreferences,
  users,
  workerAdvances,
  workerEarningsLedger,
  workers,
} from '../../db/schema.ts';
import { defaultPermissionsForRole } from '../../db/users.ts';
import { recalculateWorkerHolds } from './holds.ts';
import { buildLotSnapshot, calculateStageWage, resolveRateFromLotSnapshot, str2 } from './rates.ts';

let seedPromise: Promise<boolean> | null = null;

export async function seedInitialCloudSqlIfEmpty(authenticatedUserId: number): Promise<boolean> {
  if (seedPromise) return seedPromise;
  seedPromise = runSeedIfEmpty(authenticatedUserId).finally(() => {
    seedPromise = null;
  });
  return seedPromise;
}

async function runSeedIfEmpty(authenticatedUserId: number): Promise<boolean> {
  const [{ total }] = await db.select({ total: count() }).from(companies);
  if (Number(total) > 0) {
    // Ensure the current authenticated user has access if there are existing seeded companies and user has zero memberships
    const [{ mCount }] = await db
      .select({ mCount: count() })
      .from(companyMemberships)
      .where(eq(companyMemberships.userId, authenticatedUserId));
    if (Number(mCount) === 0) {
      const existingCompanies = await db.select().from(companies);
      for (const comp of existingCompanies) {
        await db
          .insert(companyMemberships)
          .values({
            id: `mem_${comp.id}_${authenticatedUserId}`,
            userId: authenticatedUserId,
            companyId: comp.id,
            role: 'ADMIN',
            status: 'ACTIVE',
            permissions: defaultPermissionsForRole('ADMIN'),
          })
          .onConflictDoNothing();
      }
    }
    return false;
  }

  await db.transaction(async (tx) => {
    const [{ total: recheck }] = await tx.select({ total: count() }).from(companies);
    if (Number(recheck) > 0) return;

    // Mark first signed-in user as installation owner
    await tx.update(users).set({ isInstallationOwner: true }).where(eq(users.id, authenticatedUserId));

    // -----------------------------------------------------------------------
    // 1. Seed Two Isolated Companies: Deva Collection + Kaarya Manufacturing
    // -----------------------------------------------------------------------
    await tx.insert(companies).values([
      {
        id: 'comp_deva',
        name: 'Deva Collection',
        legalName: 'Deva Collection Garments Pvt. Ltd.',
        shortCode: 'DEVA',
        businessType: 'Garment Manufacturing',
        industry: 'Apparel',
        city: 'Surat',
        state: 'Gujarat',
        country: 'India',
        address: 'Plot 14, Textile Industrial Park, Pandesara',
        postalCode: '394221',
        phone: '+91 98250 11223',
        email: 'ops@devacollection.in',
        ownerUserId: authenticatedUserId,
        isDefault: true,
        status: 'ACTIVE',
        lotPrefix: 'LOT',
        nextLotSeq: 68,
        cutterRangeMode: 'WARN',
        perPieceHoldEnabled: true,
        perLotHoldEnabled: false,
        maxAdvanceRecoveryPct: '50.00',
        allowPartialPayments: true,
      },
      {
        id: 'comp_kaarya',
        name: 'Kaarya Manufacturing',
        legalName: 'Kaarya Apparel Works LLP',
        shortCode: 'KAARYA',
        businessType: 'Garment Manufacturing',
        industry: 'Apparel',
        city: 'Tiruppur',
        state: 'Tamil Nadu',
        country: 'India',
        address: 'Unit 8, Avinashi Apparel Zone',
        postalCode: '641602',
        phone: '+91 98422 44556',
        email: 'payroll@kaaryaworks.in',
        ownerUserId: authenticatedUserId,
        isDefault: false,
        status: 'ACTIVE',
        lotPrefix: 'KRY',
        nextLotSeq: 2,
        cutterRangeMode: 'STRICT',
        perPieceHoldEnabled: true,
        perLotHoldEnabled: true,
        maxAdvanceRecoveryPct: '40.00',
        allowPartialPayments: true,
      },
    ]);

    await tx.insert(companyMemberships).values([
      {
        id: 'mem_deva_owner',
        userId: authenticatedUserId,
        companyId: 'comp_deva',
        role: 'ADMIN',
        status: 'ACTIVE',
        permissions: defaultPermissionsForRole('ADMIN'),
        lastAccessedAt: new Date(),
      },
      {
        id: 'mem_kaarya_owner',
        userId: authenticatedUserId,
        companyId: 'comp_kaarya',
        role: 'ADMIN',
        status: 'ACTIVE',
        permissions: defaultPermissionsForRole('ADMIN'),
      },
    ]);

    await tx
      .insert(userPreferences)
      .values({ userId: authenticatedUserId, activeCompanyId: 'comp_deva' })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: { activeCompanyId: 'comp_deva', updatedAt: new Date() },
      });

    // -----------------------------------------------------------------------
    // 2. DEVA COLLECTION MASTERS & DATA
    // -----------------------------------------------------------------------
    await tx.insert(sizeGroups).values([
      {
        id: 'sg_deva_6pc',
        companyId: 'comp_deva',
        name: '6 Piece Kids Set',
        description: 'Standard 3-pair kids lower size run',
        displayOrder: 1,
        sizes: [
          { size_id: 'sz_1', name: '22/26', display_order: 1, active: true },
          { size_id: 'sz_2', name: '28/32', display_order: 2, active: true },
          { size_id: 'sz_3', name: '34/36', display_order: 3, active: true },
        ],
      },
      {
        id: 'sg_deva_tee',
        companyId: 'comp_deva',
        name: 'Standard T-Shirt',
        description: 'S through XL knitwear sizing',
        displayOrder: 2,
        sizes: [
          { size_id: 'sz_s', name: 'S', display_order: 1, active: true },
          { size_id: 'sz_m', name: 'M', display_order: 2, active: true },
          { size_id: 'sz_l', name: 'L', display_order: 3, active: true },
          { size_id: 'sz_xl', name: 'XL', display_order: 4, active: true },
        ],
      },
    ]);

    await tx.insert(productGroups).values([
      {
        id: 'pg_deva_kids',
        companyId: 'comp_deva',
        code: 'KL',
        name: 'Kids Lower',
        description: 'Shared kids lower baseline rates (Cutting ₹72, Printing ₹60, Stitching ₹144, Packing ₹48 / doz)',
        defaultSizeGroupId: 'sg_deva_6pc',
        defaultWorkflow: { CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true },
        defaultAltHoldEnabled: true,
      },
      {
        id: 'pg_deva_knit',
        companyId: 'comp_deva',
        code: 'KN',
        name: 'Basic Knitwear',
        description: 'T-shirts & casual knitwear without printing',
        defaultSizeGroupId: 'sg_deva_tee',
        defaultWorkflow: { CUTTING: true, PRINTING: false, STITCHING: true, PACKING: true },
        defaultAltHoldEnabled: true,
      },
    ]);

    await tx.insert(productGroupStageRates).values([
      { id: 'pgr_kids_cut', companyId: 'comp_deva', productGroupId: 'pg_deva_kids', stage: 'CUTTING', workerCategory: 'CUTTER', rateBasis: 'PER_DOZEN', rate: '72.0000', alterationRate: '0.0000' },
      { id: 'pgr_kids_prt', companyId: 'comp_deva', productGroupId: 'pg_deva_kids', stage: 'PRINTING', workerCategory: 'PRINTING_WORKER', rateBasis: 'PER_DOZEN', rate: '60.0000', alterationRate: '0.0000' },
      { id: 'pgr_kids_stc', companyId: 'comp_deva', productGroupId: 'pg_deva_kids', stage: 'STITCHING', workerCategory: 'STITCHER', rateBasis: 'PER_DOZEN', rate: '144.0000', alterationRate: '12.0000' },
      { id: 'pgr_kids_pck', companyId: 'comp_deva', productGroupId: 'pg_deva_kids', stage: 'PACKING', workerCategory: 'PACKER', rateBasis: 'PER_DOZEN', rate: '48.0000', alterationRate: '0.0000' },
      { id: 'pgr_knit_cut', companyId: 'comp_deva', productGroupId: 'pg_deva_knit', stage: 'CUTTING', workerCategory: 'CUTTER', rateBasis: 'PER_DOZEN', rate: '60.0000', alterationRate: '0.0000' },
      { id: 'pgr_knit_stc', companyId: 'comp_deva', productGroupId: 'pg_deva_knit', stage: 'STITCHING', workerCategory: 'STITCHER', rateBasis: 'PER_DOZEN', rate: '120.0000', alterationRate: '10.0000' },
      { id: 'pgr_knit_pck', companyId: 'comp_deva', productGroupId: 'pg_deva_knit', stage: 'PACKING', workerCategory: 'PACKER', rateBasis: 'PER_DOZEN', rate: '42.0000', alterationRate: '0.0000' },
    ]);

    await tx.insert(productTypes).values([
      { id: 'pt_deva_lower', companyId: 'comp_deva', name: 'Track Lower' },
      { id: 'pt_deva_tee', companyId: 'comp_deva', name: 'Polo T-Shirt' },
    ]);

    await tx.insert(brands).values([
      { id: 'br_deva_core', companyId: 'comp_deva', name: 'Deva Junior' },
      { id: 'br_deva_sport', companyId: 'comp_deva', name: 'Deva Active' },
    ]);

    await tx.insert(products).values([
      {
        id: 'prd_kl_101',
        companyId: 'comp_deva',
        sku: 'KL-101',
        productCode: '101',
        name: 'Kids Lower Classic (Product A)',
        productGroupId: 'pg_deva_kids',
        productTypeId: 'pt_deva_lower',
        brandId: 'br_deva_core',
        sizeGroupId: 'sg_deva_6pc',
        sizeGroupName: '6 Piece Kids Set',
        sizeMode: 'SIZE_GROUP',
        sizes: ['22/26', '28/32', '34/36'],
        sellingPrice: '210.00',
        status: 'ACTIVE',
        printingApplicable: true,
        workflow: { CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true },
        workflowInherited: true,
        altHoldEnabled: true,
      },
      {
        id: 'prd_kl_102',
        companyId: 'comp_deva',
        sku: 'KL-102',
        productCode: '102',
        name: 'Kids Lower Heavy Stitch (Product B)',
        productGroupId: 'pg_deva_kids',
        productTypeId: 'pt_deva_lower',
        brandId: 'br_deva_sport',
        sizeGroupId: 'sg_deva_6pc',
        sizeGroupName: '6 Piece Kids Set',
        sizeMode: 'SIZE_GROUP',
        sizes: ['22/26', '28/32', '34/36'],
        sellingPrice: '235.00',
        status: 'ACTIVE',
        printingApplicable: true,
        workflow: { CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true },
        workflowInherited: true,
        altHoldEnabled: true,
      },
      {
        id: 'prd_pt_204',
        companyId: 'comp_deva',
        sku: 'PT-204',
        productCode: '204',
        name: 'Polo Tee Solid (No Printing)',
        productGroupId: 'pg_deva_knit',
        productTypeId: 'pt_deva_tee',
        brandId: 'br_deva_sport',
        sizeGroupId: 'sg_deva_tee',
        sizeGroupName: 'Standard T-Shirt',
        sizeMode: 'SIZE_GROUP',
        sizes: ['S', 'M', 'L', 'XL'],
        sellingPrice: '280.00',
        status: 'ACTIVE',
        printingApplicable: false,
        workflow: { CUTTING: true, PRINTING: false, STITCHING: true, PACKING: true },
        workflowInherited: true,
        altHoldEnabled: true,
      },
    ]);

    await tx.insert(productRates).values([
      // Product A inherits all 4 stages from Kids Lower group
      { id: 'pr_a_cut', companyId: 'comp_deva', productId: 'prd_kl_101', stage: 'CUTTING', workerCategory: 'CUTTER', pricingMode: 'INHERIT_GROUP', rateBasis: 'PER_DOZEN', rate: '0.0000', deltaAmount: '0.0000' },
      { id: 'pr_a_prt', companyId: 'comp_deva', productId: 'prd_kl_101', stage: 'PRINTING', workerCategory: 'PRINTING_WORKER', pricingMode: 'INHERIT_GROUP', rateBasis: 'PER_DOZEN', rate: '0.0000', deltaAmount: '0.0000' },
      { id: 'pr_a_stc', companyId: 'comp_deva', productId: 'prd_kl_101', stage: 'STITCHING', workerCategory: 'STITCHER', pricingMode: 'INHERIT_GROUP', rateBasis: 'PER_DOZEN', rate: '0.0000', deltaAmount: '0.0000' },
      { id: 'pr_a_pck', companyId: 'comp_deva', productId: 'prd_kl_101', stage: 'PACKING', workerCategory: 'PACKER', pricingMode: 'INHERIT_GROUP', rateBasis: 'PER_DOZEN', rate: '0.0000', deltaAmount: '0.0000' },
      // Product B inherits Cutting/Printing/Packing and adds +₹12/doz on Stitching (₹144 -> ₹156/doz)
      { id: 'pr_b_cut', companyId: 'comp_deva', productId: 'prd_kl_102', stage: 'CUTTING', workerCategory: 'CUTTER', pricingMode: 'INHERIT_GROUP', rateBasis: 'PER_DOZEN', rate: '0.0000', deltaAmount: '0.0000' },
      { id: 'pr_b_prt', companyId: 'comp_deva', productId: 'prd_kl_102', stage: 'PRINTING', workerCategory: 'PRINTING_WORKER', pricingMode: 'INHERIT_GROUP', rateBasis: 'PER_DOZEN', rate: '0.0000', deltaAmount: '0.0000' },
      {
        id: 'pr_b_stc',
        companyId: 'comp_deva',
        productId: 'prd_kl_102',
        stage: 'STITCHING',
        workerCategory: 'STITCHER',
        pricingMode: 'GROUP_DELTA',
        rateBasis: 'PER_DOZEN',
        rate: '0.0000',
        deltaAmount: '12.0000',
        deltaBasis: 'PER_DOZEN',
        overrideReason: 'Double heavy elastic stitching (+₹12/doz)',
      },
      { id: 'pr_b_pck', companyId: 'comp_deva', productId: 'prd_kl_102', stage: 'PACKING', workerCategory: 'PACKER', pricingMode: 'INHERIT_GROUP', rateBasis: 'PER_DOZEN', rate: '0.0000', deltaAmount: '0.0000' },
    ]);

    await tx.insert(workers).values([
      { id: 'wrk_deva_ramesh', companyId: 'comp_deva', code: 'CUT-01', name: 'Ramesh Yadav', primaryCategory: 'CUTTER', eligibleStages: ['CUTTING'], phone: '9825100001', cutterLotRangeStart: 1, cutterLotRangeEnd: 100 },
      { id: 'wrk_deva_vikram', companyId: 'comp_deva', code: 'CUT-02', name: 'Vikram Chauhan', primaryCategory: 'CUTTER', eligibleStages: ['CUTTING'], phone: '9825100002', cutterLotRangeStart: 101, cutterLotRangeEnd: 200 },
      { id: 'wrk_deva_deepak', companyId: 'comp_deva', code: 'PRT-01', name: 'Deepak Verma', primaryCategory: 'PRINTING_WORKER', eligibleStages: ['PRINTING'], phone: '9825100003' },
      { id: 'wrk_deva_sufiyan', companyId: 'comp_deva', code: 'STC-01', name: 'Sufiyan Shaikh', primaryCategory: 'STITCHER', eligibleStages: ['STITCHING'], phone: '9825100004', advanceBalance: '500.00' },
      { id: 'wrk_deva_imran', companyId: 'comp_deva', code: 'STC-02', name: 'Imran Ansari', primaryCategory: 'STITCHER', eligibleStages: ['STITCHING'], phone: '9825100005' },
      { id: 'wrk_deva_pankaj', companyId: 'comp_deva', code: 'PCK-01', name: 'Pankaj Patel', primaryCategory: 'PACKER', eligibleStages: ['PACKING'], phone: '9825100006' },
    ]);

    await tx.insert(reasonMasters).values([
      { id: 'rsn_deva_alt1', companyId: 'comp_deva', reasonType: 'ALTERATION', code: 'SEAM-OPEN', name: 'Side seam open', penaltyMode: 'NONE', penaltyAmount: '0.00' },
      { id: 'rsn_deva_alt2', companyId: 'comp_deva', reasonType: 'ALTERATION', code: 'ELASTIC-TWIST', name: 'Waist elastic twisted', penaltyMode: 'NONE', penaltyAmount: '0.00' },
      { id: 'rsn_deva_def1', companyId: 'comp_deva', reasonType: 'DEFECT', code: 'FABRIC-CUT', name: 'Needle fabric tear', penaltyMode: 'PER_PIECE', penaltyAmount: '15.00' },
      { id: 'rsn_deva_rel1', companyId: 'comp_deva', reasonType: 'HOLD_RELEASE', code: 'SUP-OK', name: 'Supervisor verified return', penaltyMode: 'NONE', penaltyAmount: '0.00' },
    ]);

    await tx.insert(defectPenaltyRules).values([
      {
        id: 'dpr_deva_stitch',
        companyId: 'comp_deva',
        productId: 'prd_kl_101',
        stage: 'STITCHING',
        defectCategory: 'Fabric Cut During Stitching',
        penaltyBasis: 'PER_PIECE',
        penaltyAmount: '15.00',
      },
    ]);

    // Seed LOT-067 in Deva Collection (360 pcs = 30 doz, Product KL-101)
    const kl101GrpRates = await tx.select().from(productGroupStageRates).where(eq(productGroupStageRates.productGroupId, 'pg_deva_kids'));
    const kl101PrdRates = await tx.select().from(productRates).where(eq(productRates.productId, 'prd_kl_101'));
    const [prdKl101] = await tx.select().from(products).where(eq(products.id, 'prd_kl_101'));

    const snapDeva = buildLotSnapshot({
      product: prdKl101,
      groupName: 'Kids Lower',
      groupRates: kl101GrpRates.map((r) => ({
        id: r.id,
        stage: r.stage as 'CUTTING' | 'PRINTING' | 'STITCHING' | 'PACKING',
        workerCategory: r.workerCategory as 'CUTTER' | 'PRINTING_WORKER' | 'STITCHER' | 'PACKER',
        rateBasis: r.rateBasis as 'PER_PIECE' | 'PER_DOZEN' | 'PER_LOT',
        rate: r.rate,
        alterationRate: r.alterationRate,
      })),
      productRates: kl101PrdRates.map((r) => ({
        id: r.id,
        stage: r.stage as 'CUTTING' | 'PRINTING' | 'STITCHING' | 'PACKING',
        workerCategory: r.workerCategory as 'CUTTER' | 'PRINTING_WORKER' | 'STITCHER' | 'PACKER',
        workerId: r.workerId,
        sizeCode: r.sizeCode,
        pricingMode: r.pricingMode as 'INHERIT_GROUP' | 'GROUP_DELTA' | 'FIXED_OVERRIDE',
        rateBasis: r.rateBasis as 'PER_PIECE' | 'PER_DOZEN' | 'PER_LOT',
        rate: r.rate,
        deltaAmount: r.deltaAmount,
        deltaBasis: (r.deltaBasis as 'PER_PIECE' | 'PER_DOZEN' | 'PER_LOT' | null) ?? null,
        overrideReason: r.overrideReason,
        alterationRate: r.alterationRate,
      })),
    });

    await tx.insert(lots).values({
      id: 'lot_deva_067',
      companyId: 'comp_deva',
      lotNumber: 'LOT-067',
      productId: 'prd_kl_101',
      cutterId: 'wrk_deva_ramesh',
      plannedQty: 360,
      totalPieces: 360,
      totalDozens: '30.0000',
      orderedSizes: ['22/26', '28/32', '34/36'],
      sizesQty: { '22/26': 120, '28/32': 120, '34/36': 120 },
      status: 'IN_PROGRESS',
      snapshotRates: snapDeva.snapshotRates,
      snapshotMeta: snapDeva.snapshotMeta,
    });

    // Stage work on LOT-067:
    // Cutting: Ramesh 360 pcs @ ₹72/doz = ₹2,160
    // Printing: Deepak 360 pcs @ ₹60/doz = ₹1,800
    // Stitching: Sufiyan 100 pcs @ ₹144/doz = ₹1,200 (with 30 pcs held by packing alteration -> ₹360 held, ₹840 payable!)
    // Packing: Pankaj 100 pcs input -> 70 Accepted + 30 Alteration + 0 Defective @ ₹48/doz on 70 accepted = ₹280
    const cutRate = resolveRateFromLotSnapshot(snapDeva.snapshotRates, { stage: 'CUTTING' });
    const prtRate = resolveRateFromLotSnapshot(snapDeva.snapshotRates, { stage: 'PRINTING' });
    const stcRate = resolveRateFromLotSnapshot(snapDeva.snapshotRates, { stage: 'STITCHING' });
    const pckRate = resolveRateFromLotSnapshot(snapDeva.snapshotRates, { stage: 'PACKING' });

    const cutWage = calculateStageWage(360, cutRate.rate, cutRate.rate_basis);
    const prtWage = calculateStageWage(360, prtRate.rate, prtRate.rate_basis);
    const stcWage = calculateStageWage(100, stcRate.rate, stcRate.rate_basis); // ₹1,200.00
    const pckWage = calculateStageWage(70, pckRate.rate, pckRate.rate_basis); // ₹280.00

    await tx.insert(productionEntries).values([
      {
        id: 'pe_deva_cut',
        companyId: 'comp_deva',
        lotId: 'lot_deva_067',
        stage: 'CUTTING',
        workerId: 'wrk_deva_ramesh',
        sizeCode: 'ALL',
        assignedQty: 360,
        acceptedQty: 360,
        eligibleQty: 360,
        rateApplied: String(cutRate.rate),
        rateBasis: cutRate.rate_basis,
        rateSource: 'LOT_SNAPSHOT',
        rateExplain: cutRate.explain,
        grossWage: str2(cutWage),
      },
      {
        id: 'pe_deva_prt',
        companyId: 'comp_deva',
        lotId: 'lot_deva_067',
        stage: 'PRINTING',
        workerId: 'wrk_deva_deepak',
        sizeCode: 'ALL',
        assignedQty: 360,
        acceptedQty: 360,
        eligibleQty: 360,
        rateApplied: String(prtRate.rate),
        rateBasis: prtRate.rate_basis,
        rateSource: 'LOT_SNAPSHOT',
        rateExplain: prtRate.explain,
        grossWage: str2(prtWage),
      },
      {
        id: 'pe_deva_stc',
        companyId: 'comp_deva',
        lotId: 'lot_deva_067',
        stage: 'STITCHING',
        workerId: 'wrk_deva_sufiyan',
        sizeCode: 'ALL',
        assignedQty: 100,
        acceptedQty: 100,
        eligibleQty: 100,
        rateApplied: String(stcRate.rate),
        rateBasis: stcRate.rate_basis,
        rateSource: 'LOT_SNAPSHOT',
        rateExplain: stcRate.explain,
        grossWage: str2(stcWage),
      },
      {
        id: 'pe_deva_pck',
        companyId: 'comp_deva',
        lotId: 'lot_deva_067',
        stage: 'PACKING',
        workerId: 'wrk_deva_pankaj',
        sizeCode: '22/26',
        assignedQty: 100,
        acceptedQty: 70,
        alterationQty: 30,
        defectiveQty: 0,
        eligibleQty: 70,
        rateApplied: String(pckRate.rate),
        rateBasis: pckRate.rate_basis,
        rateSource: 'LOT_SNAPSHOT',
        rateExplain: pckRate.explain,
        grossWage: str2(pckWage),
      },
    ]);

    await tx.insert(packingSplitEntries).values({
      id: 'pse_deva_1',
      companyId: 'comp_deva',
      lotId: 'lot_deva_067',
      productionEntryId: 'pe_deva_pck',
      packerId: 'wrk_deva_pankaj',
      stitcherId: 'wrk_deva_sufiyan',
      sizeCode: '22/26',
      inputQty: 100,
      acceptedQty: 70,
      alterationQty: 30,
      defectiveQty: 0,
      alterationReason: 'Side seam open',
      packerWage: str2(pckWage),
      rateApplied: String(pckRate.rate),
      rateSource: 'LOT_SNAPSHOT',
    });

    await tx.insert(packerPieceBalances).values({
      id: 'ppb_deva_1',
      companyId: 'comp_deva',
      packerId: 'wrk_deva_pankaj',
      lotId: 'lot_deva_067',
      productId: 'prd_kl_101',
      originalStitcherId: 'wrk_deva_sufiyan',
      sizeCode: '22/26',
      initialQty: 30,
      reconciledQty: 0,
      outstandingQty: 30,
      status: 'OPEN',
    });

    await tx.insert(workerEarningsLedger).values([
      {
        id: 'wel_deva_cut',
        companyId: 'comp_deva',
        lotId: 'lot_deva_067',
        productId: 'prd_kl_101',
        workerId: 'wrk_deva_ramesh',
        assignmentId: 'pe_deva_cut',
        stage: 'CUTTING',
        sourceType: 'STAGE_OUTPUT',
        qty: 360,
        rateBasis: cutRate.rate_basis,
        rateSnapshot: String(cutRate.rate),
        rateExplain: cutRate.explain,
        grossAmount: str2(cutWage),
        netAmount: str2(cutWage),
        payableAmount: str2(cutWage),
      },
      {
        id: 'wel_deva_prt',
        companyId: 'comp_deva',
        lotId: 'lot_deva_067',
        productId: 'prd_kl_101',
        workerId: 'wrk_deva_deepak',
        assignmentId: 'pe_deva_prt',
        stage: 'PRINTING',
        sourceType: 'STAGE_OUTPUT',
        qty: 360,
        rateBasis: prtRate.rate_basis,
        rateSnapshot: String(prtRate.rate),
        rateExplain: prtRate.explain,
        grossAmount: str2(prtWage),
        netAmount: str2(prtWage),
        payableAmount: str2(prtWage),
      },
      {
        id: 'wel_deva_stc',
        companyId: 'comp_deva',
        lotId: 'lot_deva_067',
        productId: 'prd_kl_101',
        workerId: 'wrk_deva_sufiyan',
        assignmentId: 'pe_deva_stc',
        stage: 'STITCHING',
        sourceType: 'STAGE_OUTPUT',
        qty: 100,
        rateBasis: stcRate.rate_basis,
        rateSnapshot: String(stcRate.rate),
        rateExplain: stcRate.explain,
        grossAmount: str2(stcWage),
        netAmount: str2(stcWage),
        payableAmount: str2(stcWage),
      },
      {
        id: 'wel_deva_pck',
        companyId: 'comp_deva',
        lotId: 'lot_deva_067',
        productId: 'prd_kl_101',
        workerId: 'wrk_deva_pankaj',
        assignmentId: 'pe_deva_pck',
        stage: 'PACKING',
        sourceType: 'STAGE_OUTPUT',
        sizeCode: '22/26',
        qty: 70,
        rateBasis: pckRate.rate_basis,
        rateSnapshot: String(pckRate.rate),
        rateExplain: pckRate.explain,
        grossAmount: str2(pckWage),
        netAmount: str2(pckWage),
        payableAmount: str2(pckWage),
      },
    ]);

    await tx.insert(workerAdvances).values({
      id: 'adv_deva_sufiyan',
      companyId: 'comp_deva',
      workerId: 'wrk_deva_sufiyan',
      amount: '500.00',
      recoveredAmount: '0.00',
      remainingAmount: '500.00',
      paymentMode: 'Cash',
      note: 'Festival advance — recover up to 50% per payout',
      status: 'OPEN',
    });

    await recalculateWorkerHolds(tx, 'comp_deva', 'lot_deva_067');

    // -----------------------------------------------------------------------
    // 3. KAARYA MANUFACTURING ISOLATED COMPANY (Both Holds Enabled: MAX Test)
    // -----------------------------------------------------------------------
    await tx.insert(sizeGroups).values({
      id: 'sg_kaarya_std',
      companyId: 'comp_kaarya',
      name: 'Adult Run',
      description: 'M, L, XL',
      sizes: [
        { size_id: 'ksz_m', name: 'M', display_order: 1, active: true },
        { size_id: 'ksz_l', name: 'L', display_order: 2, active: true },
        { size_id: 'ksz_xl', name: 'XL', display_order: 3, active: true },
      ],
    });
    await tx.insert(productGroups).values({
      id: 'pg_kaarya_hoodie',
      companyId: 'comp_kaarya',
      code: 'HD',
      name: 'Fleece Hoodies',
      defaultSizeGroupId: 'sg_kaarya_std',
      defaultWorkflow: { CUTTING: true, PRINTING: false, STITCHING: true, PACKING: true },
    });
    await tx.insert(productGroupStageRates).values([
      { id: 'kpgr_cut', companyId: 'comp_kaarya', productGroupId: 'pg_kaarya_hoodie', stage: 'CUTTING', workerCategory: 'CUTTER', rateBasis: 'PER_DOZEN', rate: '96.0000' },
      { id: 'kpgr_stc', companyId: 'comp_kaarya', productGroupId: 'pg_kaarya_hoodie', stage: 'STITCHING', workerCategory: 'STITCHER', rateBasis: 'PER_DOZEN', rate: '216.0000', alterationRate: '18.0000' },
      { id: 'kpgr_pck', companyId: 'comp_kaarya', productGroupId: 'pg_kaarya_hoodie', stage: 'PACKING', workerCategory: 'PACKER', rateBasis: 'PER_DOZEN', rate: '60.0000' },
    ]);
    await tx.insert(products).values({
      id: 'prd_kaarya_hd01',
      companyId: 'comp_kaarya',
      sku: 'HD-301',
      productCode: '301',
      name: 'Heavyweight Zip Hoodie',
      productGroupId: 'pg_kaarya_hoodie',
      sizeGroupId: 'sg_kaarya_std',
      sizeGroupName: 'Adult Run',
      sizeMode: 'SIZE_GROUP',
      sizes: ['M', 'L', 'XL'],
      sellingPrice: '520.00',
      printingApplicable: false,
      workflow: { CUTTING: true, PRINTING: false, STITCHING: true, PACKING: true },
    });
    await tx.insert(workers).values([
      { id: 'wrk_kry_cut', companyId: 'comp_kaarya', code: 'KCUT-01', name: 'Arjun Selvam', primaryCategory: 'CUTTER', eligibleStages: ['CUTTING'], cutterLotRangeStart: 1, cutterLotRangeEnd: 50 },
      { id: 'wrk_kry_stc', companyId: 'comp_kaarya', code: 'KSTC-01', name: 'Murugan R', primaryCategory: 'STITCHER', eligibleStages: ['STITCHING'] },
      { id: 'wrk_kry_pck', companyId: 'comp_kaarya', code: 'KPCK-01', name: 'Karthik N', primaryCategory: 'PACKER', eligibleStages: ['PACKING'] },
    ]);
    const [kryPrd] = await tx.select().from(products).where(eq(products.id, 'prd_kaarya_hd01'));
    const kryGrpRates = await tx.select().from(productGroupStageRates).where(eq(productGroupStageRates.productGroupId, 'pg_kaarya_hoodie'));
    const krySnap = buildLotSnapshot({
      product: kryPrd,
      groupName: 'Fleece Hoodies',
      groupRates: kryGrpRates.map((r) => ({
        id: r.id,
        stage: r.stage as 'CUTTING' | 'PRINTING' | 'STITCHING' | 'PACKING',
        workerCategory: r.workerCategory as 'CUTTER' | 'PRINTING_WORKER' | 'STITCHER' | 'PACKER',
        rateBasis: r.rateBasis as 'PER_PIECE' | 'PER_DOZEN' | 'PER_LOT',
        rate: r.rate,
        alterationRate: r.alterationRate,
      })),
      productRates: [],
    });
    await tx.insert(lots).values({
      id: 'lot_kry_001',
      companyId: 'comp_kaarya',
      lotNumber: 'KRY-001',
      productId: 'prd_kaarya_hd01',
      cutterId: 'wrk_kry_cut',
      plannedQty: 120,
      totalPieces: 120,
      totalDozens: '10.0000',
      orderedSizes: ['M', 'L', 'XL'],
      sizesQty: { M: 40, L: 40, XL: 40 },
      status: 'IN_PROGRESS',
      snapshotRates: krySnap.snapshotRates,
      snapshotMeta: krySnap.snapshotMeta,
    });
    // Stitcher earns ₹216/doz * 100 pcs = ₹1,800; 30 alt pcs = ₹540 per-piece hold; per-lot hold = ₹1,800 -> MAX = ₹1,800!
    const kryStcRate = resolveRateFromLotSnapshot(krySnap.snapshotRates, { stage: 'STITCHING' });
    const kryStcWage = calculateStageWage(100, kryStcRate.rate, kryStcRate.rate_basis); // ₹1,800
    await tx.insert(productionEntries).values({
      id: 'pe_kry_stc',
      companyId: 'comp_kaarya',
      lotId: 'lot_kry_001',
      stage: 'STITCHING',
      workerId: 'wrk_kry_stc',
      assignedQty: 100,
      acceptedQty: 100,
      eligibleQty: 100,
      rateApplied: String(kryStcRate.rate),
      rateBasis: kryStcRate.rate_basis,
      rateExplain: kryStcRate.explain,
      grossWage: str2(kryStcWage),
    });
    await tx.insert(packerPieceBalances).values({
      id: 'ppb_kry_1',
      companyId: 'comp_kaarya',
      packerId: 'wrk_kry_pck',
      lotId: 'lot_kry_001',
      productId: 'prd_kaarya_hd01',
      originalStitcherId: 'wrk_kry_stc',
      sizeCode: 'M',
      initialQty: 30,
      outstandingQty: 30,
      status: 'OPEN',
    });
    await tx.insert(workerEarningsLedger).values({
      id: 'wel_kry_stc',
      companyId: 'comp_kaarya',
      lotId: 'lot_kry_001',
      productId: 'prd_kaarya_hd01',
      workerId: 'wrk_kry_stc',
      assignmentId: 'pe_kry_stc',
      stage: 'STITCHING',
      sourceType: 'STAGE_OUTPUT',
      qty: 100,
      rateBasis: kryStcRate.rate_basis,
      rateSnapshot: String(kryStcRate.rate),
      rateExplain: kryStcRate.explain,
      grossAmount: str2(kryStcWage),
      netAmount: str2(kryStcWage),
      payableAmount: str2(kryStcWage),
    });
    await recalculateWorkerHolds(tx, 'comp_kaarya', 'lot_kry_001');
  });

  return true;
}
