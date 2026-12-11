import { type Decoder, decodeIssue } from '../utils/decoder.ts';

export const decodePositiveForgeNumber: Decoder<number> = (value) => {
  if (typeof value !== 'number') return decodeIssue('invalid_type');
  return Number.isSafeInteger(value) && value > 0 ? { ok: true, value } : decodeIssue('invalid_format');
};

export const decodeForgeRepositoryName: Decoder<string> = (value) =>
  typeof value === 'string' ? { ok: true, value } : decodeIssue('invalid_type');

export const decodeForgeCommitPrefix: Decoder<string> = (value) => {
  if (typeof value !== 'string') return decodeIssue('invalid_type');
  return /^[0-9a-f]{7,64}$/i.test(value) ? { ok: true, value } : decodeIssue('invalid_format');
};

type LabelSnapshot = { names: string[]; complete: boolean };

function labelsDecoder(readName: (entry: Record<string, unknown>) => unknown): Decoder<LabelSnapshot> {
  return (value) => {
    if (!Array.isArray(value)) return decodeIssue('invalid_type');
    const names: string[] = [];
    for (const raw of value) {
      const entry: unknown = raw;
      const name =
        typeof entry === 'string'
          ? entry
          : entry !== null && typeof entry === 'object'
            ? readName(entry as Record<string, unknown>)
            : undefined;
      if (typeof name === 'string') names.push(name);
    }
    // Normalization tolerates unreadable entries, but GitLab cannot treat a partial snapshot as proof of a label addition.
    return { ok: true, value: { names, complete: names.length === value.length } };
  };
}

export const decodeForgejoLabelSnapshot = labelsDecoder((entry) => entry.name);
export const decodeGitlabHookLabelSnapshot = labelsDecoder((entry) => entry.title ?? entry.name);
export const decodeGitlabApiLabelSnapshot = labelsDecoder((entry) => entry.name || entry.title);
