// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerTable} from "./PokerTable.sol";

contract PokerTableMatched is PokerTable {
    error BackendMatchmakingOnly();
    error InvalidMatchProposal();

    bytes32 private constant MATCH_TYPE =
        keccak256("MatchProposal(bytes32 proposalId,bytes32 roster,uint64 expiresAt)");

    constructor(QueueConfig memory queue, ProofConfig memory proof, uint64 funding, uint64 action)
        PokerTable(queue, proof, funding, action)
    {}

    function backendMatchmaking() external pure returns (bool) { return true; }

    function joinQueue(Admission calldata, bytes calldata) external pure override { revert BackendMatchmakingOnly(); }

    function finalizeMatch(uint64) external pure override { revert BackendMatchmakingOnly(); }

    function createMatchedGame(
        bytes32 proposalId,
        address[] calldata wallets,
        uint256[] calldata maxWeis,
        uint64 expiresAt,
        bytes[] calldata approvals,
        bytes calldata issuerSignature
    ) external virtual {
        bytes32 roster = keccak256(abi.encode(wallets, maxWeis));
        uint256 count = seatCount;
        if (wallets.length != count || approvals.length != count) revert InvalidMatchProposal();
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPE, keccak256("MentalPokerMatch"), keccak256("1"), block.chainid, address(this))
        );
        bytes32 digest = keccak256(abi.encodePacked(hex"1901", domain, keccak256(abi.encode(MATCH_TYPE, proposalId, roster, expiresAt))));
        if (_recover(digest, issuerSignature) != issuer) revert InvalidMatchProposal();

        bool senderSeated;
        for (uint256 i; i < count; ++i) {
            if (_recover(digest, approvals[i]) != wallets[i]) revert InvalidMatchProposal();
            if (wallets[i] == msg.sender) senderSeated = true;
        }
        if (!senderSeated) revert InvalidMatchProposal();
        _createMatch(proposalId, wallets, maxWeis, expiresAt, roster);
    }

    function _createMatch(bytes32 proposalId, address[] calldata wallets, uint256[] calldata maxWeis, uint64 expiresAt, bytes32 roster)
        internal returns (bytes32 matchId, uint256 stake)
    {
        uint256 count = seatCount;
        if (
            proposalId == 0 || usedNonces[proposalId] || block.timestamp >= expiresAt || wallets.length != count
                || maxWeis.length != count
        ) revert InvalidMatchProposal();

        (uint64 epoch,,) = currentEpoch();
        Entry[] memory entries = new Entry[](count);
        uint256 band = _stakeBand(maxWeis[0]);
        stake = maxWeis[0];
        for (uint256 i; i < count; ++i) {
            address wallet = wallets[i];
            uint256 maxWei = maxWeis[i];
            if (wallet == address(0) || _stakeBand(maxWei) != band || epoch < fundingRetryEpoch[wallet]) {
                revert InvalidMatchProposal();
            }
            bytes32 accountTag = keccak256(abi.encode(address(this), wallet));
            if (reservedWallets[wallet] || reservedAccounts[accountTag]) revert AlreadyReserved();
            reservedWallets[wallet] = true;
            reservedAccounts[accountTag] = true;
            entries[i] = Entry(wallet, accountTag, maxWei);
            if (maxWei < stake) stake = maxWei;
        }

        usedNonces[proposalId] = true;
        matchId = keccak256(abi.encode(address(this), proposalId));
        address[] memory seats = _formMatch(matchId, epoch, entries, stake);
        // The approved roster supplies the seats. Zero seed fields identify a match without a block draw.
        emit MatchFormed(matchId, epoch, seats, stake, RULES_ID, policyId, roster, 0, 0, 0);
    }

    function _stakeBand(uint256 maxWei) private view returns (uint256 i) {
        if (maxWei < minimumMaxWei() || maxWei > MAX_STAKE) revert InvalidMatchProposal();
        if (policyId == 1) return 0;
        uint256 length = bandUpperBoundsWei.length;
        while (i < length && maxWei > bandUpperBoundsWei[i]) ++i;
        if (i == length) revert InvalidMatchProposal();
    }
}
