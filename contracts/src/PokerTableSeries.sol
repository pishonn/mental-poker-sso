// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerTableSession} from "./PokerTableSession.sol";
import {PokerShowdownLock} from "./PokerShowdownLock.sol";

/// @notice Two hands share one escrow and gas budget. The unanimous continuation
///         can restore the second hand against the first hand's funded anchor.
contract PokerTableSeries is PokerTableSession {
    error InvalidContinuation();
    uint8 public constant seriesWithdrawalVersion = 1;

    mapping(bytes32 => PokerShowdownLock.Series) private series;
    mapping(bytes32 => bytes32) public seriesRoot;
    mapping(bytes32 => PokerShowdownLock.Preparation) internal preparations;
    mapping(address => bytes32) public bettingMatch;

    constructor(QueueConfig memory queue, ProofConfig memory proof, uint64 funding, uint64 action, address relay)
        PokerTableSession(queue, proof, funding, action, relay)
    {
        if (queue.seatCount != 3) revert InvalidConfiguration();
    }

    function createSessionMatch(bytes32 proposalId, address[] calldata players, uint256[] calldata maxWeis,
        uint64 expiresAt, uint128 gasCap) public override returns (bytes32 id)
    {
        if (msg.sender != sessionRelay) revert UntrustedSessionRelay();
        if (gasCap == 0) revert InvalidContinuation();
        (uint64 epoch,,) = currentEpoch();
        id = PokerShowdownLock.openSeries(proposalId, players, maxWeis, expiresAt, bandUpperBoundsWei,
            usedNonces, reservedWallets, reservedAccounts, fundingRetryEpoch, matches, credits, epoch, actionSeconds, gasCap,
            preparations, _needsPreparation(), bettingMatch, pendingClose, _allowsFoldHandoff());
        seriesRoot[id] = id;
        series[id].current = id;
        pendingClose[id].challengeable = true;
    }

    function _needsPreparation() internal pure virtual returns (bool) { return false; }
    function _allowsFoldHandoff() internal view virtual returns (bool) { return false; }

    // Session opening funds every seat atomically. A series has no user-funding timeout.
    function _allowsUserFunding() internal pure override returns (bool) { return false; }

    function seriesState(bytes32 root) external view returns (bytes32 current, bool closed, uint256[3] memory balances) {
        PokerShowdownLock.Series storage s = series[root];
        return PokerShowdownLock.seriesBalances(s, pendingClose[s.current], matches[s.current].viewData.seats);
    }

    function continueSeries(bytes32 root, uint256[3] calldata balances) external virtual returns (bytes32 next, bool opened) {
        if (msg.sender != sessionRelay) revert UntrustedSessionRelay();
        return PokerShowdownLock.continueSeries(
            series[root], root, balances, matches, pendingClose, seriesRoot, minimumMaxWei(), actionSeconds
        );
    }

    function lockShowdown(bytes32 id, bytes calldata checkpoint) public override returns (bool) {
        PokerShowdownLock.Series storage s = series[seriesRoot[id]];
        if (s.current != id || s.closed) revert InvalidContinuation();
        return super.lockShowdown(id, checkpoint);
    }

    function finalizeClose(bytes32 id) public override {
        bytes32 root = seriesRoot[id];
        PokerShowdownLock.Series storage s = series[root];
        if (s.current != id || s.closed) revert InvalidContinuation();
        s.closed = true;
        unallocated += PokerShowdownLock.transferCarry(pendingClose[id], credits, matches[id].viewData.seats, s.carry);
        _releaseAfterFinalization(root, matches[root]);
    }

    function _releaseAfterFinalization(bytes32 root, Match storage m) internal virtual {
        _releaseSeats(root, m);
    }

    function _releaseSeats(bytes32 id, Match storage m) internal override {
        PokerShowdownLock.releaseSeriesSeats(id, m.entries, bettingMatch, reservedWallets, reservedAccounts);
        _onMatchClosed(id);
    }

    function withdrawSeries(bytes32 id) external {
        bytes32 root = seriesRoot[id];
        PokerShowdownLock.Series storage s = series[root];
        address[] storage seats = matches[id].viewData.seats;
        if (s.current != id || seats.length != 3 ||
            (msg.sender != seats[0] && msg.sender != seats[1] && msg.sender != seats[2])) revert InvalidContinuation();
        if (!s.closed) {
            finalizeClose(id);
            if (credits[msg.sender] == 0) return;
        }
        withdraw();
    }

    function _closeMatch(bytes32 id, Match storage m, uint8 kind, uint8 reason, uint16 violators) internal virtual override {
        bytes32 root = seriesRoot[id];
        if (series[root].current != id) revert InvalidContinuation();
        // A completed second hand has no continuation. A jointly certified
        // showdown binds the betting state, and settle has verified its result.
        bool certifiedLastHand = kind == 0 && id != root && pendingClose[id].checkpoint != bytes32(0);
        PokerShowdownLock.closeSeriesHand(pendingClose[id], id, m.viewData, credits, kind, reason, violators, certifiedLastHand);
        if (certifiedLastHand) finalizeClose(id);
    }

}
