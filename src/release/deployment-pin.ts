import { compareSemVer, parseSemVer } from './semver.ts';

export interface DeploymentPin {
  image: string;
  digest: string;
  previousPin: string;
}

const imageName = /^[a-z0-9][a-z0-9.-]*(?:\/[a-z0-9][a-z0-9._-]*){1,5}$/;
const digest = /^sha256:[a-f0-9]{64}$/;

/** Only replace one configured image line. Do not reserialize Compose or accept a broad YAML edit. */
export function replaceDeploymentPin(input: string, pin: DeploymentPin) {
  const { image, digest: nextDigest, previousPin } = pin;
  if (!imageName.test(image) || !digest.test(nextDigest) || Buffer.byteLength(input) > 512 * 1024)
    return { status: 'blocked', reason: 'invalid_deployment_pin' } as const;
  const tag =
    previousPin.startsWith(image + ':') &&
    /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(previousPin.slice(image.length + 1));
  const pinned = previousPin.startsWith(image + '@') && digest.test(previousPin.slice(image.length + 1));
  if (!tag && !pinned) return { status: 'blocked', reason: 'invalid_deployment_pin' } as const;
  const next = image + '@' + nextDigest;
  const lines = input.split('\n');
  const matches: { index: number; left: string; value: string; right: string }[] = [];
  for (const [index, line] of lines.entries()) {
    const m = /^( +image: +)(?:(["'])([^"'\t\r #]+)\2|([^"'\t\r #]+))( *(?:#.*)?\r?)$/.exec(line);
    if (!m) continue;
    const value = m[3] ?? m[4];
    if (value !== previousPin && value !== next) continue;
    matches.push({ index, left: m[1] + (m[2] ?? ''), value, right: (m[2] ?? '') + m[5] });
  }
  if (matches.length !== 1) return { status: 'blocked', reason: 'deployment_pin_missing_or_ambiguous' } as const;
  const match = matches[0];
  if (match.value === next) return { status: 'already_pinned', target: next } as const;
  lines[match.index] = match.left + next + match.right;
  return { status: 'planned', file: lines.join('\n'), target: next } as const;
}

const versionToken = /^[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}$/;

/**
 * The pin template of a deployment: the text of the pin line with one `{version}` in it. The template is checked at start
 * (src/runtime/config/release.ts), so a template that does not hold exactly one placeholder is refused here, not guessed.
 */
export function pinTemplateParts(template: string): { prefix: string; suffix: string } | null {
  const parts = template.split('{version}');
  return parts.length === 2 ? { prefix: parts[0], suffix: parts[1] } : null;
}

/**
 * Replaces the one line that the template matches, and nothing else. The image pin of a container goes through replaceDeploymentPin
 * (digest pin); an npm env pin takes the version itself. A line that matches twice, a downgrade, or no line blocks the proposal.
 */
export function planPinUpdate(
  content: string,
  template: string,
  next: { kind: 'container'; image: string; digest: string } | { kind: 'npm'; version: string },
) {
  const parts = pinTemplateParts(template);
  if (!parts) return { status: 'blocked', reason: 'invalid_deployment_pin' } as const;
  const lines = content.split('\n');
  const matches: { index: number; lead: string; value: string; ending: string }[] = [];
  for (const [index, line] of lines.entries()) {
    const ending = line.endsWith('\r') ? '\r' : '';
    const body = line.slice(0, line.length - ending.length);
    const lead = /^ */.exec(body)?.[0] ?? '';
    const rest = body.slice(lead.length);
    if (!rest.startsWith(parts.prefix) || !rest.endsWith(parts.suffix)) continue;
    if (rest.length < parts.prefix.length + parts.suffix.length) continue;
    const value = rest.slice(parts.prefix.length, rest.length - parts.suffix.length);
    if (!versionToken.test(value)) continue;
    matches.push({ index, lead, value, ending });
  }
  if (matches.length !== 1) return { status: 'blocked', reason: 'deployment_pin_missing_or_ambiguous' } as const;
  const [match] = matches;

  if (next.kind === 'container') {
    const previousPin = next.image + ':' + match.value;
    const update = replaceDeploymentPin(content, { image: next.image, digest: next.digest, previousPin });
    return update.status === 'planned' ? { ...update, previous: previousPin } : update;
  }

  const previous = parseSemVer(match.value);
  const target = parseSemVer(next.version);
  if (!previous || !target) return { status: 'blocked', reason: 'invalid_deployment_pin' } as const;
  const order = compareSemVer(previous, target);
  if (order > 0) return { status: 'blocked', reason: 'deployment_downgrade' } as const;
  if (order === 0) return { status: 'already_pinned', target: next.version } as const;
  lines[match.index] = match.lead + parts.prefix + next.version + parts.suffix + match.ending;
  return { status: 'planned', file: lines.join('\n'), target: next.version, previous: match.value } as const;
}
