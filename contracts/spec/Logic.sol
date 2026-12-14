// SPDX-License-Identifier: 0BSD
pragma solidity ^0.8.24;

// Truth values as 0 and 1, joined with `&` and `|`. The checks state their
// conditions this way so that a condition is one formula for the solver and
// not a fork in the program for every `&&` in it.

function isEq(uint256 a, uint256 b) pure returns (uint256 r) {
    assembly {
        r := eq(a, b)
    }
}

function isLt(uint256 a, uint256 b) pure returns (uint256 r) {
    assembly {
        r := lt(a, b)
    }
}

function isLe(uint256 a, uint256 b) pure returns (uint256 r) {
    assembly {
        r := iszero(gt(a, b))
    }
}

function isZero(uint256 a) pure returns (uint256 r) {
    assembly {
        r := iszero(a)
    }
}

function nonZero(uint256 a) pure returns (uint256 r) {
    assembly {
        r := iszero(iszero(a))
    }
}

/// `a` implies `b`, both 0 or 1.
function implies(uint256 a, uint256 b) pure returns (uint256 r) {
    assembly {
        r := or(iszero(a), b)
    }
}

function asWord(address a) pure returns (uint256) {
    return uint256(uint160(a));
}
