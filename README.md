# BloodMoney

BloodMoney is a smart-contract platform for contracts written in Blood,
with BloodToken as its native asset. The repository includes a local executor,
WASM contracts, and a four-validator CometBFT testnet.

[Project website](https://lesliesrussell.github.io/bloodmoney/) · [Operator guide](site/operators.html) ·
[Release runbook](release/OPERATIONS.md)

The v0.1 macOS arm64 bundle passed a four-validator rehearsal on one host.
A separate-host run with outside operators is the next testnet milestone.

## Run

With Blood 0.0.23:

```sh
blood test
blood run < examples/oath.json
```

The example proposes an oath, rejects acceptance by the issuer, accepts and
redeems as the subject, rejects a replay of the redemption nonce, and rejects
a second redemption with a fresh nonce.

Build the WASI runner with a compatible `wasm-ld`:

```sh
blood build bloodmoney.main --dev --target wasm32-wasip1 -o /tmp/bloodmoney.wasm
```

Set `BLOOD_WASM_LD` to the linker path if Blood selects an older installed
version. Development builds were verified with LLD 22.

## Oath lifecycle

- The issuer proposes immutable terms, a subject account and an expiry.
- The authenticated subject accepts those exact terms by oath ID before expiry.
- The subject can redeem an active oath once before expiry.
- The issuer can withdraw a proposal before acceptance. Once the subject accepts,
  the issuer has no unilateral revocation power.

An issuer-only attestation would be a separate contract. A binding oath requires
the subject's explicit acceptance.

## Transaction boundary

The local runner accepts a JSON array on stdin, up to 1 MiB. Each entry has a
`signer`, `nonce`, timestamp `at`, and a `command`. Oath commands include
`Propose` (subject, claim, and expiry), `Accept`, `Redeem`, and `Revoke`.
The latter three take an oath ID. Account zero is reserved, and account
nonces and oath IDs start at zero. The runner rejects backward timestamps
and starts each batch with an empty in-memory ledger.

This runner and its examples treat signer IDs as trusted fixture inputs.
Use the [signed journal](#signed-local-chain) for authenticated local
execution or the [CometBFT testnet](#four-validator-cometbft-testnet) for
validator consensus.

## BloodToken and block execution

```sh
blood run < examples/bloodtoken.json
```

Use a JSON object with `genesis`, `gas_limit`, `transactions` and `accounts` to
execute a block from genesis and query final balances and nonces. Each genesis
allocation has an `account` and an `amount` in whole base units. Genesis fixes
total issuance, rejects duplicate or zero allocations, and checks supply for
overflow. A transfer uses `{"Transfer":{"to":2,"amount":25}}`, with the sender
taken from the authenticated transaction signer. Transfers conserve supply and
share the same per-account nonce as oath operations.

The block charges 15 gas units for transfer attempts, 10 for oath acceptance,
redemption or withdrawal, and 20 plus the claim byte count (capped at 4096) for
proposals. Operations that reach dispatch count toward the budget even when
they fail. A time regression or a command whose cost exceeds the remaining
budget receives a rejection without consuming gas. Deployed WASM calls also
have an execution fuel limit.

During transfer, the token module withdraws the sender's balance as a sealed
`linear BloodToken`, splits it into payment and change, and consumes both
values when crediting the accounts. Blood checks resource ownership during
execution. Nonces prevent transaction replay, and the ledger checks the
sender's balance before withdrawing. Contracts hold tokens in host-managed
vaults.

## BloodToken escrow

```sh
blood run < examples/escrow.json
```

Submit `OpenEscrow` with `payee`, `amount` and `deadline` to fund a vault from the
signer's balance. The receipt includes the escrow ID. Submit `ReleaseEscrow`
or `RefundEscrow` with that `id` as the original depositor. Before the deadline
the depositor can release only to the fixed payee. At or after the deadline the
depositor can refund only to their own account. Settlement consumes the vault
once. In the local fixture above, a failed settlement leaves the vault and
nonce intact. On fee-enabled chains, an admitted failure consumes the payer
nonce and leaves the vault intact.

Opening costs 25 gas units and settlement attempts cost 20. The block report's
`locked_supply` includes all funded vaults, and `total_supply` includes both
account balances and vault funds. Vault balances are held behind the ledger
boundary. The built-in escrow policy runs before the ledger moves any funds.

## Contract host context

Escrow declares `needs { bloodmoney.ContractContext }`. The ledger provides a
fresh context per call with the authenticated caller and the transaction's
canonical time. The service exposes those two reads. Escrow returns a payout
choice restricted to the stored payee or depositor. The ledger resolves that
choice against the current escrow ID, moves the funds and records settlement.
The package manifest grants the batch runner standard I/O.

The compiled-in escrow contract uses this Blood effect. The independently
deployed escrow ABI below passes a fixed call context across the WASM boundary.

## Replay an ordered block log

```sh
blood run bloodmoney.replay.main < examples/replay.json
```

The replay document contains `genesis`, `blocks` and the `accounts` to query at
the end. Each block specifies `timestamp`, `gas_limit` and an ordered
`transactions` array. A transaction specifies `signer`, `nonce` and `command`.
Contract execution takes its time from the block header.

Replay initializes state once, derives block heights from input order starting
at one, and resets the gas budget at each block boundary. Balances, nonces and
contract state carry across blocks. Equal timestamps are allowed. A block
whose timestamp is lower than its predecessor's rejects the replay before
output. The result includes each block's receipts and gas usage and the final
account balances and supply. The example opens an escrow in one block and
settles it in the next.

The log is a trusted input. The replay command reconstructs the ledger from
that history. Use `journal.mjs verify` to check signatures and compare rebuilt
checkpoints against a signed journal.

## Durable local journal

The journal requires Node.js 22.16 or newer with `node:sqlite` and a native
Blood checkpoint executable. It runs the candidate block against the previous
checkpoint and writes the block, receipts and new checkpoint in one SQLite
transaction. A rejected block leaves the journal unchanged. A committed block
can contain rejected transactions whose receipts are preserved for replay.

```sh
journal_dir=$(mktemp -d)
blood build bloodmoney.checkpoint.main -o "$journal_dir/checkpoint"
export BLOODMONEY_CHECKPOINT="$journal_dir/checkpoint"
node --input-type=module -e '
  import { readFileSync, writeFileSync } from "node:fs";
  const dir = process.argv[1];
  const example = JSON.parse(readFileSync("examples/replay.json", "utf8"));
  const files = {genesis: example.genesis, first: example.blocks[0],
    second: example.blocks[1], accounts: example.accounts};
  for (const [name, value] of Object.entries(files))
    writeFileSync(dir + "/" + name + ".json", JSON.stringify(value));
' "$journal_dir"
node tools/journal.mjs init "$journal_dir/chain.sqlite" "$journal_dir/genesis.json"
node tools/journal.mjs append "$journal_dir/chain.sqlite" 1 "$journal_dir/first.json"
node tools/journal.mjs append "$journal_dir/chain.sqlite" 2 "$journal_dir/second.json"
node tools/journal.mjs replay "$journal_dir/chain.sqlite" "$journal_dir/accounts.json"
node --test tools/journal.test.mjs
```

Use the same height and block JSON text to retry an append. This returns the
replay result through that height. Different block text at an occupied height
is a conflict. Committed heights are contiguous, starting at one. The host
passes through JSON number text so Blood receives the full precision of
64-bit account IDs and token amounts.

The database retains a full checkpoint per height for historical retries.
Opening an older journal backfills checkpoints and receipts from its saved
blocks in one transaction. Normal appends execute only the candidate block
and queries use the saved checkpoint and receipts. The checkpoint, candidate
block and query together must fit the checkpoint executor's 8 MiB input
limit. Keeping a full snapshot at each height increases storage use as the
ledger grows. The independent replay command remains available for auditing
a trusted log from genesis.

## Deploy a Blood escrow module

Build the independent Blood guest, the pinned Wasmi host library, and the two
native executors. Use the WASM linker setup from the earlier WASI build if the
default linker is too old.

```sh
demo_dir=$(mktemp -d)
cargo build --locked --manifest-path runtime/Cargo.toml --target-dir "$demo_dir/runtime"
case "$(uname -s)" in
  Darwin) export BLOODMONEY_GUEST_RUNTIME="$demo_dir/runtime/debug/libbloodmoney_runtime.dylib" ;;
  Linux) export BLOODMONEY_GUEST_RUNTIME="$demo_dir/runtime/debug/libbloodmoney_runtime.so" ;;
esac
(
  cd contracts/escrow
  BLOOD_CPU=-mno-simd128 blood build escrow_guest.settle --dev --emit cdylib \
    --target wasm32-unknown-unknown -o "$demo_dir/escrow.wasm"
)
export BLOODMONEY_ESCROW_WASM="$demo_dir/escrow.wasm"
blood build bloodmoney.checkpoint.main -o "$demo_dir/checkpoint"
blood build bloodmoney.replay.main -o "$demo_dir/replay"
export BLOODMONEY_CHECKPOINT="$demo_dir/checkpoint"
export BLOODMONEY_REPLAY="$demo_dir/replay"
node examples/deployed-escrow.mjs "$BLOODMONEY_ESCROW_WASM" | "$BLOODMONEY_REPLAY"
# Run the deployment through SQLite and compare it with replay. Requires wasm-tools.
node --test tools/contracts.test.mjs tools/journal.test.mjs
```

`DeployEscrow` takes a lowercase hex WASM module and returns a contract ID.
`FundContract` takes that ID, a payee, an amount and a deadline, then returns a
vault ID in the receipt's `escrow` field. `CallContract` takes that vault ID
and an action of 1 for release or 2 for refund. The guest exports
`bloodmoney_settle_v1` with (caller, block time, depositor, deadline, action)
and returns 0 to reject, 1 to pay the stored payee or 2 to refund the depositor.

The native runtime accepts modules up to 64 KiB and rejects all imports,
start functions, floating-point instructions and incompatible entry signatures.
Each call uses a fresh instance with at most 2 MiB of linear memory and
10,000 Wasmi fuel units. The block charges 10,000 gas units per admitted call.
Deployment costs 100 plus the hex byte count and funding costs 25. A rejection,
trap or invalid result leaves the vault intact. On a fee-enabled chain, an
admitted call still pays for execution and consumes the caller nonce. A successful call consumes
the selected vault and commits its terminal state and payout together. A
missing runtime aborts execution before the journal commits the block.

This ABI supports deployed escrow policies with host-managed vault state.
The generic ABI below adds contract-owned storage. The runtime library path
is node configuration.

## Signed local chain

This release uses BloodMoney signing domains, block identifiers, and WASM
symbols. Start a fresh signed journal or testnet and recompile guest modules
built for the earlier project name. Wallet keys can be reused with newly
signed envelopes.

Build the native checkpoint executor first, as shown above. Create a fresh
journal in signed mode. Genesis defines the initial account-to-key registry,
and every verifier must use the same document. The wallet uses Ed25519 from
Node.js and writes its local development private key to a new file with mode
`0600`. An allocation of `"0"` registers a key without issuing tokens.

```sh
wallet_dir=$(mktemp -d)
alice=$(node tools/wallet.mjs keygen "$wallet_dir/alice.pem")
bob=$(node tools/wallet.mjs keygen "$wallet_dir/bob.pem")
cat > "$wallet_dir/genesis.json" <<EOF_GENESIS
{"chain_id":"local-demo","accounts":[
  {"account":"1","amount":"100","public_key":"$alice"},
  {"account":"2","amount":"0","public_key":"$bob"}
]}
EOF_GENESIS
cat > "$wallet_dir/transfer.json" <<'EOF_TRANSFER'
{"Transfer":{"to":2,"amount":25}}
EOF_TRANSFER
node tools/wallet.mjs sign "$wallet_dir/genesis.json" "$wallet_dir/alice.pem" \
  1 0 15 "$wallet_dir/transfer.json" > "$wallet_dir/tx.json"
node --input-type=module -e '
  import {readFileSync} from "node:fs";
  const tx = JSON.parse(readFileSync(process.argv[1], "utf8"));
  console.log(JSON.stringify({timestamp:"100",gas_limit:"100",transactions:[tx]}));
' "$wallet_dir/tx.json" > "$wallet_dir/block.json"
echo '[1,2]' > "$wallet_dir/accounts.json"
node tools/journal.mjs init-signed "$wallet_dir/chain.db" "$wallet_dir/genesis.json"
node tools/journal.mjs append "$wallet_dir/chain.db" 1 "$wallet_dir/block.json" "$wallet_dir/accounts.json"
node tools/journal.mjs verify "$wallet_dir/chain.db" "$wallet_dir/genesis.json" "$wallet_dir/accounts.json"
node --test tools/signed.test.mjs
```

The v1 signature covers a UTF-8 JSON array of strings containing the domain
tag `bloodmoney-transaction-v1`, the SHA-256 digest of the signed genesis JSON
text (with surrounding whitespace trimmed), the account ID, nonce, transaction
gas limit, and base64url-encoded command bytes. Envelope integers are
canonical decimal strings. Command fields retain their original JSON number
text. The journal verifies signatures against genesis keys and account
registrations committed in earlier blocks. It passes the authenticated caller
to Blood.

An invalid envelope rejects the whole candidate block. Blood handles stale
nonces and insufficient transaction gas as individual rejections. The journal
stores the original signed envelopes, and `verify` rechecks signatures and
rebuilds every checkpoint from the supplied genesis. The local block producer
sets ordering, timestamps, and block gas limits. See
[on-chain registration](#register-and-fund-a-new-testnet-wallet).

## Generic contracts and token vesting

Reuse the native host and executor build from the deployment example. Build
the vesting guest separately, with the same compatible WASM linker.

```sh
(
  cd contracts/vesting
  BLOOD_CPU=-mno-simd128 blood build vesting_guest.call --dev --emit cdylib \
    --target wasm32-unknown-unknown -o "$demo_dir/vesting.wasm"
)
export BLOODMONEY_VESTING_WASM="$demo_dir/vesting.wasm"
node examples/vesting.mjs "$BLOODMONEY_VESTING_WASM" | "$BLOODMONEY_REPLAY"
node --test tools/programs.test.mjs
```

`Deploy` takes lowercase hex WASM and returns a generic contract ID. Those IDs
are scoped to `Call`. The earlier escrow commands retain their own IDs.
`Call` takes an `id`, an application-defined `selector`, up to 16 unsigned
64-bit input words, and an `attached` BloodToken amount. A call can access only
its own eight persistent 64-bit storage slots and token vault. Each invocation
has fresh WASM memory.

The guest exports `bloodmoney_call_v1` with signature
`(caller: u64, deployer: u64, now: u64, attached: u64, available: u64, selector: u32) -> u32`.
The host passes the vault balance plus attached funds as `available`. Returning
1 commits the operation. Returning 0 rejects it. The runtime accepts the
following imports from `env` and charges them against the same 10,000-unit
fuel budget as WASM execution.

| Import | Signature | Fuel |
| --- | --- | ---: |
| `bloodmoney_input_v1` | `(index: u32) -> u64` | 10 |
| `bloodmoney_load_v1` | `(slot: u32) -> u64` | 25 |
| `bloodmoney_store_v1` | `(slot: u32, value: u64) -> ()` | 50 |
| `bloodmoney_pay_v1` | `(recipient: u64, amount: u64) -> ()` | 100 |

The host stages storage and at most one payout. Out-of-range accesses or
payouts exceeding the available amount trap. Attachment, payout, storage,
and nonce commit together on success. A rejected or trapped call discards
them. Generic deployment costs 100 gas plus the hex length, and an admitted
call costs 10,000 block gas.

The vesting example uses selector 1 for the deployer to fund a beneficiary
and unlock timestamp, then selector 2 for the beneficiary to claim. An
early claim fails and a claim at the unlock timestamp succeeds. The
integration test runs the same sequence through a signed journal and replay
from genesis.

## Two-node local devnet

Use the signed-chain example's genesis and signed transaction files, and set
`BLOODMONEY_CHECKPOINT` to the current native executor. Start the producer and
verifier in separate terminals with the same genesis file and different
SQLite paths. Both servers listen on IPv4 loopback.

```sh
node tools/devnet.mjs producer "$wallet_dir/producer.db" "$wallet_dir/genesis.json" 8080
node tools/devnet.mjs verifier "$wallet_dir/verifier.db" "$wallet_dir/genesis.json" 8081 http://127.0.0.1:8080
```

Submit a signed envelope, then sync the verifier and query both nodes.

```sh
curl -sS --json @"$wallet_dir/tx.json" http://127.0.0.1:8080/transactions
curl -sS -X POST http://127.0.0.1:8081/sync
curl -sS http://127.0.0.1:8080/head
curl -sS http://127.0.0.1:8081/head
curl -sS http://127.0.0.1:8081/accounts/2
```

The transaction response includes a transaction ID. Both nodes serve
`GET /receipts/<id>`, `GET /blocks/<height>`, `GET /head` and
`GET /accounts/<id>` and `GET /registrations/<id>`. The producer creates one
block per authenticated single or batch submission with a 200,000-gas limit. Resubmitting an identical
envelope returns its original receipt, including a rejection. To retry a
contract call whose rejected execution left the nonce available, sign a
fresh envelope with a different permitted gas limit.

Blocks carry their parent identifier and SHA-256 commitments to state and
receipts. The verifier starts from its own
genesis, checks signatures and parent links, executes each block locally,
and checks the commitments before writing the block. After restarting,
`POST /sync` resumes from the saved height. Run both nodes with the same
executor rules and runtime version.

The producer determines block order and timestamps. The verifier uses a
configured loopback producer URL and checks execution of the history that
producer serves. This devnet has one producer and no consensus protocol.

With the vesting build environment from above, run the end-to-end HTTP demo
and its restart and modified-block checks with:

```sh
node --test tools/devnet.test.mjs
```

### Block protocol v2

Fresh devnet journals use v2. Submit a JSON array of signed envelopes to
`POST /transactions/batch`. It forms one ordered block with 1–32 transactions,
up to 256 KiB of block body and 200,000 block gas. The response returns the
block height, block hash, and ordered transaction IDs. Each receipt response
includes the transaction's zero-based `index` into `execution.receipts`.
`POST /transactions` still produces a single-transaction block. An invalid
signature, duplicate envelope or already committed envelope rejects the
whole batch. Signed transactions that fail during execution produce
individual receipts in order.

The block hash commits to the genesis digest, height, parent hash, timestamp,
gas limit, ordered transaction IDs, state commitment, and receipt commitment.
State is projected from the logical ledger, including account balances,
vaults, nonces, account registrations, oaths, and deployed code and storage.
Account, vault, nonce, and registration entries are ordered by numeric key. Ordered records retain their positions.
Integer values are read losslessly, and the commitment uses a versioned,
tagged JSON encoding with sorted object keys. SQLite layout, JSON whitespace,
and map insertion order do not determine the commitment.

Validators can call `preview(proposal)` to execute a proposed block and
compute commitments without persisting it. The verifier's `import(block)`
re-executes it, checks the commitments, and atomically records the block,
receipts, and checkpoint. Both paths reject proposals for a different tip or
protocol version. Existing v1 journals preserve their block hashes and stay
on v1. Use fresh databases for v2.

Protocol v2 defines deterministic block execution and commitments. The local
producer still supplies block ordering and timestamps.

## Four-validator CometBFT testnet

The ABCI adapter in `consensus/` runs separately from each local CometBFT
validator. It checks signed envelopes, uses the consensus height and time to
preview proposals, returns per-transaction results and BloodMoney's state
commitment from `FinalizeBlock`, and writes the block and checkpoint on
`Commit`. Each validator keeps its own SQLite state and consensus data.

Build or locate CometBFT 0.38.17 and build the adapter. Reuse the checkpoint
executor, guest runtime, and compiled vesting contract from the earlier
examples.

```sh
consensus_dir=$(mktemp -d)
GOBIN="$consensus_dir" go install github.com/cometbft/cometbft/cmd/cometbft@v0.38.17
(cd consensus && go build -mod=readonly -o "$consensus_dir/bloodmoney-abci" .)
export BLOODMONEY_COMETBFT="$consensus_dir/cometbft"
export BLOODMONEY_ABCI="$consensus_dir/bloodmoney-abci"
# Set BLOODMONEY_CHECKPOINT, BLOODMONEY_GUEST_RUNTIME, and BLOODMONEY_VESTING_WASM
# to the executables, library, and WASM built above.
node --test consensus/testnet.test.mjs
```

The test starts four validators on temporary loopback ports with a common
genesis and four independent databases. It registers and funds a wallet
created after startup. That wallet submits a signed transfer, deploys and
funds a vesting contract, and the test stops one validator before the claim. The
remaining three finalize a fee-paying early-claim failure and a successful
claim after unlock. The test also checks mempool rejection of an underfunded
submission. The test restarts the fourth validator and checks that all four agree
on the finalized application hash, claim receipt, balances, and account
nonces. It stops all validator and adapter processes when finished.

For a manually configured validator, start the adapter with
`bloodmoney-abci -listen 127.0.0.1:26658 -db app.db -genesis bloodmoney-genesis.json`
from the repository root. Set the validator's `proxy_app` to that local ABCI
address. The CometBFT genesis must use initial height 1, the same `chain_id`
as the signed BloodMoney genesis, and an `app_state.bloodmoney_chain` field equal
to the SHA-256 digest of the trimmed BloodMoney genesis document. Use a
separate application database for each validator.

Signed transaction envelopes are submitted as transaction bytes through
CometBFT RPC. Current committed state is available through ABCI query paths
`/head`, `/account/<id>`, `/registration/<id>`, and `/receipt/<transaction-id>`. The adapter starts
a local executor process for each request and supports catch-up by block
replay. See the [operator runbook](release/OPERATIONS.md) for both the loopback
rehearsal and the planned separate-host deployment.

## Register and fund a new testnet wallet

A wallet can join a running chain through `RegisterAccount`. The new wallet
signs a proof of possession, and an existing account signs the transaction as
sponsor. The key binding and optional funding commit together. Funding comes
from the sponsor's balance and preserves the total BloodToken supply. Use an
unused nonzero numeric account ID and register it before sending funds to it.

```sh
# Run by the new wallet. Account 1 is the sponsor and 42 is the requested ID.
node tools/wallet.mjs keygen new-wallet.pem
node tools/wallet.mjs registration genesis.json new-wallet.pem 1 42 25 > registration.json

# Run by the faucet operator. Replace 0 with the sponsor's next nonce.
node tools/faucet.mjs genesis.json sponsor.pem 1 0 registration.json > registration-tx.json
```

Submit `registration-tx.json` like any signed envelope, either to the local
devnet's `POST /transactions` or as transaction bytes through CometBFT RPC.
After the registration receipt finalizes, the wallet can use `wallet sign`
with its new account ID and nonce 0. The verifier can look up the binding via
`GET /registrations/42` on the local devnet or the ABCI query path
`/registration/42` on the consensus testnet.

The faucet is an operator CLI that signs grants of 1–100 base units. Any
existing account can sponsor registration directly with `wallet sign`, using
the registration command and a gas limit of at least 100. No private key
needs to be shared between the sponsor and the new wallet.

The proof signs the UTF-8 JSON array
`["bloodmoney-registration-v1", chain, sponsor, account, public_key, amount]`.
The chain field is the signed genesis digest, IDs and amounts are decimal
strings, and the public key and proof use unpadded base64url. The signed
execution boundary verifies the proof and the sponsor's transaction signature.
The checkpoint includes successful account registrations, ordered by account
ID in the state commitment. New keys become available to authenticate
transactions in the block following registration. Registration cannot
overwrite a key or claim a previously funded unregistered account.

Run `node --test consensus/testnet.test.mjs` with the testnet environment above
to generate a wallet after all four validators start, register and fund it
through the faucet, and deploy a vesting contract with the new key. The test
also checks the key binding and payout on the validator that catches up after
downtime.

## BloodToken transaction fees

Enable fees in a fresh signed genesis by adding a fee policy:

```json
"fees": {"treasury":"3","gas_price":"1"}
```

The treasury must be a registered genesis account. The gas price is a
positive decimal string in BloodToken base units per gas unit. Genesis binds
the policy to the chain. A transaction's signed gas limit caps what it can
authorize at that price, and the actual charge uses the command's fixed
scheduled gas cost. For example, a transfer costs 15 gas, so the policy above
charges 15 base units for it.

The executor checks the signed gas limit, remaining block budget, sender
nonce, and funds before charging. A candidate that fails these checks pays
nothing and keeps its nonce. CometBFT also rejects an envelope at mempool
admission if it cannot pay or its nonce differs from the account's current
committed nonce. Wait for an account's preceding transaction to commit before
submitting its next nonce on a fee-enabled chain.

Every admitted transaction transfers its fee to the treasury and consumes its
nonce, including a rejected or trapped contract call. The command's storage
and token movements still roll back on failure. The receipt reports the fee
separately from the command result. The treasury is a regular account, so
when it pays a fee, the payment returns to the same account. Total token
supply is conserved.

Run the [four-validator test](#four-validator-cometbft-testnet) to verify a
successful transfer, rejection of an underfunded submission, and a vesting
revert that pays a fee while leaving its vault intact. The test checks the
treasury, receipts, balances, nonces, and application hash after a validator
restarts.

## Private testnet release bundle

Build a native v0.1.0 archive and its SHA-256 checksum:

```sh
sh release/build.sh
```

The builder targets the current platform. It pins CometBFT to 0.38.17 and
uses the locked Rust runtime. Set `BLOODMONEY_COMETBFT` to a local executable
of that version to reuse an existing build. Set `BLOOD_WASM_LD` if the
compiler needs an explicit WASM linker.

The [operator runbook](release/OPERATIONS.md) covers archive verification,
initialization from a shared genesis, validator supervision, status and
receipt queries, wallet onboarding, and restart recovery. Initialize the
network once with the chosen operators' hostnames. The initializer writes
shared public genesis files and separate private validator homes outside
the release bundle.

To rehearse the exact packaged binaries, extract the archive and run:

```sh
BLOODMONEY_RELEASE_DIR=/path/to/extracted/bloodmoney-v0.1.0-darwin-arm64 \
  node --test consensus/testnet.test.mjs
```

## Project website

The static BloodMoney site lives in `site/`. Open `site/index.html` for a
local preview. To deploy, push to the GitHub repository's default branch and
select **GitHub Actions** in **Settings → Pages → Build and deployment**.
The Pages workflow uploads only `site/`. You can also run it manually from
the Actions tab.
