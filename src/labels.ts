/**
 * Hand labels for Track A hits on other originals.
 *
 * The annotation CSV that Track A writes contains MQP text and stays out of git. The labels file
 * committed to the repository holds only ids, the label and a short hash of the two questions, so
 * no dataset text enters the repository. The hash lets a run detect that the dataset changed under
 * the ids (MQP is downloaded from its default branch) instead of applying a label to a different
 * pair.
 */
import { createHash } from 'node:crypto';
import { parseCsvRecords } from './csv.ts';
import { HIT_LABELS, type HitLabel, type QueryKind, hitKey } from './whole-cache.ts';

export interface LabelRow {
  kind: QueryKind;
  itemId: number;
  servedId: number;
  pairHash: string;
  label: HitLabel;
}

export const LABEL_FILE_HEADER = 'kind,item_id,served_id,pair_hash,label';

/** Short SHA-256 of the query and the served original, in that order. */
export function pairHash(query: string, servedOriginal: string): string {
  return createHash('sha256').update(`${query}\n${servedOriginal}`).digest('hex').slice(0, 16);
}

function parseKind(value: string, where: string): QueryKind {
  if (value === 'rewrite' || value === 'related') return value;
  throw new Error(`${where}: kind must be "rewrite" or "related", got "${value}"`);
}

function parseId(value: string, column: string, where: string): number {
  const n = Number(value);
  if (value.trim() === '' || !Number.isInteger(n) || n < 0) {
    throw new Error(`${where}: ${column} must be a non-negative integer, got "${value}"`);
  }
  return n;
}

function parseLabel(value: string, where: string): HitLabel {
  const label = value.trim().toLowerCase();
  if ((HIT_LABELS as readonly string[]).includes(label)) return label as HitLabel;
  throw new Error(`${where}: label must be one of ${HIT_LABELS.join(', ')}, got "${value}"`);
}

/**
 * Reads the labels a person filled in the annotation CSV. Rows with an empty label are skipped:
 * they stay unlabeled. Anything else that is not a valid label is an error, so a typo never turns
 * into a silent "unknown".
 */
export function labelsFromAnnotation(csv: string): LabelRow[] {
  const rows: LabelRow[] = [];
  parseCsvRecords(csv).forEach((record, index) => {
    const where = `annotation row ${index + 2}`;
    if ((record.label ?? '').trim() === '') return;
    if (record.query === undefined || record.served_original === undefined) {
      throw new Error(`${where}: missing query or served_original column`);
    }
    rows.push({
      kind: parseKind(record.kind, where),
      itemId: parseId(record.item_id, 'item_id', where),
      servedId: parseId(record.served_id, 'served_id', where),
      pairHash: pairHash(record.query, record.served_original),
      label: parseLabel(record.label, where),
    });
  });
  return rows;
}

export function parseLabelFile(csv: string): LabelRow[] {
  const header = csv.split(/\r?\n/, 1)[0].trim();
  if (header !== LABEL_FILE_HEADER) throw new Error(`Labels file header must be "${LABEL_FILE_HEADER}", got "${header}"`);
  const seen = new Set<string>();
  return parseCsvRecords(csv).map((record, index) => {
    const where = `labels row ${index + 2}`;
    const row: LabelRow = {
      kind: parseKind(record.kind, where),
      itemId: parseId(record.item_id, 'item_id', where),
      servedId: parseId(record.served_id, 'served_id', where),
      pairHash: record.pair_hash,
      label: parseLabel(record.label, where),
    };
    if (!/^[0-9a-f]{16}$/.test(row.pairHash)) throw new Error(`${where}: pair_hash must be 16 hex characters`);
    const key = hitKey(row.kind, row.itemId, row.servedId);
    if (seen.has(key)) throw new Error(`${where}: duplicate label for ${key}`);
    seen.add(key);
    return row;
  });
}

export function formatLabelFile(rows: LabelRow[]): string {
  const sorted = [...rows].sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.itemId - b.itemId || a.servedId - b.servedId,
  );
  return [LABEL_FILE_HEADER, ...sorted.map((r) => `${r.kind},${r.itemId},${r.servedId},${r.pairHash},${r.label}`)].join('\n') + '\n';
}

export interface MergeResult {
  rows: LabelRow[];
  added: number;
  changed: number;
  unchanged: number;
}

/**
 * Adds new labels to the existing ones. A new label for a pair already labeled replaces it (the
 * annotator changed their mind). The same ids with a different hash mean the dataset changed, and
 * that is an error.
 */
export function mergeLabels(existing: LabelRow[], incoming: LabelRow[]): MergeResult {
  const byKey = new Map(existing.map((r) => [hitKey(r.kind, r.itemId, r.servedId), r]));
  let added = 0;
  let changed = 0;
  let unchanged = 0;
  for (const row of incoming) {
    const key = hitKey(row.kind, row.itemId, row.servedId);
    const old = byKey.get(key);
    if (!old) added++;
    else if (old.pairHash !== row.pairHash) {
      throw new Error(`${key}: the questions behind these ids changed (hash ${old.pairHash} vs. ${row.pairHash})`);
    } else if (old.label !== row.label) changed++;
    else unchanged++;
    byKey.set(key, row);
  }
  return { rows: [...byKey.values()], added, changed, unchanged };
}

/**
 * Checks the labels against this run's hits and returns the ones to apply. `hashes` maps each hit
 * key of the run to the hash of its two questions. A label whose hash does not match is an error;
 * labels for pairs this run did not produce are ignored.
 */
export function labelsForRun(rows: LabelRow[], hashes: ReadonlyMap<string, string>): Map<string, HitLabel> {
  const labels = new Map<string, HitLabel>();
  for (const row of rows) {
    const key = hitKey(row.kind, row.itemId, row.servedId);
    const hash = hashes.get(key);
    if (hash === undefined) continue;
    if (hash !== row.pairHash) {
      throw new Error(`${key}: the questions behind these ids changed since they were labeled (dataset updated?)`);
    }
    labels.set(key, row.label);
  }
  return labels;
}
