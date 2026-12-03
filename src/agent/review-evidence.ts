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
      let nestedBlockquote = false;
      while (/^ {0,3}>/.test(quotedContent)) {
        nestedBlockquote = true;
        quotedContent = quotedContent.replace(/^ {0,3}> ?/, '');
      }
      const listItem = /^(?:[-+*](?:[ \t]+|$)|\d+[.)][ \t]+)(.*)$/.exec(quotedContent);
      if (blockquoteParagraph && /^(?:[-+*](?:[ \t]|$)|\d+[.)]\s|#{1,6}\s)/.test(quotedContent)) blockquoteParagraph = false;
      else {
        blockquoteParagraph = !/^\s*$/.test(quotedContent) && !/^(?:[-+*](?:[ \t]|$)|\d+[.)]\s|#{1,6}\s|`{3,}|~{3,})/.test(quotedContent);
        quotedListParagraph = false;
        if (listItem) {
          quotedContent = listItem[1]!;
          while (/^ {0,3}>/.test(quotedContent)) {
            nestedBlockquote = true;
            quotedContent = quotedContent.replace(/^ {0,3}> ?/, '');
          }
          quotedListParagraph = !/^\s*$/.test(quotedContent) && !/^(?:#{1,6}\s|`{3,}|~{3,})/.test(quotedContent);
          blockquoteParagraph ||= quotedListParagraph;
        } else if (nestedBlockquote) {
          blockquoteParagraph = !/^\s*$/.test(quotedContent) && !/^(?:#{1,6}\s|`{3,}|~{3,})/.test(quotedContent);
        }
      }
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
      const separator = value.indexOf('|');
      if (separator < 0) continue;
      const file = value.slice(0, separator).trim().replace(/^\.\//, '');
      const title = value.slice(separator + 1).trim().replace(/\s+/g, ' ').toLowerCase();
      if (!title || /[\\\x00-\x1f\x7f]|^[a-z]:/i.test(file) || file.split('/').some(part => !part || part === '.' || part === '..')) continue;
      const key = JSON.stringify([file, title]);
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ file, title, key, quote });
    }
  }
  return { ticketFault, correctedTicket, findings };
}
