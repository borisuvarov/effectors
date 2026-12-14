// SPDX-License-Identifier: 0BSD
pragma solidity ^0.8.24;

import {EffectorsEscrow} from "../src/EffectorsEscrow.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {vm, svm} from "./Cheats.sol";
import {
    EscrowModel,
    TaskView,
    decode,
    stateOf,
    sameWords,
    PAID,
    OWNER_SLOT,
    PENDING_OWNER_SLOT
} from "./EscrowModel.sol";

/// What the owner's key can do, and that nobody else can (A1 to A4 of
/// SPEC.md), and that the checks read the escrow's records where it keeps
/// them (M1).
contract EscrowAdmin is EscrowModel {
    function _anyOwners() internal returns (address owner, address pendingOwner) {
        owner = svm.createAddress("owner");
        pendingOwner = svm.createAddress("pendingOwner");
        vm.store(address(escrow), OWNER_SLOT, bytes32(uint256(uint160(owner))));
        vm.store(address(escrow), PENDING_OWNER_SLOT, bytes32(uint256(uint160(pendingOwner))));
    }

    /// A1: the code and the ownership change only by the owner's call, and
    /// ownership is taken only by the one it was offered to.
    function check_onlyOwner() public {
        (address owner, address pendingOwner) = _anyOwners();
        address caller = svm.createAddress("caller");
        vm.assume(caller != owner);
        address target = svm.createAddress("target");

        assert(!_call(caller, abi.encodeCall(UUPSUpgradeable.upgradeToAndCall, (target, ""))));
        assert(!_call(caller, abi.encodeCall(Ownable2StepUpgradeable.transferOwnership, (target))));
        assert(!_call(caller, abi.encodeCall(OwnableUpgradeable.renounceOwnership, ())));
        if (caller != pendingOwner) {
            assert(!_call(caller, abi.encodeCall(Ownable2StepUpgradeable.acceptOwnership, ())));
        }
    }

    /// A2: the owner's calls, the upgrade apart, change the ownership and
    /// nothing else: no task, no slot, no count, no USDC.
    function check_ownerCalls_touchNoTask() public {
        _anyOwners();
        bytes32 id = svm.createBytes32("task");
        address key = svm.createAddress("key");
        uint256[4] memory task = _anyWords();
        uint256[4] memory slot = _anyWords();
        uint256 paid = svm.createUint256("paid");
        _write(_taskKey(id), task);
        _write(_slotKey(id, key), slot);
        vm.store(address(escrow), bytes32(_paidKey(key)), bytes32(paid));
        uint256 balance = svm.createUint256("balance");
        usdc.mint(address(escrow), balance);

        address caller = svm.createAddress("caller");
        address target = svm.createAddress("target");
        uint256 which = svm.createUint256("which");
        bytes memory data;
        if (which == 0) data = abi.encodeCall(Ownable2StepUpgradeable.transferOwnership, (target));
        else if (which == 1) data = abi.encodeCall(OwnableUpgradeable.renounceOwnership, ());
        else data = abi.encodeCall(Ownable2StepUpgradeable.acceptOwnership, ());
        if (!_call(caller, data)) return;

        assert(sameWords(task, _read(_taskKey(id))) == 1);
        assert(sameWords(slot, _read(_slotKey(id, key))) == 1);
        assert(uint256(vm.load(address(escrow), bytes32(_paidKey(key)))) == paid);
        assert(usdc.balanceOf(address(escrow)) == balance);
        assert(address(escrow.token()) == address(usdc));
    }

    /// A3: a market is set up once. Neither the market nor the code behind
    /// it can be given another owner or token by initializing again.
    function check_initializedOnce() public {
        address caller = svm.createAddress("caller");
        address owner = svm.createAddress("owner");
        address token = svm.createAddress("token");
        bytes memory data = abi.encodeCall(EffectorsEscrow.initialize, (owner, IERC20(token)));

        assert(!_call(caller, data));
        vm.prank(caller);
        (bool ok,) = address(implementation).call(data);
        assert(!ok);
    }

    /// M1: the checks read a task, a slot and a count where the escrow keeps
    /// them, field for field.
    function check_recordsAreWhereTheChecksReadThem() public {
        bytes32 id = svm.createBytes32("task");
        address key = svm.createAddress("key");
        uint256[4] memory words = _anyWords();
        uint256[4] memory slot = _anyWords();
        uint256 paid = svm.createUint256("paid");
        _write(_taskKey(id), words);
        _write(_slotKey(id, key), slot);
        vm.store(address(escrow), bytes32(_paidKey(key)), bytes32(paid));
        vm.assume(stateOf(slot) <= PAID);

        TaskView memory v = decode(words);
        EffectorsEscrow.Task memory t = escrow.getTask(id);
        assert(uint256(uint160(t.customer)) == v.customer);
        assert(t.category == v.category);
        assert(t.slots == v.slots);
        assert(t.claimed == v.claimed);
        assert(t.submitted == v.submitted);
        assert(t.payable_ == v.payable_);
        assert(t.closed == (v.closed != 0));
        assert(t.refunded == (v.refunded != 0));
        assert(t.minPaid == v.minPaid);
        assert(t.reward == v.reward);
        assert(t.claimDeadline == v.claimBy);
        assert(t.submitDeadline == v.submitBy);
        assert(t.reviewDeadline == v.reviewBy);
        assert(uint256(t.protocolHash) == v.protocolHash);

        EffectorsEscrow.Slot memory s = escrow.getSlot(escrow.slotIdOf(id, key));
        assert(uint256(uint160(s.executor)) == slot[0] & type(uint160).max);
        assert(uint256(s.state) == stateOf(slot));
        assert(uint256(s.taskId) == slot[1]);
        assert(uint256(s.resultHash) == slot[2]);
        assert(uint256(s.rejectionHash) == slot[3]);

        assert(escrow.paidResults(key) == uint32(paid));
    }
}
