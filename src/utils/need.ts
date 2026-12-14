/** Throws unless `value` is truthy. The default message is the one the forward-port writer reports as unavailable evidence. */
export function need(value: unknown, message = 'forward_port_forgejo_evidence_unavailable'): asserts value {
  if (!value) throw new Error(message);
}
