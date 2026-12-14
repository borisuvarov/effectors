// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// The part of EIP-3009 the escrow uses: USDC moved on the strength of its
/// holder's signature, by the payee only. Circle's USDC (FiatToken 2.2) takes
/// the signature as bytes, so a contract wallet can sign through ERC-1271.
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;
}
