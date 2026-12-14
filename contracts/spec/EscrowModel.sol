// SPDX-License-Identifier: 0BSD
pragma solidity ^0.8.24;

import {EffectorsEscrow} from "../src/EffectorsEscrow.sol";
import {TestUSDC} from "../src/testing/TestUSDC.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {vm, svm} from "./Cheats.sol";
import {isEq, isLt, isLe, isZero, nonZero, implies, asWord} from "./Logic.sol";

// The slots of one task that a check looks at one by one: the slot of the key
// the call names, and the slot of any other key. The slots of all further
// keys are known by their numbers only (`World.rest`). No call changes the
// slot of a key it does not name (T5), so those numbers stand through a call.
uint256 constant KEYS = 2;

uint256 constant NONE = 0;
uint256 constant CLAIMED = 1;
uint256 constant SUBMITTED = 2;
uint256 constant REJECTED = 3;
uint256 constant PAID = 4;

uint256 constant MAX_TIME = 253402300799;

// Where the escrow keeps its records: `forge inspect EffectorsEscrow storage-layout`.
uint256 constant TASKS_SLOT = 1;
uint256 constant SLOTS_SLOT = 2;
uint256 constant PAID_RESULTS_SLOT = 3;
bytes32 constant OWNER_SLOT = 0x9016d09d72d40fdae2fd8ceac6b6234c7706214fd39c1cd1e609a0528c199300;
bytes32 constant PENDING_OWNER_SLOT = 0x237e158222e3e6968b72b9db0d8043aacf074ad9f650f0d1606b4d82ee432c00;

// Where each field of a task sits in its first storage word.
uint256 constant CLAIMED_SHIFT = 176;
uint256 constant SUBMITTED_SHIFT = 184;
uint256 constant PAYABLE_SHIFT = 192;
uint256 constant CLOSED_SHIFT = 200;
uint256 constant REFUNDED_SHIFT = 208;

/// A task as the contract stores it, field by field.
struct TaskView {
    uint256 customer;
    uint256 category;
    uint256 slots;
    uint256 claimed;
    uint256 submitted;
    uint256 payable_;
    uint256 closed;
    uint256 refunded;
    uint256 minPaid;
    uint256 reward;
    uint256 claimBy;
    uint256 submitBy;
    uint256 reviewBy;
    uint256 protocolHash;
    // The bits of the task's storage words that hold no field.
    uint256 unused;
}

/// Everything a check knows about the market: one task, two keys and their
/// slots in it, the slots of all further keys by number, and what surrounds
/// them.
struct World {
    bytes32 id;
    // Two different keys. The call under check names the first.
    address[KEYS] who;
    // Any key but the first.
    address other;
    address caller;
    uint256 time;
    // The four storage words of the task.
    uint256[4] task;
    // The four storage words of each key's slot in the task.
    uint256[4][KEYS] slot;
    // Among the slots of all further keys in the task: how many are taken,
    // have a result, have a result that was not rejected, are paid.
    uint256[4] rest;
    // Paid results of the first key and of the other key.
    uint256 paid;
    uint256 paidOther;
    // USDC the escrow holds.
    uint256 balance;
}

function decode(uint256[4] memory w) pure returns (TaskView memory v) {
    uint256 a = w[0];
    v.customer = a & type(uint160).max;
    v.category = (a >> 160) & 0xff;
    v.slots = (a >> 168) & 0xff;
    v.claimed = (a >> CLAIMED_SHIFT) & 0xff;
    v.submitted = (a >> SUBMITTED_SHIFT) & 0xff;
    v.payable_ = (a >> PAYABLE_SHIFT) & 0xff;
    v.closed = (a >> CLOSED_SHIFT) & 0xff;
    v.refunded = (a >> REFUNDED_SHIFT) & 0xff;
    v.minPaid = (a >> 216) & 0xffff;
    v.reward = w[1] & type(uint128).max;
    v.claimBy = (w[1] >> 128) & type(uint64).max;
    v.submitBy = w[1] >> 192;
    v.reviewBy = w[2] & type(uint64).max;
    v.protocolHash = w[3];
    v.unused = (a >> 232) | (w[2] >> 64);
}

function stateOf(uint256[4] memory s) pure returns (uint256) {
    return (s[0] >> 160) & 0xff;
}

function sameWords(uint256[4] memory a, uint256[4] memory b) pure returns (uint256) {
    return isEq(a[0], b[0]) & isEq(a[1], b[1]) & isEq(a[2], b[2]) & isEq(a[3], b[3]);
}

function allZero(uint256[4] memory a) pure returns (uint256) {
    return isZero(a[0] | a[1] | a[2] | a[3]);
}

/// Review of the task is over at `time`: the customer closed it or the review
/// deadline has come.
function reviewOver(TaskView memory t, uint256 time) pure returns (uint256) {
    return nonZero(t.closed) | isLe(t.reviewBy, time);
}

/// I: what holds for every task at every moment. SPEC.md states it in words.
function invariant(World memory w) pure returns (uint256) {
    TaskView memory t = decode(w.task);
    uint256 exists = nonZero(t.customer);
    uint256 over = reviewOver(t, w.time);

    uint256 claimed = w.rest[0];
    uint256 submitted = w.rest[1];
    uint256 payable_ = w.rest[2];
    // The further slots are slots too: I7 and I8 in numbers.
    uint256 slotsHold = isLe(w.rest[3], payable_) & isLe(payable_, submitted) & isLe(submitted, claimed)
        & isLe(claimed, 5) & implies(nonZero(w.rest[3]), over);
    uint256 slotsEmpty = isZero(w.rest[0] | w.rest[1] | w.rest[2] | w.rest[3]);
    unchecked {
        for (uint256 i = 0; i < KEYS; i++) {
            uint256[4] memory s = w.slot[i];
            uint256 state = stateOf(s);
            claimed += isLe(CLAIMED, state);
            submitted += isLe(SUBMITTED, state);
            payable_ += isEq(state, SUBMITTED) | isEq(state, PAID);
            slotsEmpty &= allZero(s);
            slotsHold &=
                // I5: a slot is in one of the five states, and an empty slot holds nothing.
                isLe(state, PAID) & isZero(s[0] >> 168) & implies(isEq(state, NONE), allZero(s))
                // I6: a taken slot names its key and its task.
                & implies(nonZero(state), isEq(s[0] & type(uint160).max, asWord(w.who[i])) & isEq(s[1], uint256(w.id)))
                // I7: a slot has a result exactly when one was submitted, and a
                // rejection only when it was rejected.
                & isEq(isLe(SUBMITTED, state), nonZero(s[2])) & implies(isZero(isEq(state, REJECTED)), isZero(s[3]))
                // I8: a slot is paid only after review is over.
                & implies(isEq(state, PAID), over);
        }
    }

    // I1: the task's parameters are the ones postTask accepts.
    uint256 params = isZero(t.unused) & isLe(t.closed, 1) & isLe(t.refunded, 1) & isLe(1, t.slots) & isLe(t.slots, 5)
        & nonZero(t.reward) & isLe(t.claimBy, t.submitBy) & isLt(t.submitBy, t.reviewBy) & isLe(t.reviewBy, MAX_TIME);
    // I2: the task's counters are the numbers of its slots in each state.
    uint256 counts = isEq(t.claimed, claimed) & isEq(t.submitted, submitted) & isEq(t.payable_, payable_)
    // I3: no more slots are taken than the task has.
    & isLe(t.claimed, t.slots);
    // I4: a task is refunded only after review is over.
    uint256 refundedLate = implies(nonZero(t.refunded), over);

    // I0: a task that was never posted holds nothing, and neither do its slots.
    return (exists & params & counts & refundedLate & slotsHold) | (isZero(exists) & allZero(w.task) & slotsEmpty);
}

/// What the escrow holds for the task: the reward of every slot, less the
/// slots already paid and less the refund once taken. Under the invariant it
/// is also what the escrow still owes for the task: the reward of every
/// result that awaits payment and, until refunded, of every slot that will
/// not be paid.
function held(World memory w) pure returns (uint256) {
    TaskView memory t = decode(w.task);
    unchecked {
        uint256 paid = w.rest[3];
        for (uint256 i = 0; i < KEYS; i++) {
            paid += isEq(stateOf(w.slot[i]), PAID);
        }
        return times(t.reward, (t.slots - paid) - (0 - nonZero(t.refunded) & (t.slots - t.payable_)));
    }
}

/// `amount` times `count`, for a count of 0 to 5, as a sum: the solver is
/// slow at multiplying.
function times(uint256 amount, uint256 count) pure returns (uint256 sum) {
    unchecked {
        for (uint256 j = 0; j < 5; j++) {
            sum += (0 - isLt(j, count)) & amount;
        }
    }
}

/// A market of one escrow and one token, whose state the checks set as they
/// please.
abstract contract EscrowModel {
    address constant OWNER = address(0xA11CE);

    EffectorsEscrow escrow;
    EffectorsEscrow implementation;
    TestUSDC usdc;

    function setUp() public {
        usdc = new TestUSDC();
        implementation = new EffectorsEscrow();
        escrow = EffectorsEscrow(
            address(
                new ERC1967Proxy(
                    address(implementation),
                    abi.encodeCall(EffectorsEscrow.initialize, (OWNER, IERC20(address(usdc))))
                )
            )
        );
    }

    // --- where the records are

    function _taskKey(bytes32 id) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(id, TASKS_SLOT)));
    }

    function _slotKey(bytes32 id, address who) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(keccak256(abi.encode(id, who)), SLOTS_SLOT)));
    }

    function _paidKey(address who) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(who, PAID_RESULTS_SLOT)));
    }

    function _write(uint256 key, uint256[4] memory words) internal {
        unchecked {
            for (uint256 j = 0; j < 4; j++) {
                vm.store(address(escrow), bytes32(key + j), bytes32(words[j]));
            }
        }
    }

    function _read(uint256 key) internal view returns (uint256[4] memory words) {
        unchecked {
            for (uint256 j = 0; j < 4; j++) {
                words[j] = uint256(vm.load(address(escrow), bytes32(key + j)));
            }
        }
    }

    function _anyWords() internal returns (uint256[4] memory words) {
        for (uint256 j = 0; j < 4; j++) {
            words[j] = svm.createUint256("word");
        }
    }

    // --- states

    /// Any state of the market the invariant allows, seen from the task `id`.
    function _world(bytes32 id) internal returns (World memory w) {
        w.id = id;
        uint256 different = 1;
        for (uint256 i = 0; i < KEYS; i++) {
            w.who[i] = svm.createAddress("who");
            for (uint256 j = 0; j < i; j++) {
                different &= isZero(isEq(asWord(w.who[i]), asWord(w.who[j])));
            }
        }
        w.other = svm.createAddress("other");
        different &= isZero(isEq(asWord(w.other), asWord(w.who[0])));
        vm.assume(different == 1);

        w.caller = svm.createAddress("caller");
        w.time = svm.createUint256("time");
        vm.warp(w.time);

        w.task = _anyWords();
        _write(_taskKey(id), w.task);
        for (uint256 i = KEYS; i > 0; i--) {
            w.slot[i - 1] = _anyWords();
            _write(_slotKey(id, w.who[i - 1]), w.slot[i - 1]);
        }
        for (uint256 j = 0; j < 4; j++) {
            w.rest[j] = svm.createUint256("rest");
        }
        vm.assume(invariant(w) == 1);

        w.paid = svm.createUint256("paid");
        w.paidOther = svm.createUint256("paidOther");
        vm.assume(w.paid <= type(uint32).max);
        vm.assume(w.paidOther <= type(uint32).max);
        vm.store(address(escrow), bytes32(_paidKey(w.who[0])), bytes32(w.paid));
        vm.store(address(escrow), bytes32(_paidKey(w.other)), bytes32(w.paidOther));

        w.balance = svm.createUint256("balance");
        usdc.mint(address(escrow), w.balance);
    }

    /// The same view of the market as it is now.
    function _now(World memory w) internal view returns (World memory p) {
        p.id = w.id;
        p.who = w.who;
        p.other = w.other;
        p.caller = w.caller;
        p.time = w.time;
        p.rest = w.rest;
        p.task = _read(_taskKey(w.id));
        for (uint256 i = 0; i < KEYS; i++) {
            p.slot[i] = _read(_slotKey(w.id, w.who[i]));
        }
        p.paid = uint256(vm.load(address(escrow), bytes32(_paidKey(w.who[0]))));
        p.paidOther = uint256(vm.load(address(escrow), bytes32(_paidKey(w.other))));
        p.balance = usdc.balanceOf(address(escrow));
    }

    /// What every successful call must leave true, whatever it was: the
    /// invariant and the rules T1 to T8 of SPEC.md. Returns the state after.
    function _afterAnyCall(World memory w) internal view returns (World memory p) {
        p = _now(w);
        TaskView memory a = decode(w.task);
        TaskView memory b = decode(p.task);
        uint256 existed = nonZero(a.customer);
        uint256 wasOver = existed & reviewOver(a, w.time);

        // I: the invariant holds again.
        assert(invariant(p) == 1);

        // T1: a posted task stays, and what the customer chose never changes.
        assert(
            implies(
                existed,
                isEq(a.customer, b.customer) & isEq(a.category, b.category) & isEq(a.slots, b.slots)
                    & isEq(a.minPaid, b.minPaid) & isEq(a.reward, b.reward) & isEq(a.claimBy, b.claimBy)
                    & isEq(a.submitBy, b.submitBy) & isEq(a.reviewBy, b.reviewBy) & isEq(a.protocolHash, b.protocolHash)
            ) == 1
        );

        // T2: nothing is given back: slots taken, results submitted, a close, a refund.
        assert(
            (isLe(a.claimed, b.claimed) & isLe(a.submitted, b.submitted) & isLe(a.closed, b.closed)
                    & isLe(a.refunded, b.refunded)) == 1
        );

        // T3: a slot moves only along None > Claimed > Submitted > Rejected or
        // Paid, and a slot that keeps its state keeps everything.
        uint256 from = stateOf(w.slot[0]);
        uint256 to = stateOf(p.slot[0]);
        uint256 paidNow = isEq(from, SUBMITTED) & isEq(to, PAID);
        assert(
            (sameWords(w.slot[0], p.slot[0]) | (isEq(from, NONE) & isEq(to, CLAIMED))
                    | (isEq(from, CLAIMED) & isEq(to, SUBMITTED)) | (isEq(from, SUBMITTED) & isEq(to, REJECTED)) | paidNow)
                == 1
        );
        // T4: a submitted result is never replaced.
        assert(implies(nonZero(w.slot[0][2]), isEq(w.slot[0][2], p.slot[0][2])) == 1);
        // T5: a call changes no slot but the one of the key it names.
        for (uint256 i = 1; i < KEYS; i++) {
            assert(sameWords(w.slot[i], p.slot[i]) == 1);
        }

        // T6: once review is over the outcome is final: the counters stand,
        // and a slot can only go from Submitted to Paid. Before that, nothing
        // is paid and nothing refunded.
        assert(
            implies(
                wasOver,
                isEq(a.claimed, b.claimed) & isEq(a.submitted, b.submitted) & isEq(a.payable_, b.payable_)
                    & (sameWords(w.slot[0], p.slot[0]) | paidNow)
            ) == 1
        );
        assert(implies(existed & isZero(wasOver), isZero(paidNow) & isEq(a.refunded, b.refunded)) == 1);

        // T7: the escrow's USDC changes by exactly what it holds for the task.
        unchecked {
            assert(p.balance + held(w) == w.balance + held(p));
        }

        // T8: a key's count of paid results goes up by one when it is paid,
        // and never otherwise.
        unchecked {
            assert(p.paid == w.paid + paidNow);
        }
        assert(p.paidOther == w.paidOther);

        // The token and the owner are untouched.
        assert(address(escrow.token()) == address(usdc));
        assert(escrow.owner() == OWNER);
    }

    // --- calls

    function _anyParams() internal returns (EffectorsEscrow.TaskParams memory p) {
        p.salt = svm.createBytes32("salt");
        p.protocolHash = svm.createBytes32("protocolHash");
        p.category = uint8(svm.createUint256("category"));
        p.reward = uint128(svm.createUint256("reward"));
        p.slots = uint8(svm.createUint256("slots"));
        p.claimDeadline = uint64(svm.createUint256("claimDeadline"));
        p.submitDeadline = uint64(svm.createUint256("submitDeadline"));
        p.reviewDeadline = uint64(svm.createUint256("reviewDeadline"));
        p.minPaid = uint16(svm.createUint256("minPaid"));
    }

    /// Gives the customer any amount of USDC and lets the escrow take any
    /// amount of it.
    function _fund(address customer) internal {
        if (customer == address(0)) return;
        usdc.mint(customer, svm.createUint256("customerBalance"));
        vm.prank(customer);
        usdc.approve(address(escrow), svm.createUint256("allowance"));
    }

    /// Looks at each value of a count of 0 to 5 apart and returns it as a
    /// plain number, so that the solver multiplies by a known number.
    function _oneByOne(uint256 count) internal pure returns (uint256) {
        for (uint256 j = 0; j <= 5; j++) {
            if (count == j) return j;
        }
        return count;
    }

    function _call(address caller, bytes memory data) internal returns (bool ok) {
        vm.prank(caller);
        (ok,) = address(escrow).call(data);
    }
}
