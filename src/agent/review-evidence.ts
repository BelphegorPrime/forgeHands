import { type Decoder, decodeIssue } from '../utils/decoder.ts';

type Finding = { file: string; title: string; key: string };

export const decodeBlockingFinding: Decoder<Finding> = (input) => {
  if (typeof input !== 'string') return decodeIssue('invalid_type');
  const separator = input.indexOf('|');
  if (separator < 0) return decodeIssue('invalid_format');
  const file = input.slice(0, separator).trim().replace(/^\.\//, '');
  const title = input
    .slice(separator + 1)
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  if (!title) return decodeIssue('invalid_format', ['title']);
  if (/[\\\x00-\x1f\x7f]|^[a-z]:/i.test(file) || file.split('/').some((part) => !part || part === '.' || part === '..'))
    return decodeIssue('invalid_format', ['file']);
  return { ok: true, value: { file, title, key: JSON.stringify([file, title]) } };
};

export function parseReviewEvidence(body: string): {
  ticketFault: string | null;
  correctedTicket: string | null;
  findings: { file: string; title: string; key: string; quote: string }[];
} {
  let ticketFault: string | null = null;
  let correctedTicket: string | null = null;
  const findings = [];
  const seen = new Set<string>();
  let fence: string | undefined;
  let blockquoteParagraph = false;
  let quotedListParagraph = false;

  for (const quote of body.split(/\r\n|\n|\r/)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(quote);
    if (fence) {
      if (delimiter && delimiter[1]!.startsWith(fence) && /^[ \t]*$/.test(delimiter[2]!)) fence = undefined;
      continue;
    }
    if (/^ {0,3}>/.test(quote)) {
      let quotedContent = quote.replace(/^ {0,3}> ?/, '');
      while (/^ {0,3}>/.test(quotedContent)) {
        quotedContent = quotedContent.replace(/^ {0,3}> ?/, '');
      }
      const thematicBreak = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
      const listItem = thematicBreak.test(quotedContent)
        ? null
        : /^(?:[-+*](?:[ \t]+|$)|\d+[.)][ \t]+)(.*)$/.exec(quotedContent);
      if (listItem) {
        quotedContent = listItem[1]!;
        while (/^ {0,3}>/.test(quotedContent)) {
          quotedContent = quotedContent.replace(/^ {0,3}> ?/, '');
        }
      }
      blockquoteParagraph =
        !/^\s*$/.test(quotedContent) &&
        !/^ {0,3}(?:#{1,6}(?:[ \t]|$)|`{3,}|~{3,})/.test(quotedContent) &&
        !thematicBreak.test(quotedContent);
      quotedListParagraph = listItem !== null && blockquoteParagraph;
      continue;
    }
    if (delimiter && (!delimiter[1]!.startsWith('`') || !delimiter[2]!.includes('`'))) {
      blockquoteParagraph = false;
      quotedListParagraph = false;
      fence = delimiter[1];
      continue;
    }
    if (blockquoteParagraph) {
      if (/^\s*$/.test(quote)) {
        blockquoteParagraph = false;
        quotedListParagraph = false;
      } else if (quotedListParagraph) continue;
      else if (/^(?: {0,3}(?:[-+*](?:[ \t]|$)|\d+[.)]\s|#{1,6}\s))/.test(quote)) blockquoteParagraph = false;
      else continue;
    }

    const field = /^(Ticket fault|Corrected ticket|Blocking finding):\s*(.+)$/.exec(quote);
    if (!field) continue;
    const value = field[2]!.trim();
    if (!value) continue;
    if (field[1] === 'Ticket fault') {
      ticketFault ??= value;
    } else if (field[1] === 'Corrected ticket') {
      correctedTicket ??= value;
    } else {
      const finding = decodeBlockingFinding(value);
      if (!finding.ok || seen.has(finding.value.key)) continue;
      seen.add(finding.value.key);
      findings.push({ ...finding.value, quote });
    }
  }
  return { ticketFault, correctedTicket, findings };
}
