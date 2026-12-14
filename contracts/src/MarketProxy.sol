// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

// Both contracts of a market sit behind a standard ERC-1967 proxy, so that
// the holder of the upgrade key can replace their code without moving the
// market to new addresses.
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
