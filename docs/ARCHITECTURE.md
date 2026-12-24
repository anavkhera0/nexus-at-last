# Nexus Workforce & Lot Operations (WLO) — Architecture

## Runtime Adaptation Note
This workspace runs as a full-stack **React 19 + TypeScript + Vite + Express + persistent `node:sqlite`** web application on port 3000. It implements the exact architectural boundaries designed for the target Windows desktop (**Tauri 2 + Rust/Axum + PostgreSQL**) deployment so every domain engine, API contract, invariant, backup format, and UI workflow executes against real persistent isolated databases.

## Database Architecture
- **`data/installation.db`**: Global Nexus identities, company directory, company-specific memberships (`ADMIN`/`STAFF`), installation sessions, provisioning recovery journal, encrypted backup registry, and security events.
- **`data/companies/<company_id>.db`**: Strictly isolated SQLite database per company with foreign keys, WAL journaling, atomic `BEGIN IMMEDIATE` transactions, and hard triggers enforcing:
  - Physical `packer_piece_balance` belongs **exclusively** to active `PACKER` workers.
  - `alterations` can **only** be assigned to workers eligible for `STITCHING`.
  - Balanced double-entry `journal_entries` (`total_debit = total_credit`).
  - `held_amount <= net_amount - paid_amount`.

## Versioned API Surface (`/api/v1/*`)
- `POST /api/v1/session/connect` — Connects automatically to the existing Nexus installation identity (no separate WLO login UI).
- `POST /api/v1/session/switch-company` — Validates membership & status before swapping active DB context.
- `/api/v1/companies` — Idempotent crash-safe provisioning, automatic creator = `ADMIN` & Owner, archive, restore, guarded hard delete.
- `/api/v1/company/members` — Add existing global identity, create new identity + membership, remove membership without deleting global identity.
- `/api/v1/products`, `/api/v1/workers`, `/api/v1/lots` — Frozen rate snapshots, 4 canonical stages (`CUTTING`, `PRINTING`, `STITCHING`, `PACKING`), mandatory completion gates.
- `/api/v1/packer-balances` — Packer-only balance & deterministic FIFO reconciliation (`created_at ASC, balance_id ASC`).
- `/api/v1/alterations` — Stitching-only correction workflow preserving Packer physical balance.
- `/api/v1/earnings`, `/api/v1/holds`, `/api/v1/settings/holds` — Canonical non-double-counting hold engine (`MAX(per_piece, per_lot)`) & scope overrides.
- `/api/v1/advances`, `/api/v1/payments`, `/api/v1/accounting`, `/api/v1/reports/summary` — Atomic balanced vouchers and live Control Account `2100` reconciliation.
- `/api/v1/backups` — SHA-256 checksummed & optional AES-256-GCM encrypted backups with safety snapshot and automatic rollback on restore error.
