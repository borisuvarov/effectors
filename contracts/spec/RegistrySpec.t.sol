// SPDX-License-Identifier: 0BSD
pragma solidity ^0.8.24;

import {EffectorsRegistry} from "../src/EffectorsRegistry.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {vm, svm} from "./Cheats.sol";

/// The registry (G1 to G7 of SPEC.md). A server speaks only for itself: its
/// call changes its own address and its own flags, and nobody else's.
contract RegistrySpec {
    address constant OWNER = address(0xA11CE);
    address constant ESCROW = address(0xE5C);
    // `forge inspect EffectorsRegistry storage-layout`
    uint256 constant URLS_SLOT = 1;
    uint256 constant FLAGS_SLOT = 2;
    bytes32 constant OWNER_SLOT = 0x9016d09d72d40fdae2fd8ceac6b6234c7706214fd39c1cd1e609a0528c199300;

    EffectorsRegistry registry;
    EffectorsRegistry implementation;

    // A server that calls, and another server with a flag of its own.
    address server;
    address bystander;
    bytes32 bystanderTask;
    bytes32 otherTask;
    bytes32[2] otherFlag;
    bytes32 bystanderUrl;
    bytes32[2] bystanderFlag;

    function setUp() public {
        implementation = new EffectorsRegistry();
        registry = EffectorsRegistry(
            address(
                new ERC1967Proxy(
                    address(implementation), abi.encodeCall(EffectorsRegistry.initialize, (OWNER, ESCROW, 0))
                )
            )
        );
    }

    function _flagKey(bytes32 taskId, address who) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(keccak256(abi.encode(taskId, who)), FLAGS_SLOT)));
    }

    /// A server's URL as stored, for a URL of up to 64 bytes, as the URLs of
    /// `_anyState` are: the word that holds a short one or the length of a
    /// long one, and the two words a long one fills.
    function _url(address who) internal view returns (bytes32) {
        bytes32 place = keccak256(abi.encode(who, URLS_SLOT));
        uint256 data = uint256(keccak256(abi.encode(place)));
        unchecked {
            return keccak256(
                abi.encode(
                    vm.load(address(registry), place),
                    vm.load(address(registry), bytes32(data)),
                    vm.load(address(registry), bytes32(data + 1))
                )
            );
        }
    }

    function _registered(address who) internal view returns (bool) {
        return vm.load(address(registry), keccak256(abi.encode(who, URLS_SLOT))) != 0;
    }

    /// Leaves the server unregistered, or registered with a URL kept in one
    /// storage word, or with one kept in several.
    function _maybeAnnounce(address who) internal {
        uint256 kind = svm.createUint256("kind");
        if (kind == 0) return;
        vm.prank(who);
        registry.announce(svm.createString(kind == 1 ? 23 : 40, "url"));
    }

    function _flag(bytes32 taskId, address who) internal view returns (bytes32[2] memory words) {
        uint256 key = _flagKey(taskId, who);
        unchecked {
            words[0] = vm.load(address(registry), bytes32(key));
            words[1] = vm.load(address(registry), bytes32(key + 1));
        }
    }

    function _setFlag(bytes32 taskId, address who) internal {
        uint256 key = _flagKey(taskId, who);
        unchecked {
            vm.store(address(registry), bytes32(key), svm.createBytes32("flag"));
            vm.store(address(registry), bytes32(key + 1), svm.createBytes32("note"));
        }
    }

    /// Any state of the registry around the calling server and the task it
    /// names: both servers registered or not, any flags.
    function _anyState(bytes32 taskId) internal {
        server = svm.createAddress("server");
        bystander = svm.createAddress("bystander");
        bystanderTask = svm.createBytes32("bystanderTask");
        vm.assume(bystander != server);
        otherTask = svm.createBytes32("otherTask");
        vm.assume(otherTask != taskId);
        _maybeAnnounce(bystander);
        _maybeAnnounce(server);
        _setFlag(taskId, server);
        // The calling server's flag on another task, and another server's
        // flag on any task, this one too.
        _setFlag(otherTask, server);
        _setFlag(bystanderTask, bystander);
        otherFlag = _flag(otherTask, server);
        bystanderUrl = _url(bystander);
        bystanderFlag = _flag(bystanderTask, bystander);
    }

    /// G5: nothing of another server changes, and the market the registry
    /// belongs to stays the same.
    function _othersUntouched() internal view {
        assert(_url(bystander) == bystanderUrl);
        bytes32[2] memory flag = _flag(bystanderTask, bystander);
        assert(flag[0] == bystanderFlag[0] && flag[1] == bystanderFlag[1]);
        flag = _flag(otherTask, server);
        assert(flag[0] == otherFlag[0] && flag[1] == otherFlag[1]);
        assert(registry.escrow() == ESCROW);
        assert(registry.startBlock() == 0);
        assert(registry.owner() == OWNER);
    }

    /// G1: a server announces any URL of 1 to 200 bytes, and no other; the
    /// registry then gives that URL for it.
    function _announce(uint256 length) internal {
        bytes32 taskId = svm.createBytes32("task");
        _anyState(taskId);
        bytes32[2] memory own = _flag(taskId, server);
        string memory url = svm.createString(length, "url");

        vm.prank(server);
        (bool ok,) = address(registry).call(abi.encodeCall(EffectorsRegistry.announce, (url)));

        assert(ok == (length >= 1 && length <= 200));
        if (!ok) return;
        assert(keccak256(bytes(registry.urlOf(server))) == keccak256(bytes(url)));
        bytes32[2] memory flag = _flag(taskId, server);
        assert(flag[0] == own[0] && flag[1] == own[1]);
        _othersUntouched();
    }

    function check_announce_0() public {
        _announce(0);
    }

    function check_announce_1() public {
        _announce(1);
    }

    function check_announce_31() public {
        _announce(31);
    }

    function check_announce_32() public {
        _announce(32);
    }

    function check_announce_200() public {
        _announce(200);
    }

    function check_announce_201() public {
        _announce(201);
    }

    /// G2: a registered server withdraws, and only a registered one; it is
    /// then not registered, and its flags stay on record.
    function check_withdraw() public {
        bytes32 taskId = svm.createBytes32("task");
        _anyState(taskId);
        bool was = _registered(server);
        bytes32[2] memory own = _flag(taskId, server);

        vm.prank(server);
        (bool ok,) = address(registry).call(abi.encodeCall(EffectorsRegistry.withdraw, ()));

        assert(ok == was);
        if (!ok) return;
        assert(!_registered(server));
        bytes32[2] memory flag = _flag(taskId, server);
        assert(flag[0] == own[0] && flag[1] == own[1]);
        _othersUntouched();
    }

    /// G3: a registered server flags any task, and only a registered one; the
    /// flag carries the reason and the note it gave, and its flag on another
    /// task stays as it was.
    function check_flagTask() public {
        bytes32 taskId = svm.createBytes32("task");
        _anyState(taskId);
        bool was = _registered(server);
        bytes32 url = _url(server);
        uint8 reason = uint8(svm.createUint256("reason"));
        bytes32 noteHash = svm.createBytes32("noteHash");

        vm.prank(server);
        (bool ok,) = address(registry).call(abi.encodeCall(EffectorsRegistry.flagTask, (taskId, reason, noteHash)));

        assert(ok == was);
        if (!ok) return;
        EffectorsRegistry.Flag memory flag = registry.getFlag(taskId, server);
        assert(flag.set);
        assert(flag.reason == reason);
        assert(flag.noteHash == noteHash);
        assert(_url(server) == url);
        _othersUntouched();
    }

    /// G4: a server takes back a flag it has set, and only such a flag; the
    /// flag is then gone, and its flag on another task stays as it was.
    function check_unflagTask() public {
        bytes32 taskId = svm.createBytes32("task");
        _anyState(taskId);
        bool was = registry.getFlag(taskId, server).set;
        bytes32 url = _url(server);

        vm.prank(server);
        (bool ok,) = address(registry).call(abi.encodeCall(EffectorsRegistry.unflagTask, (taskId)));

        assert(ok == was);
        if (!ok) return;
        bytes32[2] memory flag = _flag(taskId, server);
        assert(flag[0] == 0 && flag[1] == 0);
        assert(_url(server) == url);
        _othersUntouched();
    }

    /// G6: the code and the ownership change only by the owner's call.
    function check_onlyOwner() public {
        address owner = svm.createAddress("owner");
        vm.store(address(registry), OWNER_SLOT, bytes32(uint256(uint160(owner))));
        address caller = svm.createAddress("caller");
        vm.assume(caller != owner);
        address target = svm.createAddress("target");

        vm.prank(caller);
        (bool ok,) = address(registry).call(abi.encodeCall(UUPSUpgradeable.upgradeToAndCall, (target, "")));
        assert(!ok);
        vm.prank(caller);
        (ok,) = address(registry).call(abi.encodeCall(Ownable2StepUpgradeable.transferOwnership, (target)));
        assert(!ok);
        vm.prank(caller);
        (ok,) = address(registry).call(abi.encodeCall(OwnableUpgradeable.renounceOwnership, ()));
        assert(!ok);
    }

    /// G7: a registry is tied to its escrow once.
    function check_initializedOnce() public {
        address caller = svm.createAddress("caller");
        bytes memory data = abi.encodeCall(
            EffectorsRegistry.initialize,
            (svm.createAddress("owner"), svm.createAddress("escrow"), uint64(svm.createUint256("startBlock")))
        );
        vm.prank(caller);
        (bool ok,) = address(registry).call(data);
        assert(!ok);
        vm.prank(caller);
        (ok,) = address(implementation).call(data);
        assert(!ok);
    }
}
