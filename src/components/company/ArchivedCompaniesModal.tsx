import React, { useState } from 'react';
import { Modal } from '../ui/Modal';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest } from '../../lib/api';
import { formatDate } from '../../lib/validation';
import type { NexusSessionContext } from '../../types';

export function ArchivedCompaniesModal() {
  const { archivedModalOpen, setArchivedModalOpen, session, notify, onCompanyCreated } = useNexusStore();
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!session) return null;

  const restore = async (companyId: string, name: string) => {
    setBusyId(companyId);
    try {
      const res = await apiRequest<{ session: NexusSessionContext }>(`/companies/${companyId}/restore`, {
        method: 'POST',
      });
      onCompanyCreated(res.session);
      setArchivedModalOpen(false);
      notify('success', `Restored ${name}. All masters, ledger, and memberships are intact.`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Restore failed');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Modal
      open={archivedModalOpen}
      onClose={() => setArchivedModalOpen(false)}
      title="Archived Companies"
      subtitle="Archived companies preserve all historical records and cannot be opened for normal operations until restored."
      maxWidth="max-w-xl"
    >
      {session.archived_companies.length === 0 ? (
        <p className="text-xs text-[#9aa5b4] py-8 text-center">No archived companies in this installation.</p>
      ) : (
        <div className="divide-y divide-[#262d38] border border-[#262d38] rounded-md">
          {session.archived_companies.map((c) => (
            <div key={c.company_id} className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-[#e6edf3] truncate">{c.display_name}</p>
                <p className="mt-0.5 text-xs text-[#9aa5b4]">
                  <span className="font-mono">{c.company_short_code}</span> · {c.role} · Archived {formatDate(c.archived_at)}
                </p>
              </div>
              {c.permissions.manageArchive && (
                <button
                  type="button"
                  disabled={busyId === c.company_id}
                  onClick={() => void restore(c.company_id, c.display_name)}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded whitespace-nowrap shrink-0"
                >
                  {busyId === c.company_id ? 'Restoring...' : 'Restore'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
