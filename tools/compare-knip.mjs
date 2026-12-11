import { readFileSync } from 'node:fs';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.length > 0;

// The pinned Knip JSON reporter groups findings by file. Keep identity independent of source positions.
function reportKeys(path) {
  try {
    const report = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(report) || !Array.isArray(report.issues)) throw new Error('expected an issues array');
    const findings = new Map();
    for (const row of report.issues) {
      if (!isRecord(row) || !isText(row.file)) throw new Error('expected an issue row with a file');
      for (const [category, entries] of Object.entries(row)) {
        if (category === 'file' || category === 'owners') continue;
        if (!Array.isArray(entries)) throw new Error(`expected an array for ${category} in ${row.file}`);
        for (const entry of entries) {
          const grouped = category === 'duplicates' || category === 'cycles';
          const symbols = grouped ? entry : [entry];
          if (!Array.isArray(symbols) || symbols.length === 0) {
            throw new Error(`expected symbols for ${category} in ${row.file}`);
          }
          for (const symbol of symbols) {
            if (
              !isRecord(symbol) ||
              !isText(symbol.name) ||
              (symbol.namespace !== undefined && !isText(symbol.namespace))
            ) {
              throw new Error(`expected a named symbol for ${category} in ${row.file}`);
            }
            const identity = [category, row.file, symbol.namespace ?? '', category === 'files' ? '' : symbol.name];
            findings.set(JSON.stringify(identity), identity);
          }
        }
      }
    }
    return findings;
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
