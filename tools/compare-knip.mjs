import { readFileSync } from 'node:fs';

import { decodeIssue, decodeRecord } from '../src/utils/decoder.ts';

const isText = (value) => typeof value === 'string' && value.length > 0;

// The pinned Knip JSON reporter groups findings by file. Keep identity independent of source positions.
function decodeFindings(report) {
  const decoded = decodeRecord(report);
  if (!decoded.ok || !Array.isArray(decoded.value.issues)) return decodeIssue('invalid_type', ['issues']);
  const findings = new Map();
  for (const [rowIndex, value] of decoded.value.issues.entries()) {
    const row = decodeRecord(value);
    if (!row.ok || !isText(row.value.file)) return decodeIssue('invalid_type', ['issues', rowIndex]);
    for (const [category, entries] of Object.entries(row.value)) {
      if (category === 'file' || category === 'owners') continue;
      const path = ['issues', rowIndex, category];
      if (!Array.isArray(entries)) return decodeIssue('invalid_type', path);
      for (const [entryIndex, entry] of entries.entries()) {
        const grouped = category === 'duplicates' || category === 'cycles';
        const symbols = grouped ? entry : [entry];
        if (!Array.isArray(symbols) || symbols.length === 0)
          return decodeIssue('invalid_format', [...path, entryIndex]);
        for (const [symbolIndex, raw] of symbols.entries()) {
          const symbol = decodeRecord(raw);
          if (
            !symbol.ok ||
            !isText(symbol.value.name) ||
            (symbol.value.namespace !== undefined && !isText(symbol.value.namespace))
          )
            return decodeIssue('invalid_type', [...path, entryIndex, symbolIndex]);
          const { name, namespace } = symbol.value;
          const identity = [category, row.value.file, namespace ?? '', category === 'files' ? '' : name];
          findings.set(JSON.stringify(identity), identity);
        }
      }
    }
  }
  return { ok: true, value: findings };
}

function describeIssue(report, { path }) {
  if (path.length === 1) return 'expected an issues array';
  if (path.length === 2) return 'expected an issue row with a file';
  const file = report.issues[path[1]].file;
  const category = path[2];
  if (path.length === 3) return `expected an array for ${category} in ${file}`;
  if (path.length === 4) return `expected symbols for ${category} in ${file}`;
  return `expected a named symbol for ${category} in ${file}`;
}

function reportKeys(path) {
  try {
    const report = JSON.parse(readFileSync(path, 'utf8'));
    const findings = decodeFindings(report);
    if (!findings.ok) throw new Error(describeIssue(report, findings.issues[0]));
    return findings.value;
  } catch (error) {
    throw new Error(`${path}: ${error.message}`, { cause: error });
  }
}

const [basePath, headPath, ...extra] = process.argv.slice(2);
if (!basePath || !headPath || extra.length > 0) {
  console.error('Usage: node tools/compare-knip.mjs BASE.json HEAD.json');
  process.exitCode = 2;
} else {
  try {
    const base = reportKeys(basePath);
    const head = reportKeys(headPath);
    const added = [...head.keys()].filter((key) => !base.has(key)).sort();
    if (added.length === 0) console.log('No new Knip production findings.');
    else {
      console.log(`New Knip production findings (${added.length}):`);
      for (const key of added) {
        const [category, file, namespace, name] = head.get(key);
        const symbol = namespace ? `${namespace}.${name}` : name;
        console.log(`  ${category}: ${JSON.stringify(file)}${name ? ` — ${JSON.stringify(symbol)}` : ''}`);
      }
    }
  } catch (error) {
    console.error(`Cannot compare Knip reports: ${error.message}`);
    process.exitCode = 2;
  }
}
