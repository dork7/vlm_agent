import { CRM_COLUMNS, validateCrmRow, type CrmRow } from "./crm-handoff.ts";

/**
 * Synthetic in-memory CRM used only to prove replay safety of the handoff (#69). It is not a vendor
 * integration and talks to nothing outside the process. Records are keyed by `office_ref + viewing_ref`.
 */
export type CrmOutcome = "applied" | "unchanged" | "manual-review" | "stale" | "rejected";
export type CrmReceipt = {
  office_ref: string;
  viewing_ref: string;
  /** Highest revision held by the destination record after this call; 0 when nothing is stored. */
  applied_revision: number;
  outcome: CrmOutcome;
  destination_record_ref: string | null;
  retryable: boolean;
  reasons?: string[];
};

type StoredRecord = { recordRef: string; revision: number; row: CrmRow };

export class LostReceiptError extends Error {
  constructor() {
    super("The write may have been applied but its receipt was lost");
  }
}

const keyOf = (row: Pick<CrmRow, "office_ref" | "viewing_ref">) => `${row.office_ref}\u0000${row.viewing_ref}`;
const samePayload = (a: CrmRow, b: CrmRow) => CRM_COLUMNS.every((column) => a[column] === b[column]);

export class SyntheticCrm {
  private records = new Map<string, StoredRecord>();
  private nextRecord = 810;
  /** Every mutation of a destination record, for asserting how many writes happened. */
  writes = 0;
  lookups = 0;
  /** When set, the next applied write is stored but the caller gets a LostReceiptError instead of the receipt. */
  loseNextReceipt = false;

  write(row: CrmRow): CrmReceipt {
    const base = { office_ref: row.office_ref, viewing_ref: row.viewing_ref };
    const problems = validateCrmRow(row);
    if (problems.length) return { ...base, applied_revision: this.records.get(keyOf(row))?.revision ?? 0, outcome: "rejected", destination_record_ref: this.records.get(keyOf(row))?.recordRef ?? null, retryable: false, reasons: problems };
    const revision = Number(row.revision);
    const existing = this.records.get(keyOf(row));
    if (existing) {
      const held = { ...base, applied_revision: existing.revision, destination_record_ref: existing.recordRef, retryable: false };
      if (revision < existing.revision) return { ...held, outcome: "stale" };
      if (revision === existing.revision) return { ...held, outcome: samePayload(row, existing.row) ? "unchanged" : "manual-review" };
    }
    const recordRef = existing?.recordRef ?? `synthetic-crm-${this.nextRecord++}`;
    this.records.set(keyOf(row), { recordRef, revision, row: { ...row } });
    this.writes++;
    if (this.loseNextReceipt) {
      this.loseNextReceipt = false;
      throw new LostReceiptError();
    }
    return { ...base, applied_revision: revision, outcome: "applied", destination_record_ref: recordRef, retryable: false };
  }

  /** Finds the record by its unique viewing key without writing. */
  lookup(officeRef: string, viewingRef: string): (CrmReceipt & { row: CrmRow }) | null {
    this.lookups++;
    const existing = this.records.get(keyOf({ office_ref: officeRef, viewing_ref: viewingRef }));
    if (!existing) return null;
    return { office_ref: officeRef, viewing_ref: viewingRef, applied_revision: existing.revision, outcome: "unchanged", destination_record_ref: existing.recordRef, retryable: false, row: { ...existing.row } };
  }

  get size(): number {
    return this.records.size;
  }
}

/**
 * Delivers one row and reconciles it. A lost receipt is never retried blind: the record is looked up by its
 * viewing key first, and the write is repeated only when the destination does not already hold this revision.
 */
export function deliverRow(crm: SyntheticCrm, row: CrmRow): CrmReceipt {
  try {
    return crm.write(row);
  } catch (error) {
    if (!(error instanceof LostReceiptError)) throw error;
    const found = crm.lookup(row.office_ref, row.viewing_ref);
    if (found && found.applied_revision === Number(row.revision)) {
      const { row: stored, ...receipt } = found;
      return { ...receipt, outcome: samePayload(stored, row) ? "applied" : "manual-review" };
    }
    if (found && found.applied_revision > Number(row.revision)) {
      const { row: _stored, ...receipt } = found;
      return { ...receipt, outcome: "stale" };
    }
    return crm.write(row);
  }
}
