// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerBetting} from "./PokerBetting.sol";

library PokerEscrow {
    uint8 private constant SHOWDOWN = 5;
    event ProtocolAborted(bytes32 indexed matchId, uint32 indexed handId, uint8 reason, address[] violators);
    event SettlementCredited(bytes32 indexed matchId, address indexed to, uint256 amount, uint8 kind);

    function abort(
        bytes32 id, PokerBetting.MatchView storage v, mapping(address => uint256) storage credits,
        uint8 reason, uint16 violators
    ) public returns (uint256 unallocated) {
        _clearDuties(v);
        uint16 recipients = v.fundedMask & ~violators;
        bool showdown = v.phase == SHOWDOWN;
        address[] memory culprits = new address[](v.seatCount);
        uint256 count;
        uint256 seized;
        for (uint8 i; i < v.seatCount; ++i) {
            uint16 bit = uint16(1) << i;
            if ((violators & bit) != 0) {
                culprits[count++] = v.seats[i];
                seized += showdown ? v.stacks[i] : v.stakeWei;
                v.stacks[i] = 0;
            } else if (!showdown) {
                v.stacks[i] = (recipients & bit) != 0 ? v.stakeWei : 0;
            }
        }
        assembly ("memory-safe") {
            mstore(culprits, count)
        }
        emit ProtocolAborted(id, v.handId, reason, culprits);
        if (showdown && v.pot != 0) seized += PokerBetting.awardShowdown(v, recipients & ~v.foldedMask, violators);
        v.pot = 0;
        if (recipients == 0) {
            creditStacks(id, v, credits, 2);
            emit SettlementCredited(id, address(0), seized, 3);
            return seized;
        }
        if (seized != 0) PokerBetting.split(v, recipients, seized);
        creditStacks(id, v, credits, 2);
    }

    function cancel(bytes32 id, PokerBetting.MatchView storage v, mapping(address => uint256) storage credits)
        public
    {
        _clearDuties(v);
        v.pot = 0;
        creditStacks(id, v, credits, 1);
    }

    function settle(
        bytes32 id, PokerBetting.MatchView storage v, mapping(address => uint256) storage credits, uint16 live
    ) public {
        if (v.pot != 0) {
            if (live != 0 && (live & (live - 1)) == 0) PokerBetting.split(v, live, v.pot);
            else PokerBetting.awardShowdown(v, live);
        }
        v.pot = 0;
        creditStacks(id, v, credits, 0);
    }

    function creditStacks(
        bytes32 id, PokerBetting.MatchView storage v, mapping(address => uint256) storage credits, uint8 kind
    ) private {
        for (uint8 i; i < v.seatCount; ++i) {
            v.committed[i] = 0;
            uint256 amount = v.stacks[i];
            if (amount == 0) continue;
            address to = v.seats[i];
            credits[to] += amount;
            emit SettlementCredited(id, to, amount, kind);
        }
    }

    function _clearDuties(PokerBetting.MatchView storage v) private {
        v.deadline = 0;
        v.pendingMask = 0;
        v.actorSeat = 255;
    }
}
