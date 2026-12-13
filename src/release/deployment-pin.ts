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
