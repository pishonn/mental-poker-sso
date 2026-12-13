// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerTableSeries} from "./PokerTableSeries.sol";
import {PokerShowdownLock} from "./PokerShowdownLock.sol";

/// @notice Each match opens one hand. A pending payout retains its own escrow
///         while the players are free to join a separate match.
contract PokerTableSingle is PokerTableSeries {
    uint8 public constant matchHandLimit = 1;

    mapping(bytes32 => bool) private releasedSeats;
    PokerShowdownLock.Cashouts private cashouts;

    constructor(QueueConfig memory queue, ProofConfig memory proof, uint64 funding, uint64 action, address relay)
        PokerTableSeries(queue, proof, funding, action, relay) {}

    function continueSeries(bytes32, uint256[3] calldata) external pure override returns (bytes32, bool) {
        revert InvalidContinuation();
    }

    function pendingCashouts(address player) external view returns (bytes32[] memory) {
        return cashouts.entries[player];
    }

    function _closeMatch(bytes32 id, Match storage m, uint8 kind, uint8 reason, uint16 violators) internal override {
        bool certified = kind == 0 && pendingClose[id].checkpoint != bytes32(0);
        PokerShowdownLock.closeSeriesHand(pendingClose[id], id, m.viewData, credits, kind, reason, violators, certified);
        if (certified) {
            finalizeClose(id);
        } else {
            PokerShowdownLock.trackCashout(cashouts, id, m.viewData.seats, true);
            _releaseOnce(id, m);
        }
    }

    function _releaseAfterFinalization(bytes32 id, Match storage m) internal override {
        PokerShowdownLock.trackCashout(cashouts, id, m.viewData.seats, false);
        _releaseOnce(id, m);
    }

    function _releaseOnce(bytes32 id, Match storage m) private {
        // Finalizing an old payout must not clear the reservation of a new match.
        if (releasedSeats[id]) {
            _onMatchClosed(id);
        } else {
            releasedSeats[id] = true;
            _releaseSeats(id, m);
        }
    }
}
