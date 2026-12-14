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
    reviewOver,
    held,
    NONE,
    CLAIMED,
    SUBMITTED,
    MAX_TIME
} from "./EscrowModel.sol";

/// Nobody can be kept from what the market promises them (L1 to L7 of
/// SPEC.md): from any state the invariant allows, a call that meets the
/// stated conditions goes through, whatever anyone else has done.
///
/// Where USDC leaves the escrow the checks take it that the escrow holds at
/// least what it holds for the task, which is what the theorem of SPEC.md
/// gives, and that the token moves it as TestUSDC does.
contract EscrowLiveness is EscrowModel {
    /// L1: a customer with the USDC posts any task the market takes.
    function check_postTask_goesThrough() public {
        EffectorsEscrow.TaskParams memory q = _anyParams();
        address customer = svm.createAddress("customer");
        World memory w = _world(escrow.taskIdOf(customer, q));
        vm.assume(customer != address(0));
        vm.assume(customer != address(escrow));
        vm.assume(decode(w.task).customer == 0);
        vm.assume(q.reward > 0);
        vm.assume(q.slots >= 1);
        vm.assume(q.slots <= 5);
        _oneByOne(q.slots);
        vm.assume(w.time < q.claimDeadline);
        vm.assume(q.claimDeadline <= q.submitDeadline);
        vm.assume(q.submitDeadline < q.reviewDeadline);
        vm.assume(q.reviewDeadline <= MAX_TIME);
        uint256 total = uint256(q.reward) * q.slots;
        uint256 has = svm.createUint256("customerBalance");
        uint256 allowance = svm.createUint256("allowance");
        vm.assume(has >= total);
        vm.assume(allowance >= total);
        usdc.mint(customer, has);
        vm.prank(customer);
        usdc.approve(address(escrow), allowance);

        assert(_call(customer, abi.encodeCall(EffectorsEscrow.postTask, (q, customer, 0, 0, ""))));
    }

    /// L2: a key with the record asked for takes a free slot while claiming is open.
    function check_claimSlot_goesThrough() public {
        World memory w = _world(svm.createBytes32("task"));
        TaskView memory a = decode(w.task);
        vm.assume(a.customer != 0);
        vm.assume(a.closed == 0);
        vm.assume(w.time < a.claimBy);
        vm.assume(a.claimed < a.slots);
        vm.assume(w.paid >= a.minPaid);
        vm.assume(stateOf(w.slot[0]) == NONE);

        assert(_call(w.who[0], abi.encodeCall(EffectorsEscrow.claimSlot, (w.id, w.who[0], ""))));
    }

    /// L3: a key that holds a slot submits its result before the submit
    /// deadline, unless the customer has closed the task.
    function check_submitResult_goesThrough() public {
        World memory w = _world(svm.createBytes32("task"));
        TaskView memory a = decode(w.task);
        bytes32 resultHash = svm.createBytes32("resultHash");
        vm.assume(stateOf(w.slot[0]) == CLAIMED);
        vm.assume(a.closed == 0);
        vm.assume(w.time < a.submitBy);
        vm.assume(resultHash != 0);

        assert(_call(w.who[0], abi.encodeCall(EffectorsEscrow.submitResult, (w.id, w.who[0], resultHash, ""))));
    }

    /// L4: the customer rejects any result under review while review is open.
    function check_rejectResult_goesThrough() public {
        World memory w = _world(svm.createBytes32("task"));
        TaskView memory a = decode(w.task);
        bytes32 reasonHash = svm.createBytes32("reasonHash");
        vm.assume(stateOf(w.slot[0]) == SUBMITTED);
        vm.assume(reviewOver(a, w.time) == 0);

        bytes memory data = abi.encodeCall(EffectorsEscrow.rejectResult, (w.id, w.who[0], reasonHash, ""));
        assert(_call(address(uint160(a.customer)), data));
    }

    /// L5: the customer closes a task nobody is working on, as they reviewed it.
    function check_closeTask_goesThrough() public {
        World memory w = _world(svm.createBytes32("task"));
        TaskView memory a = decode(w.task);
        uint64 validBefore = uint64(svm.createUint256("validBefore"));
        vm.assume(a.customer != 0);
        vm.assume(a.closed == 0);
        vm.assume(w.time < validBefore);
        vm.assume(a.claimed == a.submitted || w.time >= a.submitBy);

        bytes memory data =
            abi.encodeCall(EffectorsEscrow.closeTask, (w.id, uint8(a.claimed), uint8(a.submitted), validBefore, ""));
        assert(_call(address(uint160(a.customer)), data));
    }

    /// L6: once review is over the customer takes the refund, if there is one.
    /// The escrow multiplies the reward by the slots refunded and checks the
    /// product by dividing it; of the solvers at hand only z3 gets through
    /// that, in some minutes.
    /// @custom:halmos --solver z3 --solver-timeout-assertion 1800000
    function check_refund_goesThrough() public {
        World memory w = _world(svm.createBytes32("task"));
        TaskView memory a = decode(w.task);
        address recipient = svm.createAddress("recipient");
        vm.assume(a.customer != 0);
        vm.assume(reviewOver(a, w.time) == 1);
        vm.assume(a.refunded == 0);
        vm.assume(a.payable_ < a.slots);
        vm.assume(recipient != address(0) && recipient != address(escrow));
        // No less than the escrow holds for the task: check_refundIsHeld.
        unchecked {
            vm.assume(w.balance >= a.reward * _oneByOne(a.slots - a.payable_));
        }

        bytes memory data = abi.encodeCall(EffectorsEscrow.refund, (w.id, recipient, ""));
        assert(_call(address(uint160(a.customer)), data));
    }

    /// What the escrow holds for a task that is not refunded covers its refund.
    function check_refundIsHeld() public {
        World memory w = _world(svm.createBytes32("task"));
        TaskView memory a = decode(w.task);
        vm.assume(a.customer != 0);
        vm.assume(a.refunded == 0);
        _oneByOne(a.slots);
        _oneByOne(w.rest[3]);
        unchecked {
            assert(held(w) >= a.reward * _oneByOne(a.slots - a.payable_));
        }
    }

    /// L7: once review is over a key is paid for its result that was not
    /// rejected. The count of paid results is a 32-bit number: N2 of SPEC.md.
    function check_collectPayout_goesThrough() public {
        World memory w = _world(svm.createBytes32("task"));
        TaskView memory a = decode(w.task);
        address recipient = svm.createAddress("recipient");
        vm.assume(stateOf(w.slot[0]) == SUBMITTED);
        vm.assume(reviewOver(a, w.time) == 1);
        vm.assume(recipient != address(0) && recipient != address(escrow));
        vm.assume(w.balance >= held(w));
        vm.assume(w.paid < type(uint32).max);

        bytes memory data = abi.encodeCall(EffectorsEscrow.collectPayout, (w.id, w.who[0], recipient, ""));
        assert(_call(w.who[0], data));
    }
}
