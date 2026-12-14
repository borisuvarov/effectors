// SPDX-License-Identifier: 0BSD
pragma solidity ^0.8.24;

import {EffectorsEscrow} from "../src/EffectorsEscrow.sol";
import {vm, svm} from "./Cheats.sol";
import {
    EscrowModel,
    World,
    TaskView,
    decode,
    stateOf,
    sameWords,
    reviewOver,
    NONE,
    CLAIMED,
    SUBMITTED,
    REJECTED,
    PAID,
    CLAIMED_SHIFT,
    SUBMITTED_SHIFT,
    PAYABLE_SHIFT,
    CLOSED_SHIFT,
    REFUNDED_SHIFT
} from "./EscrowModel.sol";

/// One call from any state the invariant allows, at any time, by any caller,
/// with any arguments. If the call goes through, the invariant holds again,
/// the rules for every call hold (T1 to T8), and the call did what SPEC.md
/// says of it and only when it may (P, C, S, R, X, F, K).
///
/// The calls carry no signature, so the caller must be the key itself. A
/// signed call runs the same code after the signature is checked.
contract EscrowSteps is EscrowModel {
    function check_postTask() public {
        EffectorsEscrow.TaskParams memory q = _anyParams();
        address customer = svm.createAddress("customer");
        World memory w = _world(escrow.taskIdOf(customer, q));
        // The escrow posts no tasks: it makes no calls to itself and signs nothing.
        vm.assume(customer != address(escrow));
        _fund(customer);
        _oneByOne(q.slots);
        uint256 had = usdc.balanceOf(customer);

        bytes memory data = abi.encodeCall(EffectorsEscrow.postTask, (q, customer, 0, 0, ""));
        if (!_call(w.caller, data)) return;
        World memory p = _afterAnyCall(w);
        TaskView memory a = decode(w.task);
        TaskView memory b = decode(p.task);

        // P1: only the customer, and a task is posted once.
        assert(w.caller == customer);
        assert(customer != address(0));
        assert(a.customer == 0);
        // P2: only a task the market takes.
        assert(q.reward > 0);
        assert(q.slots >= 1);
        assert(q.slots <= 5);
        assert(w.time < q.claimDeadline);
        assert(q.claimDeadline <= q.submitDeadline);
        assert(q.submitDeadline < q.reviewDeadline);
        uint256 total = uint256(q.reward) * q.slots;
        // P3: the task is recorded as posted, with nothing taken.
        assert(b.customer == uint256(uint160(customer)));
        assert(b.category == q.category);
        assert(b.slots == q.slots);
        assert(b.minPaid == q.minPaid);
        assert(b.reward == q.reward);
        assert(b.claimBy == q.claimDeadline);
        assert(b.submitBy == q.submitDeadline);
        assert(b.reviewBy == q.reviewDeadline);
        assert(b.protocolHash == uint256(q.protocolHash));
        assert((b.claimed | b.submitted | b.payable_ | b.closed | b.refunded) == 0);
        // P4: the customer pays the reward of every slot, and the escrow gets it.
        assert(usdc.balanceOf(customer) == had - total);
        assert(p.balance == w.balance + total);
    }

    /// The same with the customer's EIP-3009 signature in place of their own
    /// call: anyone may send it, and everything but P1's caller holds. That
    /// only the customer can make the signature is the token's business.
    function check_postTask_signed() public {
        EffectorsEscrow.TaskParams memory q = _anyParams();
        address customer = svm.createAddress("customer");
        World memory w = _world(escrow.taskIdOf(customer, q));
        vm.assume(customer != address(escrow));
        if (customer != address(0)) usdc.mint(customer, svm.createUint256("customerBalance"));
        _oneByOne(q.slots);
        uint256 had = usdc.balanceOf(customer);

        bytes memory data = abi.encodeCall(
            EffectorsEscrow.postTask,
            (q, customer, svm.createUint256("validAfter"), svm.createUint256("validBefore"), svm.createBytes(65, "authorization"))
        );
        if (!_call(w.caller, data)) return;
        World memory p = _afterAnyCall(w);
        TaskView memory a = decode(w.task);
        TaskView memory b = decode(p.task);

        assert(customer != address(0));
        assert(a.customer == 0);
        assert(q.reward > 0);
        assert(q.slots >= 1);
        assert(q.slots <= 5);
        assert(w.time < q.claimDeadline);
        assert(q.claimDeadline <= q.submitDeadline);
        assert(q.submitDeadline < q.reviewDeadline);
        uint256 total = uint256(q.reward) * q.slots;
        assert(b.customer == uint256(uint160(customer)));
        assert(b.slots == q.slots);
        assert(b.reward == q.reward);
        assert(b.claimBy == q.claimDeadline);
        assert(b.submitBy == q.submitDeadline);
        assert(b.reviewBy == q.reviewDeadline);
        assert(b.protocolHash == uint256(q.protocolHash));
        assert((b.claimed | b.submitted | b.payable_ | b.closed | b.refunded) == 0);
        assert(usdc.balanceOf(customer) == had - total);
        assert(p.balance == w.balance + total);
    }

    function check_claimSlot() public {
        World memory w = _world(svm.createBytes32("task"));
        bytes memory data = abi.encodeCall(EffectorsEscrow.claimSlot, (w.id, w.who[0], ""));
        if (!_call(w.caller, data)) return;
        World memory p = _afterAnyCall(w);
        TaskView memory a = decode(w.task);

        // C1: only the key itself, for itself.
        assert(w.caller == w.who[0]);
        // C2: only while claiming is open, a slot is free, and the key has the record asked for.
        assert(a.customer != 0);
        assert(a.closed == 0);
        assert(w.time < a.claimBy);
        assert(a.claimed < a.slots);
        assert(w.paid >= a.minPaid);
        // C3: the key gets one slot, and nothing else changes.
        assert(stateOf(w.slot[0]) == NONE);
        assert(stateOf(p.slot[0]) == CLAIMED);
        unchecked {
            assert(p.task[0] == w.task[0] + (1 << CLAIMED_SHIFT));
        }
        assert((p.task[1] == w.task[1]) && (p.task[2] == w.task[2]) && (p.task[3] == w.task[3]));
        assert(p.balance == w.balance);
    }

    function check_submitResult() public {
        World memory w = _world(svm.createBytes32("task"));
        bytes32 resultHash = svm.createBytes32("resultHash");
        bytes memory data = abi.encodeCall(EffectorsEscrow.submitResult, (w.id, w.who[0], resultHash, ""));
        if (!_call(w.caller, data)) return;
        World memory p = _afterAnyCall(w);
        TaskView memory a = decode(w.task);

        // S1: only the key that holds the slot.
        assert(w.caller == w.who[0]);
        // S2: only before the submit deadline and before a close, and only a real hash.
        assert(a.closed == 0);
        assert(w.time < a.submitBy);
        assert(resultHash != 0);
        // S3: the slot records the result, once, and nothing else changes.
        assert(stateOf(w.slot[0]) == CLAIMED);
        assert(stateOf(p.slot[0]) == SUBMITTED);
        assert(p.slot[0][2] == uint256(resultHash));
        unchecked {
            assert(p.task[0] == w.task[0] + (1 << SUBMITTED_SHIFT) + (1 << PAYABLE_SHIFT));
        }
        assert((p.task[1] == w.task[1]) && (p.task[2] == w.task[2]) && (p.task[3] == w.task[3]));
        assert(p.balance == w.balance);
    }

    function check_rejectResult() public {
        World memory w = _world(svm.createBytes32("task"));
        bytes32 reasonHash = svm.createBytes32("reasonHash");
        bytes memory data = abi.encodeCall(EffectorsEscrow.rejectResult, (w.id, w.who[0], reasonHash, ""));
        if (!_call(w.caller, data)) return;
        World memory p = _afterAnyCall(w);
        TaskView memory a = decode(w.task);

        // R1: only the customer of the task.
        assert(uint256(uint160(w.caller)) == a.customer);
        // R2: only while review is open.
        assert(reviewOver(a, w.time) == 0);
        // R3: only a result under review; the reason is recorded, the result
        // stops being payable, and nothing else changes.
        assert(stateOf(w.slot[0]) == SUBMITTED);
        assert(stateOf(p.slot[0]) == REJECTED);
        assert(p.slot[0][3] == uint256(reasonHash));
        unchecked {
            assert(p.task[0] == w.task[0] - (1 << PAYABLE_SHIFT));
        }
        assert((p.task[1] == w.task[1]) && (p.task[2] == w.task[2]) && (p.task[3] == w.task[3]));
        assert(p.balance == w.balance);
    }

    function check_closeTask() public {
        World memory w = _world(svm.createBytes32("task"));
        uint8 claimed = uint8(svm.createUint256("claimed"));
        uint8 submitted = uint8(svm.createUint256("submitted"));
        uint64 validBefore = uint64(svm.createUint256("validBefore"));
        bytes memory data = abi.encodeCall(EffectorsEscrow.closeTask, (w.id, claimed, submitted, validBefore, ""));
        if (!_call(w.caller, data)) return;
        World memory p = _afterAnyCall(w);
        TaskView memory a = decode(w.task);

        // X1: only the customer of the task.
        assert(uint256(uint160(w.caller)) == a.customer);
        // X2: only the task the customer reviewed, and only in time.
        assert(a.claimed == claimed);
        assert(a.submitted == submitted);
        assert(w.time < validBefore);
        // X3: only when nobody is in the middle of the work.
        assert(a.claimed == a.submitted || w.time >= a.submitBy);
        // X4: the task is closed, once, and nothing else changes.
        assert(a.closed == 0);
        assert(p.task[0] == w.task[0] | (1 << CLOSED_SHIFT));
        assert((p.task[1] == w.task[1]) && (p.task[2] == w.task[2]) && (p.task[3] == w.task[3]));
        assert(sameWords(w.slot[0], p.slot[0]) == 1);
        assert(p.balance == w.balance);
    }

    function check_refund() public {
        World memory w = _world(svm.createBytes32("task"));
        address recipient = svm.createAddress("recipient");
        uint256 had = usdc.balanceOf(recipient);
        _oneByOne(decode(w.task).slots - decode(w.task).payable_);
        bytes memory data = abi.encodeCall(EffectorsEscrow.refund, (w.id, recipient, ""));
        if (!_call(w.caller, data)) return;
        World memory p = _afterAnyCall(w);
        TaskView memory a = decode(w.task);

        // F1: only the customer of the task.
        assert(uint256(uint160(w.caller)) == a.customer);
        // F2: only after review is over, and once.
        assert(reviewOver(a, w.time) == 1);
        assert(a.refunded == 0);
        // F3: the recipient, neither nobody nor the escrow itself, gets the
        // reward of every slot that will not be paid, and nothing else changes.
        assert(recipient != address(0) && recipient != address(escrow));
        assert(a.payable_ < a.slots);
        uint256 amount = a.reward * (a.slots - a.payable_);
        assert(usdc.balanceOf(recipient) == had + amount);
        assert(p.balance == w.balance - amount);
        assert(p.task[0] == w.task[0] | (1 << REFUNDED_SHIFT));
        assert((p.task[1] == w.task[1]) && (p.task[2] == w.task[2]) && (p.task[3] == w.task[3]));
        assert(sameWords(w.slot[0], p.slot[0]) == 1);
    }

    function check_collectPayout() public {
        World memory w = _world(svm.createBytes32("task"));
        address recipient = svm.createAddress("recipient");
        uint256 had = usdc.balanceOf(recipient);
        bytes memory data = abi.encodeCall(EffectorsEscrow.collectPayout, (w.id, w.who[0], recipient, ""));
        if (!_call(w.caller, data)) return;
        World memory p = _afterAnyCall(w);
        TaskView memory a = decode(w.task);

        // K1: only the key that holds the slot.
        assert(w.caller == w.who[0]);
        // K2: only after review is over, and only for a result that was not rejected.
        assert(reviewOver(a, w.time) == 1);
        assert(stateOf(w.slot[0]) == SUBMITTED);
        // K3: the recipient, neither nobody nor the escrow itself, gets one
        // reward, once; the key's record grows by one; nothing else changes.
        assert(stateOf(p.slot[0]) == PAID);
        assert(recipient != address(0) && recipient != address(escrow));
        assert(usdc.balanceOf(recipient) == had + a.reward);
        assert(p.balance == w.balance - a.reward);
        assert(p.paid == w.paid + 1);
        assert(sameWords(w.task, p.task) == 1);
    }
}
