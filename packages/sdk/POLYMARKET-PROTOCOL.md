# Polymarket Protocol V2 refusal

Positive Protocol V2 or unsupported-version evidence is refused with HTTP 501, code `NOT_SUPPORTED`, and `retryable: false`.
Unavailable protocol evidence returns retryable HTTP 503, code `EXEC_UNAVAILABLE`.
Protocol generation is separate from the CLOB order API version and CTF domain version `2`.

Builds and submits prefer a fresh server catalog row with a v1 protocol stamp and no quarantine marker.
The owned catalog observation must match the market and have a Gamma observation clock no more than five minutes old.
Stale or missing catalog proof uses a bounded Gamma lookup. Caller artifact timestamps are never freshness evidence.
Caller protocol fields cannot override that evidence. Frozen catalog records are refused before artifact construction.
Direct submission reservations and redemption also check protocol evidence before handing off or relaying an artifact.
A server invocation carries one internal, single-use proof through its reservation and relay. It never carries across requests.
Resolved v1 redemption remains available when Gamma no longer returns outcome or token arrays.

The SDK checks server adapter evidence and verifies Gamma identity for legacy builds before signing.
Outcome-mode orders refresh their Gamma mapping for each order, so cached v1 evidence cannot mask a later v2 response.
The SDK compiles its pure identity selector from the shared venues source through `src/polymarket-protocol.ts`.
Its published build contains the compiled selector and requires no private workspace dependency.

CTF and NegRisk CTF keep their existing exchanges, domain version `2`, and artifact bounds.
Cancellation and status reads remain available for existing orders.
