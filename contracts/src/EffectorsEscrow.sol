// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {EIP712Upgradeable} from "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC3009} from "./IERC3009.sol";

/// effectors — task escrow.
///
/// One deployment is one shared market. A customer locks USDC for a task with
/// several result slots, executors claim slots and submit result hashes, and
/// once review is over each side takes what it is owed.
///
/// Customers and executors are known by the address of a key they hold. Every
/// action is authorised by that key's signature, so anyone may send it to the
/// chain and pay its fee: that is how a server pays for people who hold no
/// ETH. Someone who holds ETH may also call with their own key and no
/// signature. Payments are public: an address shows when it locks a reward
/// or is paid one.
///
/// An executor's key gathers a record: the contract counts the results it has
/// paid that key for, and a task can ask for a number of them before the key
/// may take a slot. The count says what the key has done, not who holds it.
///
/// Amounts are in the token's smallest unit (1 USDC = 1,000,000). Deadlines
/// are block times in seconds since the Unix epoch.
contract EffectorsEscrow is Initializable, UUPSUpgradeable, Ownable2StepUpgradeable, EIP712Upgradeable {
    using SafeERC20 for IERC20;

    /// Changes whenever the contract's behaviour does. Servers refuse a market
    /// whose version is not the one they were built for.
    string public constant VERSION = "effectors-escrow/5";

    uint8 public constant MAX_SLOTS = 5;

    /// The end of the year 9999. Programs that read the contract count time
    /// in ordinary numbers; a deadline beyond their range helps nobody.
    uint64 public constant MAX_TIME = 253402300799;

    enum SlotState {
        None,
        Claimed,
        Submitted,
        Rejected,
        Paid
    }

    struct Task {
        address customer;
        uint8 category;
        uint8 slots;
        // Slots taken by executors.
        uint8 claimed;
        // Slots whose result is submitted, rejected ones included.
        uint8 submitted;
        // Slots whose result is submitted and not rejected. Final once review
        // is over: these are the slots the contract pays for.
        uint8 payable_;
        // Set by the customer to end review before the review deadline.
        bool closed;
        bool refunded;
        // Paid results an executor's key must have before it may take a slot.
        // Zero opens the task to a key nobody has seen.
        uint16 minPaid;
        uint128 reward;
        uint64 claimDeadline;
        uint64 submitDeadline;
        uint64 reviewDeadline;
        bytes32 protocolHash;
    }

    struct Slot {
        address executor;
        SlotState state;
        bytes32 taskId;
        bytes32 resultHash;
        bytes32 rejectionHash;
    }

    /// What a customer chooses when posting a task. The task id is the hash
    /// of these and the customer's address, so a signature over the id covers
    /// every one of them.
    struct TaskParams {
        // Any 32 bytes that make the id unique.
        bytes32 salt;
        bytes32 protocolHash;
        uint8 category;
        // Reward for one result.
        uint128 reward;
        uint8 slots;
        uint64 claimDeadline;
        uint64 submitDeadline;
        uint64 reviewDeadline;
        uint16 minPaid;
    }

    bytes32 private constant TASK_TAG = keccak256("effectors:task:v1");
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(bytes32 taskId)");
    bytes32 public constant SUBMIT_TYPEHASH = keccak256("Submit(bytes32 taskId,bytes32 resultHash)");
    bytes32 public constant REJECT_TYPEHASH = keccak256("Reject(bytes32 taskId,address executor,bytes32 reasonHash)");
    bytes32 public constant CLOSE_TYPEHASH =
        keccak256("Close(bytes32 taskId,uint8 claimed,uint8 submitted,uint64 validBefore)");
    bytes32 public constant COLLECT_TYPEHASH = keccak256("Collect(bytes32 taskId,address recipient)");
    bytes32 public constant REFUND_TYPEHASH = keccak256("Refund(bytes32 taskId,address recipient)");

    /// The token rewards are paid in: USDC.
    IERC20 public token;

    mapping(bytes32 taskId => Task) private _tasks;
    /// The slot id binds a task to one executor key, so one key holds at most
    /// one slot in a task.
    mapping(bytes32 slotId => Slot) private _slots;
    /// Results the contract has paid each executor key for.
    mapping(address executor => uint32) public paidResults;

    event TaskPosted(
        bytes32 indexed taskId,
        address indexed customer,
        bytes32 protocolHash,
        uint8 category,
        uint128 reward,
        uint8 slots,
        uint64 claimDeadline,
        uint64 submitDeadline,
        uint64 reviewDeadline,
        uint16 minPaid
    );
    event SlotClaimed(bytes32 indexed taskId, address indexed executor, bytes32 slotId);
    event ResultSubmitted(bytes32 indexed taskId, address indexed executor, bytes32 resultHash);
    event ResultRejected(bytes32 indexed taskId, address indexed executor, bytes32 reasonHash);
    event TaskClosed(bytes32 indexed taskId);
    event PayoutCollected(bytes32 indexed taskId, address indexed executor, address recipient, uint256 amount);
    event Refunded(bytes32 indexed taskId, address recipient, uint256 amount);

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// `owner_` holds the upgrade key: the one address that may replace the
    /// contract's code.
    function initialize(address owner_, IERC20 token_) external initializer {
        require(address(token_) != address(0), "No token");
        __Ownable_init(owner_);
        __Ownable2Step_init();
        __EIP712_init("effectors escrow", "1");
        token = token_;
    }

    // --- ids

    function taskIdOf(address customer, TaskParams calldata p) public view returns (bytes32) {
        return keccak256(abi.encode(TASK_TAG, block.chainid, address(this), customer, p));
    }

    function slotIdOf(bytes32 taskId, address executor) public pure returns (bytes32) {
        return keccak256(abi.encode(taskId, executor));
    }

    function getTask(bytes32 taskId) external view returns (Task memory) {
        return _tasks[taskId];
    }

    function getSlot(bytes32 slotId) external view returns (Slot memory) {
        return _slots[slotId];
    }

    // --- customer

    /// Publishes a task and locks reward * slots USDC in the contract.
    ///
    /// With an authorization the USDC moves on the strength of the customer's
    /// EIP-3009 signature: `receiveWithAuthorization` to this contract, with
    /// the task id as its nonce. The id is the hash of every parameter, so the
    /// one signature also fixes what the task is. Without one, the customer
    /// calls in person and has approved the amount beforehand.
    function postTask(
        TaskParams calldata p,
        address customer,
        uint256 validAfter,
        uint256 validBefore,
        bytes calldata authorization
    ) external returns (bytes32 taskId) {
        require(customer != address(0), "No customer");
        taskId = taskIdOf(customer, p);
        require(_tasks[taskId].customer == address(0), "Task already exists");
        require(p.reward > 0, "Reward must be greater than zero");
        require(p.slots > 0, "A task needs at least one slot");
        require(p.slots <= MAX_SLOTS, "A task has at most five slots");
        require(block.timestamp < p.claimDeadline, "Claim deadline must be in the future");
        require(p.claimDeadline <= p.submitDeadline, "Submit deadline is before the claim deadline");
        require(p.submitDeadline < p.reviewDeadline, "Review deadline must be after the submit deadline");
        require(p.reviewDeadline <= MAX_TIME, "Review deadline is too far in the future");
        uint256 total = uint256(p.reward) * p.slots;

        _tasks[taskId] = Task({
            customer: customer,
            category: p.category,
            slots: p.slots,
            claimed: 0,
            submitted: 0,
            payable_: 0,
            closed: false,
            refunded: false,
            minPaid: p.minPaid,
            reward: p.reward,
            claimDeadline: p.claimDeadline,
            submitDeadline: p.submitDeadline,
            reviewDeadline: p.reviewDeadline,
            protocolHash: p.protocolHash
        });
        emit TaskPosted(
            taskId,
            customer,
            p.protocolHash,
            p.category,
            p.reward,
            p.slots,
            p.claimDeadline,
            p.submitDeadline,
            p.reviewDeadline,
            p.minPaid
        );

        if (authorization.length == 0) {
            require(msg.sender == customer, "Only the customer can post without an authorization");
            token.safeTransferFrom(customer, address(this), total);
        } else {
            IERC3009(address(token)).receiveWithAuthorization(
                customer, address(this), total, validAfter, validBefore, taskId, authorization
            );
        }
    }

    /// Rejects a submitted result while review is open. The hash of the
    /// stated reason is recorded and stays public.
    function rejectResult(bytes32 taskId, address executor, bytes32 reasonHash, bytes calldata signature) external {
        Task storage task = _taskOf(taskId);
        _authorize(
            task.customer,
            keccak256(abi.encode(REJECT_TYPEHASH, taskId, executor, reasonHash)),
            signature,
            "Only the customer can reject a result"
        );
        require(!task.closed, "Review is closed");
        require(block.timestamp < task.reviewDeadline, "Review is closed");

        Slot storage slot = _slots[slotIdOf(taskId, executor)];
        require(slot.state != SlotState.None, "No such slot");
        require(slot.state == SlotState.Submitted, "Slot has no result under review");

        slot.rejectionHash = reasonHash;
        slot.state = SlotState.Rejected;
        task.payable_ -= 1;
        emit ResultRejected(taskId, executor, reasonHash);
    }

    /// Ends review now instead of waiting for the review deadline. Every
    /// result that is not rejected becomes payable at once, and no more slots
    /// can be claimed. Allowed only when nobody is in the middle of the work:
    /// every claimed slot has a result, or the submit deadline has passed.
    ///
    /// The customer names the counts of claimed and submitted slots they
    /// reviewed, and a time the call is good until. Slots are never given
    /// back and results never taken back, so equal counts mean the same slots
    /// and the same results: whoever holds the signature cannot land it after
    /// adding slots or results of their own, nor long after the customer
    /// meant it.
    function closeTask(bytes32 taskId, uint8 claimed, uint8 submitted, uint64 validBefore, bytes calldata signature)
        external
    {
        Task storage task = _taskOf(taskId);
        _authorize(
            task.customer,
            keccak256(abi.encode(CLOSE_TYPEHASH, taskId, claimed, submitted, validBefore)),
            signature,
            "Only the customer can close a task"
        );
        require(block.timestamp < validBefore, "The close has expired");
        require(!task.closed, "Task is already closed");
        require(
            task.claimed == claimed && task.submitted == submitted, "The task has changed since the customer reviewed it"
        );
        require(
            task.claimed == task.submitted || block.timestamp >= task.submitDeadline,
            "An executor is still working on a claimed slot"
        );
        task.closed = true;
        emit TaskClosed(taskId);
    }

    /// Once review is over, takes back the reward for every slot that was not
    /// claimed, not submitted, or rejected, at any address but the escrow's own:
    /// USDC sent there would be nobody's.
    function refund(bytes32 taskId, address recipient, bytes calldata signature) external {
        Task storage task = _taskOf(taskId);
        _authorize(
            task.customer,
            keccak256(abi.encode(REFUND_TYPEHASH, taskId, recipient)),
            signature,
            "Only the customer can take a refund"
        );
        require(task.closed || block.timestamp >= task.reviewDeadline, "Review is still open");
        require(!task.refunded, "Already refunded");
        require(task.payable_ < task.slots, "Nothing to refund");
        require(recipient != address(0), "No recipient");
        require(recipient != address(this), "The escrow cannot pay itself");

        uint256 amount = uint256(task.reward) * (task.slots - task.payable_);
        task.refunded = true;
        emit Refunded(taskId, recipient, amount);
        token.safeTransfer(recipient, amount);
    }

    // --- executor

    /// Takes a free slot in a task. A task that asks for paid results takes
    /// only a key the contract has paid at least that many times.
    function claimSlot(bytes32 taskId, address executor, bytes calldata signature) external {
        _authorize(executor, keccak256(abi.encode(CLAIM_TYPEHASH, taskId)), signature, "Not signed by the executor");
        Task storage task = _taskOf(taskId);
        require(!task.closed, "Task is closed");
        require(block.timestamp < task.claimDeadline, "Claiming is closed");
        require(task.claimed < task.slots, "No free slots");
        require(paidResults[executor] >= task.minPaid, "This key has fewer paid results than the task asks for");

        bytes32 slotId = slotIdOf(taskId, executor);
        Slot storage slot = _slots[slotId];
        require(slot.state == SlotState.None, "This key already holds a slot in the task");

        slot.executor = executor;
        slot.taskId = taskId;
        slot.state = SlotState.Claimed;
        task.claimed += 1;
        emit SlotClaimed(taskId, executor, slotId);
    }

    /// Records the hash of the result for a claimed slot.
    function submitResult(bytes32 taskId, address executor, bytes32 resultHash, bytes calldata signature) external {
        _authorize(
            executor,
            keccak256(abi.encode(SUBMIT_TYPEHASH, taskId, resultHash)),
            signature,
            "Not signed by the executor"
        );
        Task storage task = _taskOf(taskId);
        require(!task.closed, "Task is closed");
        require(block.timestamp < task.submitDeadline, "Submission is closed");
        require(resultHash != bytes32(0), "No result hash");

        Slot storage slot = _slots[slotIdOf(taskId, executor)];
        require(slot.state != SlotState.None, "No slot for this key");
        require(slot.state == SlotState.Claimed, "Result already submitted");

        slot.resultHash = resultHash;
        slot.state = SlotState.Submitted;
        task.submitted += 1;
        task.payable_ += 1;
        emit ResultSubmitted(taskId, executor, resultHash);
    }

    /// Once review is over, takes the reward for a result that was not
    /// rejected, at any address but the escrow's own. The key's count of paid
    /// results goes up by one.
    function collectPayout(bytes32 taskId, address executor, address recipient, bytes calldata signature) external {
        _authorize(
            executor,
            keccak256(abi.encode(COLLECT_TYPEHASH, taskId, recipient)),
            signature,
            "Not signed by the executor"
        );
        Task storage task = _taskOf(taskId);
        require(task.closed || block.timestamp >= task.reviewDeadline, "Review is still open");
        require(recipient != address(0), "No recipient");
        require(recipient != address(this), "The escrow cannot pay itself");

        Slot storage slot = _slots[slotIdOf(taskId, executor)];
        require(slot.state != SlotState.None, "No slot for this key");
        require(slot.state == SlotState.Submitted, "Nothing to pay for this slot");

        slot.state = SlotState.Paid;
        paidResults[executor] += 1;
        emit PayoutCollected(taskId, executor, recipient, task.reward);
        token.safeTransfer(recipient, task.reward);
    }

    // --- internals

    function _taskOf(bytes32 taskId) private view returns (Task storage task) {
        task = _tasks[taskId];
        require(task.customer != address(0), "Unknown task");
    }

    /// The signer's own call needs no signature; anyone else brings one.
    function _authorize(address signer, bytes32 structHash, bytes calldata signature, string memory refusal)
        private
        view
    {
        if (signature.length == 0) {
            require(msg.sender == signer, refusal);
        } else {
            require(
                SignatureChecker.isValidSignatureNowCalldata(signer, _hashTypedDataV4(structHash), signature), refusal
            );
        }
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}
}
