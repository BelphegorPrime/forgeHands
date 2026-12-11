# Validating inputs at application boundaries

Use the library-neutral contract in `src/utils/decoder.ts` at input boundaries. A `Decoder<T>` accepts `unknown` and returns either a normalized value or application-owned issue codes and field paths. It does not publish input values in an issue. The decoder contract does not require a schema library. A future adapter can translate schema-library issues to the same codes and paths without exposing that dependency to the callers.

## Keep the decisions in the right place

| Responsibility | Example |
| --- | --- |
| Decode input | Check whether a field is a digest, commit SHA, timestamp or member of a supported enum. Preserve the existing normalization rules and defaults. |
| Adapt an existing boundary | Keep a webhook's existing ignore response, a corrupt-ledger entry's drop policy, a startup error's message, or the CLI's exit code. |
| Verify provenance and eligibility | Verify the signature and sender, bind evidence to the exact commit, compare the digest with the tested image, or decide whether a tag can be used. Keep these functions outside the decoder. |

Keep provider-specific behaviors separate. For example, an event that has an explicit text field and an event that merely contains a current snapshot are not interchangeable. An object decoder does not turn a response into an authentic or complete response. Do not normalize missing evidence into a successful or empty result.

## Changing a decoder

1. Test the entry point with accepted, rejected and missing data before changing it, including any compatibility or fallback cases.
2. Keep the public output and format-failure behavior unless a separate behavior change has been approved. Do not move authorization or workflow state into a decoder.
3. Add a test for the normalized result and structured error paths when callers depend on that contract. Keep tests for the entry point as well.
4. Use application-owned types and issues at the boundary. Do not add a dependency or a central schema registry just to standardize the return type.
