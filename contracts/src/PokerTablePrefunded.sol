// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerTableSingle} from "./PokerTableSingle.sol";
import {PokerShowdownLock} from "./PokerShowdownLock.sol";

/// @notice Reserves one exact match before any player authorizes the game.
contract PokerTablePrefunded is PokerTableSingle {
    using PokerShowdownLock for PokerShowdownLock.Preparation;

    constructor(QueueConfig memory queue, ProofConfig memory proof, uint64 funding, uint64 action, address relay)
        PokerTableSingle(queue, proof, funding, action, relay) {}

    function preparedFunding(bytes32 id) external view returns (bytes32 roster, uint64 expiresAt) {
        PokerShowdownLock.Preparation storage p = preparations[id];
        return (p.roster, p.expiresAt);
    }

    function prepareMatch(bytes32 proposalId, address[] calldata players, uint256[] calldata maxWeis,
        uint64 expiresAt, uint128 gasCap) external
    {
        if (msg.sender != sessionRelay) revert UntrustedSessionRelay();
        if (proposalId == 0 || gasCap == 0 || usedNonces[proposalId]) revert InvalidContinuation();
        bytes32 id = keccak256(abi.encode(address(this), proposalId));
        preparations[id].prepare(players, maxWeis, expiresAt, gasCap, reservedWallets, credits, bandUpperBoundsWei);
    }

    function _needsPreparation() internal pure override returns (bool) { return true; }

    function releasePreparation(bytes32 proposalId) external {
        PokerShowdownLock.releasePreparation(preparations, proposalId, reservedWallets, credits, usedNonces);
    }
}
