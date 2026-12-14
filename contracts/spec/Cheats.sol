// SPDX-License-Identifier: 0BSD
pragma solidity ^0.8.24;

/// The cheatcodes the checks use, as Halmos 0.3 provides them.
interface Vm {
    function assume(bool condition) external;
    function prank(address sender) external;
    function warp(uint256 time) external;
    function store(address account, bytes32 slot, bytes32 value) external;
    function load(address account, bytes32 slot) external view returns (bytes32);
}

interface Svm {
    function createUint256(string memory name) external returns (uint256);
    function createBytes32(string memory name) external returns (bytes32);
    function createAddress(string memory name) external returns (address);
    function createBool(string memory name) external returns (bool);
    function createBytes(uint256 byteSize, string memory name) external returns (bytes memory);
    function createString(uint256 byteSize, string memory name) external returns (string memory);
}

Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
Svm constant svm = Svm(0xF3993A62377BCd56AE39D773740A5390411E8BC9);
