# Formal specification of the market's contracts

What `EffectorsEscrow` (`effectors-escrow/5`) and `EffectorsRegistry` (`effectors-registry/1`) guarantee, stated precisely enough for a machine to check, and the checks that prove it of the code as built.

Every statement below has a letter and a number. Each is proved by a check in this folder, named in the tables, or follows from proved statements by an argument given here. What is taken on trust is listed under [What the proof rests on](#what-the-proof-rests-on).

## How it is checked

The checks are Solidity programs run by [Halmos](https://github.com/a16z/halmos), which executes the contracts' bytecode on symbols instead of numbers. A check that passes holds for every value of every symbol: every task, key, caller, amount and moment, not a sample of them.

The proof is by induction, so it covers a market of any age:

1. A check sets the escrow's storage to **any** state the invariant **I** allows. It does not reach the state through calls.
2. It makes **one** call, with any arguments, from any caller, at any time.
3. If the call goes through, it asserts that **I** holds again and that the call did what this page says.

A new market satisfies **I** (it has no tasks: I0), every call keeps it, so every state a market can reach satisfies it.

The checks call the contracts through an ERC-1967 proxy, as a market does, and run the same bytecode the repository ships: the build of the `spec` profile gives, byte for byte, the code in `packages/protocol/src/evm/artifacts.ts`.

The options of the run are in `halmos.toml`, not on the command line, where they would outrank a check's own: the refund's liveness check needs more time than the rest.

```sh
python3.12 -m venv .halmos && .halmos/bin/pip install halmos==0.3.3   # once
PATH="$PWD/.halmos/bin:$PATH" npm run verify
PATH="$PWD/.halmos/bin:$PATH" python3 contracts/spec/mutate.py        # do the checks bite: about an hour
```

## Escrow

### Words

- A **task** is what `getTask` returns. It **exists** once posted: its `customer` is not zero.
- A **slot** is one key's place in one task, `getSlot(slotIdOf(task, key))`, in one of five states: **None**, **Claimed**, **Submitted**, **Rejected**, **Paid**.
- **Review is over** for a task when it is `closed` or the block time has reached `reviewDeadline`. Time does not go back and a close is not undone, so once over, review stays over.
- The escrow **holds** for a task:

  `held = reward × (slots − paid slots) − (refunded ? reward × (slots − payable_) : 0)`

  Under **I** this is exactly what it still owes for the task: one reward for each Submitted slot, and until the refund is taken, one for each slot that will not be paid.

### I. The invariant

Holds for every task at every moment (`invariant` in `EscrowModel.sol`).

| | |
|---|---|
| I0 | A task that was never posted holds nothing, and it has no slots. |
| I1 | A posted task has 1 to 5 slots, a reward above zero, and `claimDeadline ≤ submitDeadline < reviewDeadline ≤ MAX_TIME`. |
| I2 | `claimed` is the number of the task's slots that are not None; `submitted`, of those Submitted, Rejected or Paid; `payable_`, of those Submitted or Paid. |
| I3 | `claimed ≤ slots`. With I2: `payable_ ≤ submitted ≤ claimed ≤ slots ≤ 5`. |
| I4 | A task is refunded only after its review is over. |
| I5 | A slot in state None holds nothing. |
| I6 | A slot that is not None records the key it belongs to and its task. |
| I7 | A slot has a result hash exactly when it is Submitted, Rejected or Paid, and a rejection hash only when it is Rejected. |
| I8 | A slot is Paid only after its task's review is over. |

### T. Every call

For any call that goes through (`_afterAnyCall` in `EscrowModel.sol`, asserted by every check of `EscrowSteps.t.sol`).

| | |
|---|---|
| T1 | A posted task stays posted, and what the customer chose never changes: customer, category, slots, reward, the three deadlines, `minPaid`, protocol hash. |
| T2 | Nothing is given back: `claimed`, `submitted`, `closed` and `refunded` never go down. |
| T3 | A slot moves only None → Claimed → Submitted → Rejected or Paid. A slot that keeps its state keeps everything it holds. |
| T4 | A submitted result hash is never replaced. |
| T5 | A call changes no slot but the one of the key it names. |
| T6 | Once review is over the outcome is final: `claimed`, `submitted` and `payable_` stand, and a slot can only go from Submitted to Paid. Before that, nothing is paid and nothing refunded. |
| T7 | The escrow's USDC changes by exactly the change in `held`. |
| T8 | A key's `paidResults` goes up by one when a slot of that key becomes Paid, and never changes otherwise. |

A call also leaves the token and the owner as they were.

### What each call does, and when

A call goes through **only** under the conditions listed, and then does exactly what is listed and nothing else. Proved by `EscrowSteps.t.sol`, one check per call, named after it.

| | Call | Only when | Then |
|---|---|---|---|
| P | `postTask` | the caller is the customer, or the call carries the customer's EIP-3009 authorization (`check_postTask_signed`); the task does not exist; the parameters satisfy I1 and `now < claimDeadline` | the task is recorded as given with nothing taken; `reward × slots` moves from the customer to the escrow |
| C | `claimSlot` | the caller is the key; the task exists and is not closed; `now < claimDeadline`; `claimed < slots`; `paidResults[key] ≥ minPaid`; the key's slot is None | the slot is Claimed; `claimed` + 1 |
| S | `submitResult` | the caller is the key; the task is not closed; `now < submitDeadline`; the hash is not zero; the slot is Claimed | the slot is Submitted with that hash; `submitted` + 1, `payable_` + 1 |
| R | `rejectResult` | the caller is the customer; review is not over; the slot is Submitted | the slot is Rejected with that reason hash; `payable_` − 1 |
| X | `closeTask` | the caller is the customer; the task is not closed; `claimed` and `submitted` are the numbers the customer names; `now < validBefore`; `claimed = submitted` or `now ≥ submitDeadline` | the task is closed |
| F | `refund` | the caller is the customer; review is over; not refunded; `payable_ < slots`; the recipient is neither zero nor the escrow itself | the task is refunded; `reward × (slots − payable_)` moves from the escrow to the recipient |
| K | `collectPayout` | the caller is the key; review is over; the slot is Submitted; the recipient is neither zero nor the escrow itself | the slot is Paid; one `reward` moves from the escrow to the recipient; `paidResults[key]` + 1 |

### D. Tasks do not touch each other

| | | Check |
|---|---|---|
| D1 | A call about one task changes nothing in another: not the task, not a slot in it. It changes no key's `paidResults` but that of the key it pays. The two tasks may be in any state at all, allowed by **I** or not. | `EscrowFrame.t.sol`, one check per call |

### L. Nobody can be stopped

From any state **I** allows, whatever anyone else has done, these calls go through (`EscrowLiveness.t.sol`).

| | | Check |
|---|---|---|
| L1 | A customer who has the USDC and has approved it posts any task that satisfies P. | `check_postTask_goesThrough` |
| L2 | A key with the record asked for takes a free slot while claiming is open and the task is not closed. | `check_claimSlot_goesThrough` |
| L3 | A key that holds a Claimed slot submits its result before `submitDeadline`, unless the customer has closed the task. | `check_submitResult_goesThrough` |
| L4 | The customer rejects any Submitted result while review is open. | `check_rejectResult_goesThrough` |
| L5 | The customer closes a task nobody is in the middle of. | `check_closeTask_goesThrough` |
| L6 | Once review is over the customer takes the refund, if one is due, at any address but zero and the escrow's own. | `check_refund_goesThrough`, `check_refundIsHeld` |
| L7 | Once review is over a key collects for its Submitted result, at any address but zero and the escrow's own. | `check_collectPayout_goesThrough` |

L6 and L7 take it that the escrow has at least `held` USDC, which is the theorem below, and that USDC lets the transfer through (see [what the proof rests on](#what-the-proof-rests-on)).

The condition in L3 never bites a key at work: by X a customer can close before `submitDeadline` only when every claimed slot has its result, so a key that holds a Claimed slot can always submit until `submitDeadline`.

### A. The owner

| | | Check |
|---|---|---|
| A1 | Only the owner replaces the code, or offers or gives up ownership. Only the address ownership was offered to accepts it. | `EscrowAdmin.check_onlyOwner` |
| A2 | The owner's calls other than an upgrade change the ownership and nothing else: no task, no slot, no count, no USDC. | `EscrowAdmin.check_ownerCalls_touchNoTask` |
| A3 | A market is initialized once. Neither the proxy nor the code behind it can be initialized again by anyone. | `EscrowAdmin.check_initializedOnce` |

The owner can replace the code (`upgradeToAndCall`). Everything on this page is a statement about this code; new code can do anything, including move the USDC.

### Theorem: the escrow is solvent

**At every moment the escrow holds at least the sum of `held` over all tasks, and for each task `held` is exactly what is still owed for it.**

*Proof.* A new market has no tasks and the sum is zero. Take any call. By T7 the balance changes by the change in `held` of the task the call is about, whoever the recipient is: the escrow refuses to pay itself (F, K). By D1 no other task changes, so the sum changes by the same amount. By A2 the owner's calls change neither. There are no other calls that change state: the escrow's functions are the seven above, the owner's, `initialize` (A3) and views. The escrow never approves anyone to move its USDC, and a plain ERC-20 moves a holder's tokens only by the holder's call or approval. USDC sent to the escrow outside `postTask` only adds to the balance. So the inequality is kept. That `held` is what is owed follows from I2: `payable_` counts the Submitted and Paid slots, so `reward × (slots − paid)` less the refund of `reward × (slots − payable_)` leaves one reward per Submitted slot. ∎

It follows that:

- every payout and every refund that is due can be paid (L6, L7), in any order, whatever else happens in the market;
- a task never pays out more than it locked: `held ≥ 0` always, and it starts at `reward × slots`;
- each slot is paid at most once (T3: Paid is final) and a task is refunded at most once (T2, F);
- a result is paid or refunded, never both: the refund is for `slots − payable_` slots, payouts are for the Submitted ones, and by T6 neither number changes after review is over.

### M. The checks read the right records

The checks set and read the escrow's records directly in storage, which is how they can start from any state.

| | | Check |
|---|---|---|
| M1 | A task, a slot and a count are stored where the checks read them, field for field: what the checks decode is what `getTask`, `getSlot` and `paidResults` return. | `EscrowAdmin.check_recordsAreWhereTheChecksReadThem` |

## Registry

A server speaks only for itself (`RegistrySpec.t.sol`). Each check starts from any state around the calling server: it and another server registered or not, any flags.

| | | Check |
|---|---|---|
| G1 | `announce` goes through exactly when the URL is 1 to 200 bytes long, and then the registry gives that URL for the caller. | `check_announce_0`, `_1`, `_31`, `_32`, `_200`, `_201` |
| G2 | `withdraw` goes through exactly when the caller is registered, and then it is not. Its flags stay on record. | `check_withdraw` |
| G3 | `flagTask` goes through exactly when the caller is registered, and then its flag on that task is set with the reason and note given. | `check_flagTask` |
| G4 | `unflagTask` goes through exactly when the caller has a flag set on the task, and then that flag is gone. | `check_unflagTask` |
| G5 | None of these calls changes another server's URL or flag, the caller's flags on other tasks, the escrow address, the start block or the owner. | all of the above |
| G6 | Only the owner replaces the code or offers or gives up ownership. | `check_onlyOwner` |
| G7 | A registry is initialized once: its escrow and start block never change. | `check_initializedOnce` |

## What the proof rests on

Not proved here, and why each is reasonable or what it costs if it fails.

1. **Signatures.** The checks of the six signed calls call with an empty signature, so the caller is the key itself. With a signature the same code runs after `_authorize` has checked it, and `_authorize` only reads. `postTask` with an EIP-3009 authorization runs other code, and has a check of its own with any 65 bytes for a signature: whatever the token accepts, the task is recorded and paid for as P says. What is not proved: that a signature can be made only by the key's holder, that it binds every argument, and that it cannot be used on another market or twice. That is the business of EIP-712, OpenZeppelin's `SignatureChecker` and USDC, and is tested in `contracts/test/escrow.test.ts`.
2. **The token.** The checks use `TestUSDC`: a transfer moves exactly the amount, takes no fee, calls nobody back, and fails only for lack of balance or allowance. Circle's USDC behaves so, but Circle can freeze an address. L6 and L7 do not hold for a frozen recipient (the holder can name another), and nothing holds for the escrow's USDC if Circle freezes the escrow.
3. **The upgrade key.** See A.
4. **Hashes.** Task ids, slot ids and storage places are Keccak-256 hashes; two different inputs are taken never to give the same one.
5. **The other slots of a task, by number.** A check looks at two slots of a task one by one: the slot of the key the call names and the slot of any other key. All further slots are present as four counts. This is sound because of T5, which is proved for the other key: a call changes no slot but the named one, so the counts stand.
6. **Arithmetic the solver is slow at.** `reward × n` is checked for each `n` from 0 to 5 apart, which by I1 are all there are.
7. **URL lengths.** G1 is checked for the six lengths named, with any bytes, not for every length. The servers a registry check starts with have no URL, one of 23 bytes or one of 40, which are the two ways Solidity stores a string.
8. **The tools.** Solidity 0.8.39 compiles what the source says; Halmos 0.3.3 and its solvers (Yices, and Z3 for one check) model the EVM faithfully. The checks run on bytecode, so a compiler fault that changed behaviour would have to agree with this page to go unseen.
9. **Whether the checks can fail.** See [Faults the checks catch](#faults-the-checks-catch).

## Found while proving

None of these breaks a statement above. They are where the statements had to be made exact.

- **N1. USDC paid to the escrow's own address was lost: refused since `effectors-escrow/4`.** Up to `effectors-escrow/3`, `refund` and `collectPayout` took the escrow itself as the recipient. The slot was marked paid or the task refunded, the USDC stayed where it was, and no task owned it any more; only an upgrade could have moved it. The caller did this to their own money, by their own signature. Both calls now refuse it, and F, K, L6 and L7 say so. USDC sent to the escrow by a plain transfer is still nobody's.
- **N2. A key's count of paid results stops at 4,294,967,295.** `paidResults` is a `uint32`, and `collectPayout` adds one with a checked addition, so a key with that many paid results could not collect again. Reaching it takes four billion payouts to one key.
- **N3. The owner can give ownership up for good.** `renounceOwnership` is inherited from OpenZeppelin and open to the owner. After it nobody can upgrade the contracts.
- **N4. `closeTask` has no upper time limit of its own.** A customer may close after `reviewDeadline`, or after the refund. Review is already over then, so the call changes nothing that matters (T6).

## Faults the checks catch

A proof is only as good as its statements, so the checks were run against 44 copies of the contracts, each with one fault (`mutate.py`, which lists them). A fault counts as caught only when the check meant for it fails with a counterexample. All 44 are caught.

| Faults | | Caught by |
|---|---|---|
| 23 | the escrow allows what it must not: a second refund, a payout before review is over or twice the reward, a payout or refund to the escrow itself, a sixth slot, a call by anyone, a result replaced, `minPaid` ignored, a close on stale counts | `EscrowSteps` |
| 7 | the escrow refuses what it must allow: each call a second too early, the last slot never free, no refund of a single slot, no payout after a close | `EscrowLiveness`, each by the check of its call |
| 2 | a call reaches into another task or another key's slot | `EscrowFrame`, `EscrowSteps` (T5) |
| 2 | anyone upgrades; a market initialized twice | `EscrowAdmin` |
| 10 | the registry: an unregistered server flags or withdraws, a URL of 0 or 200 bytes, a flag half removed, a URL kept after withdrawing, a flag set or removed for someone else, anyone upgrades, initialized twice | `RegistrySpec` |

## Results

Run on 14 December 2026 with Halmos 0.3.3, Foundry 1.10.1 and Solidity 0.8.39, on the code committed with this page: `effectors-escrow/5` and `effectors-registry/1`.

| Checks | | Passed |
|---|---|---|
| `EscrowSteps` | I, T1 to T8, P, C, S, R, X, F, K | 8 of 8 |
| `EscrowFrame` | D1 | 7 of 7 |
| `EscrowLiveness` | L1 to L7 | 8 of 8 |
| `EscrowAdmin` | A1 to A3, M1 | 4 of 4 |
| `RegistrySpec` | G1 to G7 | 11 of 11 |

All 38 checks pass, with no path left unexplored, in about four minutes; all but `check_refund_goesThrough`, which takes about three minutes with Z3, take under half a minute each. All 44 faults are caught.
