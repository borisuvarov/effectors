#!/usr/bin/env python3
"""Do the checks bite? Puts one fault at a time into a copy of the contracts
and runs the checks on it. A fault is caught when a check fails with a
counterexample; the checks named with each fault are the ones that must.

    python3 contracts/spec/mutate.py              every fault
    python3 contracts/spec/mutate.py 'six slots'   the named ones

Needs `halmos` on the PATH, as `npm run verify` does."""

import os
import re
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
WORK = os.path.join(ROOT, "contracts", "spec-cache", "mutant")
E = "contracts/src/EffectorsEscrow.sol"
R = "contracts/src/EffectorsRegistry.sol"
REVIEW_OVER = 'require(task.closed || block.timestamp >= task.reviewDeadline, "Review is still open");\n'
RECIPIENT = 'require(recipient != address(0), "No recipient");\n        require(recipient != address(this), "The escrow cannot pay itself");\n\n'
REGISTERED = 'require(bytes(urlOf[msg.sender]).length > 0, "Server is not registered");\n'
ESCROW_SETUP = (
    'external initializer {\n        require(address(token_) != address(0), "No token");\n'
    '        __Ownable_init(owner_);\n        __Ownable2Step_init();\n        __EIP712_init("effectors escrow", "1");'
)
REGISTRY_SETUP = (
    'external initializer {\n        require(escrow_ != address(0), "No escrow");\n'
    '        require(startBlock_ <= block.number, "Start block is in the future");\n'
    "        __Ownable_init(owner_);\n        __Ownable2Step_init();"
)

# (name, file, text, replacement, a check that must fail)
FAULTS = [
    # The contract allows what it must not.
    ("reject keeps payable", E, "task.payable_ -= 1;", "", "check_rejectResult"),
    ("refund twice", E, 'require(!task.refunded, "Already refunded");', "", "check_refund"),
    ("refund not recorded", E, "task.refunded = true;", "", "check_refund"),
    ("collect not recorded", E, "slot.state = SlotState.Paid;", "", "check_collectPayout"),
    ("collect before review ends", E, REVIEW_OVER + "        " + RECIPIENT + "        Slot", RECIPIENT + "        Slot", "check_collectPayout"),
    ("collect to the escrow", E, RECIPIENT + "        Slot", 'require(recipient != address(0), "No recipient");\n\n        Slot', "check_collectPayout"),
    ("refund to the escrow", E, RECIPIENT + "        uint256 amount", 'require(recipient != address(0), "No recipient");\n\n        uint256 amount', "check_refund"),
    ("claim past slots", E, "require(task.claimed < task.slots,", "require(task.claimed <= task.slots,", "check_claimSlot"),
    ("submit until review deadline", E, 'require(block.timestamp < task.submitDeadline, "Submission is closed");',
     'require(block.timestamp < task.reviewDeadline, "Submission is closed");', "check_submitResult"),
    ("reject after close", E, 'require(!task.closed, "Review is closed");', "", "check_rejectResult"),
    ("close while working", E, "task.claimed == task.submitted || block.timestamp >= task.submitDeadline,", "true,", "check_closeTask"),
    ("refund leaves out rejected", E, "(task.slots - task.payable_)", "(task.slots - task.submitted)", "check_refund"),
    ("record not counted", E, "paidResults[executor] += 1;", "", "check_collectPayout"),
    ("anyone may act", E, "require(msg.sender == signer, refusal);", "", "check_claimSlot"),
    ("anyone posts", E, 'require(msg.sender == customer, "Only the customer can post without an authorization");', "", "check_postTask"),
    ("resubmit", E, 'require(slot.state == SlotState.Claimed, "Result already submitted");', "", "check_submitResult"),
    ("pay double", E, "token.safeTransfer(recipient, task.reward);", "token.safeTransfer(recipient, uint256(task.reward) * 2);", "check_collectPayout"),
    ("close stale counts", E, "task.claimed == claimed && task.submitted == submitted,", "task.claimed == claimed,", "check_closeTask"),
    ("claim after close", E, 'require(!task.closed, "Task is closed");\n        require(block.timestamp < task.claimDeadline',
     "require(block.timestamp < task.claimDeadline", "check_claimSlot"),
    ("min record ignored", E, 'require(paidResults[executor] >= task.minPaid, "This key has fewer paid results than the task asks for");', "", "check_claimSlot"),
    ("refund before review ends", E, REVIEW_OVER + "        require(!task.refunded", "require(!task.refunded", "check_refund"),
    ("six slots", E, 'require(p.slots <= MAX_SLOTS, "A task has at most five slots");', "", "check_postTask"),
    ("signed post takes less", E, "customer, address(this), total, validAfter", "customer, address(this), total - 1, validAfter", "check_postTask_signed"),
    # The contract refuses what it must allow.
    ("post a second early", E, "require(block.timestamp < p.claimDeadline,", "require(block.timestamp + 1 < p.claimDeadline,", "check_postTask_goesThrough"),
    ("last slot never free", E, "require(task.claimed < task.slots,", "require(task.claimed + 1 < task.slots,", "check_claimSlot_goesThrough"),
    ("submit a second early", E, "require(block.timestamp < task.submitDeadline,", "require(block.timestamp + 1 < task.submitDeadline,", "check_submitResult_goesThrough"),
    ("reject a second early", E, 'require(block.timestamp < task.reviewDeadline, "Review is closed");',
     'require(block.timestamp + 1 < task.reviewDeadline, "Review is closed");', "check_rejectResult_goesThrough"),
    ("close a second early", E, "require(block.timestamp < validBefore,", "require(block.timestamp + 1 < validBefore,", "check_closeTask_goesThrough"),
    ("no refund of one slot", E, "require(task.payable_ < task.slots,", "require(task.payable_ + 1 < task.slots,", "check_refund_goesThrough"),
    ("collect only after deadline", E, REVIEW_OVER + "        " + RECIPIENT + "        Slot",
     'require(block.timestamp >= task.reviewDeadline, "Review is still open");\n        ' + RECIPIENT + "        Slot",
     "check_collectPayout_goesThrough"),
    # The contract reaches where it has no business.
    ("claim closes a neighbour", E, "task.claimed += 1;", "task.claimed += 1;\n        _tasks[bytes32(uint256(taskId) ^ 1)].closed = true;", "check_claimSlot_elsewhere"),
    ("reject touches another key", E, "slot.rejectionHash = reasonHash;",
     "slot.rejectionHash = reasonHash;\n        _slots[slotIdOf(taskId, address(uint160(executor) ^ 1))].state = SlotState.Paid;", "check_rejectResult"),
    ("anyone upgrades escrow", E, "function _authorizeUpgrade(address) internal override onlyOwner {}", "function _authorizeUpgrade(address) internal override {}", "check_onlyOwner"),
    ("escrow set up twice", E, ESCROW_SETUP, 'external {\n        _transferOwnership(owner_);', "check_initializedOnce"),
    # The registry.
    ("flag unregistered", R, REGISTERED + "        _flags", "_flags", "check_flagTask"),
    ("url 199", R, "length > 0 && length <= MAX_URL_BYTES", "length > 0 && length < MAX_URL_BYTES", "check_announce_200"),
    ("empty url", R, "length > 0 && length <= MAX_URL_BYTES", "length <= MAX_URL_BYTES", "check_announce_0"),
    ("unflag keeps note", R, "delete _flags[flagId];", "_flags[flagId].set = false;", "check_unflagTask"),
    ("withdraw unregistered", R, REGISTERED + "        delete", "delete", "check_withdraw"),
    ("withdraw keeps url", R, "delete urlOf[msg.sender];", "", "check_withdraw"),
    ("flag for a neighbour", R, "emit TaskFlagged(", "_flags[flagIdOf(taskId, address(uint160(msg.sender) ^ 1))].set = true;\n        emit TaskFlagged(", "check_flagTask"),
    ("unflag drops other flags", R, "delete _flags[flagId];", "delete _flags[flagId];\n        delete _flags[flagIdOf(bytes32(uint256(taskId) ^ 1), msg.sender)];", "check_unflagTask"),
    ("anyone upgrades registry", R, "function _authorizeUpgrade(address) internal override onlyOwner {}", "function _authorizeUpgrade(address) internal override {}", "check_onlyOwner"),
    ("registry set up twice", R, REGISTRY_SETUP, 'external {\n        _transferOwnership(owner_);', "check_initializedOnce"),
]


def run(name, file, text, replacement, must_fail):
    shutil.rmtree(WORK, ignore_errors=True)
    os.makedirs(os.path.join(WORK, "contracts"))
    shutil.copy(os.path.join(ROOT, "foundry.toml"), WORK)
    for folder in ("src", "spec"):
        shutil.copytree(os.path.join(ROOT, "contracts", folder), os.path.join(WORK, "contracts", folder))
    os.symlink(os.path.join(ROOT, "node_modules"), os.path.join(WORK, "node_modules"))
    path = os.path.join(WORK, file)
    source = open(path).read()
    assert source.count(text) == 1, f"{name}: the text to change is there {source.count(text)} times"
    open(path, "w").write(source.replace(text, replacement))

    # The refund that goes through takes minutes: run it only for its own fault.
    tests = "^check_" if must_fail == "check_refund_goesThrough" else "^check_(?!refund_goesThrough)"
    out = subprocess.run(
        ["halmos", "--root", WORK, "--config", os.path.join(WORK, "contracts", "spec", "halmos.toml"),
         "--match-contract", "Registry" if file == R else "Escrow", "--match-test", tests],
        env={**os.environ, "FOUNDRY_PROFILE": "spec"}, capture_output=True, text=True,
    ).stdout
    failed = sorted(set(re.findall(r"\[FAIL\]\S* (check_\w+)", out)))
    unsure = sorted(set(re.findall(r"\[(?:TIMEOUT|ERROR)\]\S* (check_\w+)", out)))
    caught = must_fail in failed
    print(("CAUGHT " if caught else "MISSED ") + name + ": " + ", ".join(failed) + (" | not decided: " + ", ".join(unsure) if unsure else ""), flush=True)
    return caught


if __name__ == "__main__":
    chosen = [f for f in FAULTS if not sys.argv[1:] or f[0] in sys.argv[1:]]
    missed = [f[0] for f in chosen if not run(*f)]
    shutil.rmtree(WORK, ignore_errors=True)
    print(f"{len(chosen) - len(missed)} of {len(chosen)} faults caught" + (": missed " + ", ".join(missed) if missed else ""))
    sys.exit(1 if missed else 0)
