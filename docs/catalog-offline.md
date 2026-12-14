# Evaluate a ticket-catalog suggestion offline

Run the synthetic example with Node 26:

```sh
node tools/catalog-assess.ts test/fixtures/catalog-assess/trusted.json test/fixtures/catalog-assess/suggestion.json
```

The example shows one replaced criterion and one still open, with separate sources for the relationship and implementation. The command reads exactly two local JSON files (up to 128 KiB each); it does not fetch Forgejo data, start a worker, contact a model, or write a ticket.

For a real analysis, the first file must come from an independently trusted capture and review process. It contains the version-1 packet with the initial and reobserved receipts and verified criteria and facts. The CLI checks their structure and consistency, not their authenticity. Never let a model generate that packet. Only the second file is advisory.

Exit codes: `0` supported assessment, `1` unknown or unsupported (with a JSON reason), `2` invalid input or invocation. An assessment is not permission to change ticket state.
