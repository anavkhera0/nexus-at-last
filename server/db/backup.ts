import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, getBackupsDir, resolveSafeCompanyDbPath } from '../config';
import { decryptBuffer, encryptBuffer, generateId, sha256 } from '../security';
import { CompanyDbManager, CURRENT_COMPANY_SCHEMA_VERSION } from './companyDb';
import { InstallationDb } from './installationDb';

export interface BackupManifest {
  backup_id: string;
  scope: 'FULL_INSTALLATION' | 'COMPANY';
  company_id: string | null;
  company_short_code?: string;
  schema_version: number;
  created_at: string;
  created_by: string;
  files: Array<{ name: string; sha256: string; size_bytes: number; content_base64: string }>;
}

export class BackupEngine {
  constructor(
    private readonly installDb: InstallationDb,
    private readonly companyDbManager: CompanyDbManager
  ) {}

  public createCompanyBackup(companyId: string, actorUserId: string, passphrase?: string): Record<string, unknown> {
    const entry = this.installDb.getCompanyById(companyId);
    if (!entry) throw new Error('Company not found');

    const dbPath = resolveSafeCompanyDbPath(entry.database_reference, this.installDb.dataDir);
    if (!fs.existsSync(dbPath)) throw new Error('Company database file missing');

    // Flush WAL safely before snapshot
    const conn = this.companyDbManager.getCompanyDbById(companyId);
    try {
      conn.exec('PRAGMA wal_checkpoint(FULL);');
    } catch {
      // checkpoint best effort
    }

    const dbBytes = fs.readFileSync(dbPath);
    const backupId = generateId('bkp');
    const now = new Date().toISOString();
    const manifest: BackupManifest = {
      backup_id: backupId,
      scope: 'COMPANY',
      company_id: companyId,
      company_short_code: entry.company_short_code,
      schema_version: CURRENT_COMPANY_SCHEMA_VERSION,
      created_at: now,
      created_by: actorUserId,
      files: [
        {
          name: entry.database_reference,
          sha256: sha256(dbBytes),
          size_bytes: dbBytes.length,
          content_base64: dbBytes.toString('base64'),
        },
      ],
    };

    const rawBuffer = Buffer.from(JSON.stringify(manifest), 'utf8');
    const encrypted = Boolean(passphrase?.trim());
    const storedBuffer = encrypted ? encryptBuffer(rawBuffer, passphrase!.trim()) : rawBuffer;
    const checksum = sha256(storedBuffer);

    const backupsDir = getBackupsDir(this.installDb.dataDir);
    ensureDir(backupsDir);
    const filename = `company_${entry.company_short_code}_${backupId}.${encrypted ? 'nxbk' : 'json'}`;
    fs.writeFileSync(path.join(backupsDir, filename), storedBuffer);

    this.installDb.db
      .prepare(
        `INSERT INTO backup_registry (backup_id, scope, company_id, filename, checksum_sha256, encrypted, size_bytes, created_by, status, created_at)
         VALUES (?, 'COMPANY', ?, ?, ?, ?, ?, ?, 'VERIFIED', ?)`
      )
      .run(backupId, companyId, filename, checksum, encrypted ? 1 : 0, storedBuffer.length, actorUserId, now);

    this.installDb.recordSecurityEvent({
      eventType: 'BACKUP_CREATED',
      actorUserId,
      companyId,
      outcome: 'INFO',
      message: `Created ${encrypted ? 'encrypted ' : ''}company backup ${filename}`,
    });

    return {
      backup_id: backupId,
      scope: 'COMPANY',
      company_id: companyId,
      filename,
      checksum_sha256: checksum,
      encrypted,
      size_bytes: storedBuffer.length,
      status: 'VERIFIED',
      created_at: now,
    };
  }

  public createFullInstallationBackup(actorUserId: string, passphrase?: string): Record<string, unknown> {
    try {
      this.installDb.db.exec('PRAGMA wal_checkpoint(FULL);');
    } catch {
      // best effort
    }

    const files: BackupManifest['files'] = [];
    const installBytes = fs.readFileSync(this.installDb.dbPath);
    files.push({
      name: 'installation.db',
      sha256: sha256(installBytes),
      size_bytes: installBytes.length,
      content_base64: installBytes.toString('base64'),
    });

    const companies = this.installDb.db
      .prepare('SELECT company_id, database_reference FROM company_directory')
      .all() as Array<{ company_id: string; database_reference: string }>;

    for (const c of companies) {
      const dbPath = resolveSafeCompanyDbPath(c.database_reference, this.installDb.dataDir);
      if (!fs.existsSync(dbPath)) continue;
      try {
        this.companyDbManager.getCompanyDbById(c.company_id).exec('PRAGMA wal_checkpoint(FULL);');
      } catch {
        // best effort
      }
      const bytes = fs.readFileSync(dbPath);
      files.push({
        name: `companies/${c.database_reference}`,
        sha256: sha256(bytes),
        size_bytes: bytes.length,
        content_base64: bytes.toString('base64'),
      });
    }

    const backupId = generateId('fbkp');
    const now = new Date().toISOString();
    const manifest: BackupManifest = {
      backup_id: backupId,
      scope: 'FULL_INSTALLATION',
      company_id: null,
      schema_version: CURRENT_COMPANY_SCHEMA_VERSION,
      created_at: now,
      created_by: actorUserId,
      files,
    };

    const rawBuffer = Buffer.from(JSON.stringify(manifest), 'utf8');
    const encrypted = Boolean(passphrase?.trim());
    const storedBuffer = encrypted ? encryptBuffer(rawBuffer, passphrase!.trim()) : rawBuffer;
    const checksum = sha256(storedBuffer);

    const backupsDir = getBackupsDir(this.installDb.dataDir);
    ensureDir(backupsDir);
    const filename = `full_installation_${backupId}.${encrypted ? 'nxbk' : 'json'}`;
    fs.writeFileSync(path.join(backupsDir, filename), storedBuffer);

    this.installDb.db
      .prepare(
        `INSERT INTO backup_registry (backup_id, scope, company_id, filename, checksum_sha256, encrypted, size_bytes, created_by, status, created_at)
         VALUES (?, 'FULL_INSTALLATION', NULL, ?, ?, ?, ?, ?, 'VERIFIED', ?)`
      )
      .run(backupId, filename, checksum, encrypted ? 1 : 0, storedBuffer.length, actorUserId, now);

    this.installDb.recordSecurityEvent({
      eventType: 'FULL_BACKUP_CREATED',
      actorUserId,
      outcome: 'INFO',
      message: `Created ${encrypted ? 'encrypted ' : ''}full installation backup ${filename} (${files.length} DBs)`,
    });

    return {
      backup_id: backupId,
      scope: 'FULL_INSTALLATION',
      filename,
      checksum_sha256: checksum,
      encrypted,
      size_bytes: storedBuffer.length,
      file_count: files.length,
      status: 'VERIFIED',
      created_at: now,
    };
  }

  public restoreCompanyBackup(backupId: string, expectedCompanyId: string, actorUserId: string, passphrase?: string): Record<string, unknown> {
    const record = this.installDb.db
      .prepare('SELECT * FROM backup_registry WHERE backup_id = ?')
      .get(backupId) as
      | {
          backup_id: string;
          scope: string;
          company_id: string | null;
          filename: string;
          checksum_sha256: string;
          encrypted: number;
        }
      | undefined;

    if (!record) throw new Error('Backup record not found');
    if (record.scope !== 'COMPANY') throw new Error('Selected backup is not a company-specific backup');
    if (record.company_id !== expectedCompanyId) {
      throw new Error('Backup company ID does not match the active company');
    }

    const backupsDir = getBackupsDir(this.installDb.dataDir);
    const filePath = path.resolve(backupsDir, record.filename);
    if (!filePath.startsWith(backupsDir + path.sep) || !fs.existsSync(filePath)) {
      throw new Error('Backup archive file is missing or invalid');
    }

    const fileBytes = fs.readFileSync(filePath);
    if (sha256(fileBytes) !== record.checksum_sha256) {
      throw new Error('Backup checksum verification failed — archive appears corrupted');
    }

    let jsonBytes: Buffer = fileBytes;
    if (record.encrypted === 1) {
      if (!passphrase?.trim()) throw new Error('Passphrase is required to decrypt this backup');
      jsonBytes = decryptBuffer(fileBytes, passphrase.trim());
    }

    const manifest = JSON.parse(jsonBytes.toString('utf8')) as BackupManifest;
    if (manifest.company_id !== expectedCompanyId || manifest.files.length !== 1) {
      throw new Error('Backup manifest failed company isolation check');
    }

    const dbFile = manifest.files[0];
    const restoredBytes = Buffer.from(dbFile.content_base64, 'base64');
    if (sha256(restoredBytes) !== dbFile.sha256) {
      throw new Error('Inner database file checksum mismatch');
    }

    // Create a safety backup before overwriting the live DB
    const safetyBackup = this.createCompanyBackup(expectedCompanyId, actorUserId);

    const entry = this.installDb.getCompanyById(expectedCompanyId)!;
    const livePath = resolveSafeCompanyDbPath(entry.database_reference, this.installDb.dataDir);
    const previousSnapshot = fs.readFileSync(livePath);

    try {
      this.companyDbManager.closeCompany(expectedCompanyId);
      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(livePath + suffix)) fs.unlinkSync(livePath + suffix);
      }
      fs.writeFileSync(livePath, restoredBytes);

      // Integrity verify restored SQLite file
      const verifyDb = this.companyDbManager.getCompanyDbById(expectedCompanyId);
      const integrity = verifyDb.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
      if (integrity.integrity_check !== 'ok') {
        throw new Error(`SQLite integrity check failed: ${integrity.integrity_check}`);
      }
    } catch (err) {
      // Automatic rollback to previous live DB snapshot
      this.companyDbManager.closeCompany(expectedCompanyId);
      fs.writeFileSync(livePath, previousSnapshot);
      throw err;
    }

    this.installDb.recordSecurityEvent({
      eventType: 'BACKUP_RESTORED',
      actorUserId,
      companyId: expectedCompanyId,
      outcome: 'WARNING',
      message: `Restored company ${entry.display_name} from backup ${backupId}`,
      details: { safety_backup_id: safetyBackup.backup_id },
    });

    return {
      restored: true,
      backup_id: backupId,
      company_id: expectedCompanyId,
      safety_backup_id: safetyBackup.backup_id,
      integrity: 'ok',
    };
  }
}
