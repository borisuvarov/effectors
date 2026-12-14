// SPDX-License-Identifier: 0BSD
pragma solidity ^0.8.24;

import {EffectorsEscrow} from "../src/EffectorsEscrow.sol";
import {vm, svm} from "./Cheats.sol";
import {EscrowModel, sameWords} from "./EscrowModel.sol";

/// A call about one task changes nothing in another (D1 of SPEC.md): not the
/// other task, not a slot in it, and no key's count of paid results but that
/// of the key it pays. The two tasks start in any state at all.
contract EscrowFrame is EscrowModel {
    uint256 constant POST = 0;
    uint256 constant CLAIM = 1;
    uint256 constant SUBMIT = 2;
    uint256 constant REJECT = 3;
    uint256 constant CLOSE = 4;
    uint256 constant REFUND = 5;
    uint256 constant COLLECT = 6;

    function check_postTask_elsewhere() public {
        _elsewhere(POST);
    }

    function check_claimSlot_elsewhere() public {
        _elsewhere(CLAIM);
    }

    function check_submitResult_elsewhere() public {
        _elsewhere(SUBMIT);
    }

    function check_rejectResult_elsewhere() public {
        _elsewhere(REJECT);
    }

    function check_closeTask_elsewhere() public {
        _elsewhere(CLOSE);
    }

    function check_refund_elsewhere() public {
        _elsewhere(REFUND);
    }

    function check_collectPayout_elsewhere() public {
        _elsewhere(COLLECT);
    }

    function _elsewhere(uint256 which) internal {
        // The task the call is about, and the key it names.
        address named = svm.createAddress("named");
        address recipient = svm.createAddress("recipient");
        bytes32 word = svm.createBytes32("word");
        bytes32 acted;
        bytes memory data;
        if (which == POST) {
            EffectorsEscrow.TaskParams memory q = _anyParams();
            acted = escrow.taskIdOf(named, q);
            _fund(named);
            data = abi.encodeCall(EffectorsEscrow.postTask, (q, named, 0, 0, ""));
        } else {
            acted = svm.createBytes32("acted");
            if (which == CLAIM) data = abi.encodeCall(EffectorsEscrow.claimSlot, (acted, named, ""));
            if (which == SUBMIT) data = abi.encodeCall(EffectorsEscrow.submitResult, (acted, named, word, ""));
            if (which == REJECT) data = abi.encodeCall(EffectorsEscrow.rejectResult, (acted, named, word, ""));
            if (which == CLOSE) {
                uint8 claimed = uint8(svm.createUint256("claimed"));
                uint8 submitted = uint8(svm.createUint256("submitted"));
                uint64 validBefore = uint64(svm.createUint256("validBefore"));
                data = abi.encodeCall(EffectorsEscrow.closeTask, (acted, claimed, submitted, validBefore, ""));
            }
            if (which == REFUND) data = abi.encodeCall(EffectorsEscrow.refund, (acted, recipient, ""));
            if (which == COLLECT) data = abi.encodeCall(EffectorsEscrow.collectPayout, (acted, named, recipient, ""));
        }
        _write(_taskKey(acted), _anyWords());
        _write(_slotKey(acted, named), _anyWords());
        vm.store(address(escrow), bytes32(_paidKey(named)), bytes32(svm.createUint256("paidNamed")));

        // Another task, a slot in it, and some key's count.
        bytes32 id = svm.createBytes32("task");
        address key = svm.createAddress("key");
        address counted = svm.createAddress("counted");
        vm.assume(id != acted);
        uint256[4] memory task = _anyWords();
        uint256[4] memory slot = _anyWords();
        _write(_taskKey(id), task);
        _write(_slotKey(id, key), slot);
        if (counted != named) {
            vm.store(address(escrow), bytes32(_paidKey(counted)), bytes32(svm.createUint256("paidCounted")));
        }
        bytes32 paid = vm.load(address(escrow), bytes32(_paidKey(counted)));

        vm.warp(svm.createUint256("time"));
        usdc.mint(address(escrow), svm.createUint256("balance"));
        if (!_call(svm.createAddress("caller"), data)) return;

        assert(sameWords(task, _read(_taskKey(id))) == 1);
        assert(sameWords(slot, _read(_slotKey(id, key))) == 1);
        assert(
            vm.load(address(escrow), bytes32(_paidKey(counted))) == paid || (which == COLLECT && counted == named)
        );
    }
}
