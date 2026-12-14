// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";

/// effectors — server registry and flags.
///
/// One deployment belongs to one escrow contract, and together they are one
/// shared market: the registry's address is all a server needs to join it.
/// Servers announce where they can be reached, so that any server can fetch
/// documents from the others. A server can also flag a task it refuses to
/// show. Flags are public statements: every server decides for itself whose
/// flags it acts on.
///
/// A server is known by the address of its wallet, the one that pays fees
/// for its users. Announcing is open to anyone and costs nothing but the fee.
/// An entry in this registry says nothing about whether a server can be
/// trusted.
contract EffectorsRegistry is Initializable, UUPSUpgradeable, Ownable2StepUpgradeable {
    string public constant VERSION = "effectors-registry/1";

    /// A URL longer than this is not a server address.
    uint256 public constant MAX_URL_BYTES = 200;

    struct Flag {
        bool set;
        // Reason code from the list published with the platform.
        uint8 reason;
        // Hash of an optional note kept by the flagging server; zero if none.
        bytes32 noteHash;
    }

    /// The escrow contract this registry belongs to.
    address public escrow;

    /// The block the escrow contract was deployed in: where a reader starts
    /// looking for its events.
    uint64 public startBlock;

    /// Base URL of each registered server's public API, as announced. Opaque
    /// to the contract: readers must validate it before use.
    mapping(address server => string) public urlOf;

    /// The flag id binds a task to one server, so a server holds at most one
    /// flag on a task.
    mapping(bytes32 flagId => Flag) private _flags;

    event ServerAnnounced(address indexed server, string url);
    event ServerWithdrawn(address indexed server);
    event TaskFlagged(bytes32 indexed taskId, address indexed server, uint8 reason, bytes32 noteHash);
    event TaskUnflagged(bytes32 indexed taskId, address indexed server);

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address owner_, address escrow_, uint64 startBlock_) external initializer {
        require(escrow_ != address(0), "No escrow");
        require(startBlock_ <= block.number, "Start block is in the future");
        __Ownable_init(owner_);
        __Ownable2Step_init();
        escrow = escrow_;
        startBlock = startBlock_;
    }

    function flagIdOf(bytes32 taskId, address server) public pure returns (bytes32) {
        return keccak256(abi.encode(taskId, server));
    }

    function getFlag(bytes32 taskId, address server) external view returns (Flag memory) {
        return _flags[flagIdOf(taskId, server)];
    }

    /// Adds the calling server to the registry, or changes its URL.
    function announce(string calldata url) external {
        uint256 length = bytes(url).length;
        require(length > 0 && length <= MAX_URL_BYTES, "A server URL is 1 to 200 bytes");
        urlOf[msg.sender] = url;
        emit ServerAnnounced(msg.sender, url);
    }

    /// Removes the calling server. Its flags stay on record; readers ignore
    /// flags of servers that are not registered.
    function withdraw() external {
        require(bytes(urlOf[msg.sender]).length > 0, "Server is not registered");
        delete urlOf[msg.sender];
        emit ServerWithdrawn(msg.sender);
    }

    /// Flags a task, or changes the reason of an earlier flag.
    function flagTask(bytes32 taskId, uint8 reason, bytes32 noteHash) external {
        require(bytes(urlOf[msg.sender]).length > 0, "Server is not registered");
        _flags[flagIdOf(taskId, msg.sender)] = Flag({set: true, reason: reason, noteHash: noteHash});
        emit TaskFlagged(taskId, msg.sender, reason, noteHash);
    }

    /// Takes a flag back.
    function unflagTask(bytes32 taskId) external {
        bytes32 flagId = flagIdOf(taskId, msg.sender);
        require(_flags[flagId].set, "No flag from this server on the task");
        delete _flags[flagId];
        emit TaskUnflagged(taskId, msg.sender);
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}
}
