// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerSessionRelay, ISessionPokerTable} from "./PokerSessionRelay.sol";

interface IPrefundedTable is ISessionPokerTable {
    function prepareMatch(bytes32 proposalId, address[] calldata players, uint256[] calldata maxWeis,
        uint64 expiresAt, uint128 gasCap) external;
    function releasePreparation(bytes32 proposalId) external;
}

contract PokerPrefundedRelay is PokerSessionRelay {
    uint8 public constant prefundedMatchVersion = 1;
    uint64 private constant ENROLLMENT_LIMIT = 2 hours;
    bytes32 private constant ENROLLMENT = keccak256(
        "PrefundedEnrollment(address wallet,uint256 maxWei,bytes32 nonce,uint64 expiresAt,uint128 gasCap)"
    );
    bytes32 private constant PREPARATION = keccak256("MatchProposal(bytes32 proposalId,bytes32 roster,uint64 expiresAt)");
    mapping(address => mapping(address => mapping(bytes32 => bool))) private reservedEnrollments;

    struct Permit {
        bytes32 nonce;
        uint64 expiresAt;
        bytes signature;
    }

    function releaseMatch(IPrefundedTable table, bytes32 proposalId) external nonReentrant {
        if (table.sessionRelay() != address(this)) revert InvalidProposal();
        table.releasePreparation(proposalId);
    }

    function reserveMatch(IPrefundedTable table, bytes32 proposalId, address[] calldata players, uint256[] calldata maxWeis,
        uint64 expiresAt, Permit[3] calldata permits, bytes calldata issuerSignature) external nonReentrant
    {
        address target = address(table);
        if (table.sessionRelay() != address(this) || players.length != 3 || maxWeis.length != 3 ||
            expiresAt <= block.timestamp || expiresAt > block.timestamp + ENROLLMENT_LIMIT) revert InvalidProposal();
        bytes32 domain = _domain("MentalPokerMatch", target);
        bytes32 roster = keccak256(abi.encode(players, maxWeis));
        if (_signer(domain, keccak256(abi.encode(PREPARATION, proposalId, roster, expiresAt)), issuerSignature) != table.issuer()) {
            revert InvalidProposal();
        }
        for (uint256 i; i < 3; ++i) {
            Permit calldata permit = permits[i];
            address player = players[i];
            if (permit.nonce == 0 || permit.expiresAt < expiresAt || reservedEnrollments[target][player][permit.nonce]) {
                revert InvalidAuthorization();
            }
            bytes32 statement = keccak256(abi.encode(ENROLLMENT, player, maxWeis[i], permit.nonce, permit.expiresAt, gasBudgetPerPlayer));
            if (player == address(0) || _signer(domain, statement, permit.signature) != player) revert InvalidAuthorization();
            reservedEnrollments[target][player][permit.nonce] = true;
        }
        table.prepareMatch(proposalId, players, maxWeis, expiresAt, gasBudgetPerPlayer);
    }
}
