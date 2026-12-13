/**
 * Copies hand labels from Track A's annotation CSV (which contains dataset text and stays out of
 * git) into the committed labels file (ids, a hash and the label only).
 *
 *   npm run labels -- --annotation results/.annotation/mqp-unlabeled-hits.csv
 */
import { access, readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { formatLabelFile, labelsFromAnnotation, mergeLabels, parseLabelFile } from './labels.ts';

const { values } = parseArgs({
  options: {
    annotation: { type: 'string' },
    out: { type: 'string', default: 'data/mqp-labels.csv' },
  },
});
if (!values.annotation) throw new Error('--annotation is required: the filled CSV from results/.annotation/');

const incoming = labelsFromAnnotation(await readFile(values.annotation, 'utf8'));
const exists = await access(values.out!).then(() => true, () => false);
const existing = exists ? parseLabelFile(await readFile(values.out!, 'utf8')) : [];
const { rows, added, changed, unchanged } = mergeLabels(existing, incoming);
await writeFile(values.out!, formatLabelFile(rows));
console.log(`${values.out}: ${rows.length} labels (${added} added, ${changed} changed, ${unchanged} unchanged).`);
