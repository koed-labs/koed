# ADR 0071: Embedding Space Compatibility

## Status

Accepted. This defines the compatibility policy. Each producer and use
requires separate qualification. [ADR 0031](0031-verified-embedding-acceleration.md#opt-in-gguf-to-mlx-migration)
describes how Desktop and the CLI apply this policy to local switches.

## Context

A Mac may have years of GGUF embeddings, start writing with Swift MLX,
then receive new GGUF vectors from another Personal device or an authorized
hosted backend. Both kinds of vectors can remain in use indefinitely. A
one-time conversion cannot cover the next incoming vector.

The User should be able to change local inference engines without losing
Recall coverage or paying to embed unchanged Memory again. Koed also needs
to know exactly who produced each vector, what input it represents and
whether the recipient may use it.

## Decision

An **embedding space** is a versioned set of query and document embedding
contracts that Koed has verified can be ranked together using a specified
metric. One space can span model formats, devices and deployments. It
requires no common database or network connection.

Keep the exact production history of each vector. This includes the model
artifact and tokenizer digests, runtime and implementation revision,
source serialization, query instructions and document transforms, chunking,
end-of-sequence handling, pooling, dimensions, precision and normalization.
Preserve the original source, generation and input hashes. Retain unknown
historical fields as unknown.

Under [ADR 0026](0026-pre-launch-schema-reset-and-processing-epochs.md),
the retrieval policy identifies the allowed document contracts for each
query contract. A reviewed, versioned policy maps verified evidence to
those contracts. A producer's own space label, model name or vector length
cannot establish membership. Preserve the published generation boundary.
Never mix candidate and published generations to complete a search.

### Three independent decisions

| Decision                                 | Required evidence                                                                                                         | Effect                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Can Recall score this vector?            | Authorized, current source and a qualified query-to-document pairing                                                      | Include it in the eligible search set.                 |
| Can it satisfy existing work?            | Accepted result for the same owner, logical source, revision, canonical input, chunk coverage and approved work contract  | Keep the work complete without another inference call. |
| Can this deployment accept the artifact? | Authorized producer and recipient, exact artifact contract, verified payload, source binding and current lifecycle policy | Admit the artifact under its original identity.        |

Passing one check grants neither of the others. In particular, a legacy
vector may be suitable for local Recall while lacking the evidence required
to publish a portable artifact.

### Initial candidates

The first space under consideration is `qwen3-0.6b-v1`. It uses the Koed
query instruction, unprefixed documents, one appended end-of-sequence
token, last-token pooling, 1,024-dimensional L2-normalized Qwen3-Embedding-0.6B
vectors and cosine similarity.
The [staged comparison](../../benchmarks/embedding-service/mlx/m2-staged-results.json)
used the following artifacts.

| Artifact                                                         | Model key             | SHA-256                                                            |
| ---------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------ |
| GGUF Q8_0 with embedded tokenizer                                | `qwen3-0.6b`          | `06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439` |
| Swift MLX 8-bit checkpoint including configuration and tokenizer | `qwen3-0.6b-mlx-8bit` | `6d23a30d0397710cf9cd3ee1b087ffd5b7dcd58630e4fdba372152a79a5a2d29` |

Qualify each llama-server backend (CPU, Metal or CUDA) and Swift MLX on
Metal for the roles they perform. A document-only producer needs evidence
against every allowed query producer. A runtime that also embeds queries
needs the reverse tests.
Compatibility between two pairs does not establish a third pairing.

The [release policy](../../packages/shared/src/embedding-permissions.ts)
permits local Recall and reuse of completed work between MLX on Metal
and GGUF on CPU or Metal, in both directions. The policy pins each
producer contract by digest. This decision grants no cross-runtime
import permission and adds no CUDA or hosted pairing.

### Existing GGUF embeddings

Support standard GGUF installations that predate `local_processing_contract`.
An upgrade leaves that field empty on historical rows. Requiring it on every
row would exclude those Users even when their original release and stored
metadata establish a tested processing path.

1. Define a reviewed legacy rule for each supported historical format.
   Audit actual prior releases and their defaults, overrides and persisted
   evidence. Check model digest, tokenizer, transforms, pooling,
   normalization, dimensions, valid vector values, source and input hashes
   and complete chunk sets against the rule.
2. For the original local Qwen3 GGUF format, accept a missing processing
   contract when all these checks pass. Koed shipped one standard embedder.
   A custom service that wrote indistinguishable records carries the same
   local assumption. Exclude conflicting contracts and unstamped vectors
   mapped to peers. This exception grants no import or publication rights.
3. When switching to MLX, bind the `qwen3-0.6b-v1` legacy rule to the
   reviewed database and index digest if the switch needs it. Returning to
   GGUF uses the original model for historical GGUF rows. It requires
   permission for GGUF to use stored MLX vectors independently of the
   reverse direction. Recheck producer metadata, source
   identity and vector validity for local Recall and completed work.
   Never backfill a processing fingerprint, rewrite vector bytes or relabel
   GGUF as MLX. A sample of matching search results cannot certify an index.

Hosted Personal Source Replication had no production use before migration
`0010_hosted_embedding_origin`. The migration leaves all existing rows
untouched. Earlier experimental imports can be indistinguishable from
local writes. Each new Hosted Personal import records its verified upstream
ID in `memory_embeddings.hosted_upstream_id` on every chunk. The stopped
audit and live local compatibility checks exclude these rows from local
cross-runtime reuse even if the replication policy later changes or is
removed. Exact-model use remains available.

If even one active source would disappear from Recall, block the requested
runtime change before activation. Preserve accepted results and report the
affected counts and reasons. Any necessary rebuild requires a separate
decision scoped to incompatible work.

### Combined Recall

Apply ownership, current grants, lifecycle, Retrieval Scope and Search
Domain before scoring in each store. Use a qualified query against eligible
document contracts in the same space. Merge only scores proven comparable
under the same metric and score transformations. Deduplicate replicas by
logical source and revision while retaining the permitted representation
and citation. Never expose a Personal representation through a Team grant.
Keep Team-safe transformations, grants and reuse checks from ADR 0051.

For separate stores, each must enforce its own authorization. Sending query
text, a query vector or evidence across a deployment boundary needs explicit
authority for that operation. If a store is unavailable or has no approved
pairing, disclose incomplete coverage. Never treat an excluded store as
having returned zero matches or merge raw scores from unrelated spaces.

### Personal Device Sync and work ownership

[ADR 0020](0020-portable-personal-derived-artifact-replication.md) keeps
source replication independent of derived artifacts. A GGUF peer and an
MLX peer can exchange eligible source without changing signed `koed/pds/v1`
bytes. Verify the separate `koed/pds-artifact/v1` signature, enrolled
producer, owner, source closure, recipient, digest, lifecycle and exact
contract against the receiver's approved contracts before import.
An approved receiving device may index an accepted GGUF vector
unchanged and query it with MLX, or vice versa. Older peers retain their
existing checks. Never downgrade a signed contract to obtain acceptance.

[ADR 0021](0021-portable-semantic-work-ownership.md) and
[ADR 0051](0051-single-personal-semantic-computation.md) continue to govern
one computation per compatible Personal work identity. An authority may
recognize an existing result from another producer only through an explicit,
versioned work rule that verifies equivalent input and complete output
coverage. Keep the original claim, contract and producer attestation.
Never substitute a space ID for the work identity or the signed artifact
hash. Without an agreed rule, exact contract checks remain in force.
Search compatibility alone must never create a second claim or mark a
missing chunk complete.

If work is missing, only the current authorized claimant may produce it.
Reject stale completions after a change of owner, source, policy or claim
generation. Offline devices can search accepted artifacts. Loss of contact
with the authority cannot start competing work.

### Future hosted embedding

A hosted llama-server using CUDA is a prospective GGUF producer. Local
runtime selection, Personal Device Sync enrollment and Team membership
grant no permission to send Personal Memory to it.

When [Hosted Personal Source Replication](0014-hosted-personal-source-replication.md)
is explicitly enabled and the selected backend advertises the required
compatible capability, it owns new eligible Personal embedding work under
ADR 0051. The Mac can still embed local queries with MLX and search already
accepted vectors offline. An outage leaves new hosted work pending until
the authority returns or policy is explicitly changed.

Keep the authenticated, recipient-encrypted hosted path separate from
device sync. A device forwarding an accepted hosted artifact signs its
verified import and retains the hosted origin. A future standalone cloud
embedding API would need its own authorization and data handling decision.

## Qualification and withdrawal

- Test every allowed query producer against each document producer and
  mixed indexes in both runtime switching directions. Include real upgrade
  fixtures from supported GGUF releases, old and new peers, and the actual
  CUDA deployment before approval. Exercise changes after the initial switch.
- Set acceptance limits before testing. Compare tokenization, chunk boundaries,
  vector validity, labelled relevance, top-k overlap and score distributions
  by producer. Test for systematic preference for the query's own producer
  in combined Recall, including filtered and approximate search.
- Verify unchanged vector fingerprints, no duplicate work, interrupted
  switches, revoked access, expired claims, offline Recall, incompatible
  peers and duplicate delivery. Publish aggregate results and exact approved
  combinations without source text or vectors.
- Version and requalify affected rules when meaning changes. Withdraw a
  failing pairing without rewriting history. Preserve safe existing paths,
  report any loss of coverage and require explicit recovery where needed.

In the small Metal fixture, both query producers matched all 12 first
results against the mixed index. Top-five overlap with the GGUF baseline
was 59/60 for MLX and 60/60 for GGUF. This supports further qualification.
Legacy upgrades, full Recall, device exchange and hosted CUDA require
independent evidence.
