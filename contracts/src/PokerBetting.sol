// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerHandRank} from "./PokerHandRank.sol";

library PokerBetting {
    error InvalidAction();

    enum Action { Check, Bet, Call, Raise, Fold }

    struct MatchView {
        uint8 status;
        uint16 rulesId;
        uint8 policyId;
        uint8 seatCount;
        uint64 epoch;
        uint256 stakeWei;
        address[] seats;
        uint16 fundedMask;
        uint32 handId;
        uint8 phase;
        uint32 seq;
        uint64 deadline;
        uint16 pendingMask;
        uint16 foldedMask;
        uint8 actorSeat;
        uint256 deckRoot;
        uint256[2] jointPk;
        uint256[2][] playerPks;
        uint256 pot;
        uint256[] stacks;
        uint256[] committed;
        uint8[] openedCards;
        uint8 street;
        uint256 buyInWei;
        uint16 buyInMask;
    }

    struct Round {
        uint256[] streetPaid;
        uint256[] actedAt;
        uint16 actedMask;
        uint256 target;
        uint256 minRaise;
    }

    struct Transition {
        uint8 phase;
        uint8 street;
        uint8 actorSeat;
        uint16 pendingMask;
    }

    uint8 private constant NONE = 255;
    uint8 private constant BET = 3;
    uint8 private constant BOARD_SHARES = 4;
    uint8 private constant SHOWDOWN = 5;
    uint8 private constant HAND_DONE = 6;

    function reset(Round storage m, uint8 n) public {
        m.actedMask = 0;
        m.target = 0;
        m.minRaise = 1;
        for (uint8 i; i < n; ++i) m.streetPaid[i] = 0;
    }

    function play(Round storage m, MatchView storage v, uint8 seat, uint8 kind, uint256 amount)
        public returns (Transition memory next, uint256 contribution)
    {
        uint16 pending;
        (pending, contribution) = _play(m, v, seat, kind, amount);
        if (_single(_live(v))) return (Transition(HAND_DONE, NONE, NONE, 0), contribution);
        uint16 chips = _withChips(v);
        pending &= chips;
        if (pending != 0) {
            uint8 actor = _next(pending, seat, v.seatCount);
            if (!_single(chips) || m.streetPaid[actor] != m.target) {
                return (Transition(BET, v.street, actor, pending), contribution);
            }
        }
        return (_endStreet(v, v.street), contribution);
    }

    function start(Round storage m, MatchView storage v, uint8 street) public returns (Transition memory) {
        uint16 chips = _withChips(v);
        if (chips == 0 || _single(chips)) return _endStreet(v, street);
        reset(m, v.seatCount);
        return Transition(BET, street, _next(chips, 0, v.seatCount), chips);
    }

    function _endStreet(MatchView storage v, uint8 street) private view returns (Transition memory) {
        if (street == 3) return Transition(SHOWDOWN, street, NONE, _live(v));
        return Transition(BOARD_SHARES, street + 1, NONE, _all(v.seatCount));
    }

    function _play(Round storage m, MatchView storage v, uint8 seat, uint8 kind, uint256 amount)
        private returns (uint16 pending, uint256 contribution)
    {
        uint16 bit = _bit(seat);
        uint256 paid = m.streetPaid[seat];
        uint256 stack = v.stacks[seat];
        uint256 due = m.target - paid;

        pending = v.pendingMask ^ bit;

        if (kind == uint8(Action.Fold)) {
            if (amount != 0) revert InvalidAction();
            v.foldedMask |= bit;
        } else if (kind == uint8(Action.Check)) {
            if (amount != 0 || due != 0) revert InvalidAction();
        } else if (kind == uint8(Action.Call)) {
            contribution = due < stack ? due : stack;
            if (contribution == 0 || amount != 0) revert InvalidAction();
        } else {
            bool opening = m.target == 0;
            if (kind != uint8(opening ? Action.Bet : Action.Raise) || !canRaise(m, v, seat)) revert InvalidAction();
            if (amount <= m.target || amount - paid > stack) revert InvalidAction();
            contribution = amount - paid;
            uint256 raise = amount - m.target;
            if (raise < m.minRaise && contribution != stack) revert InvalidAction();
            if (raise >= m.minRaise) m.minRaise = raise;
            m.target = amount;
            pending = _withChips(v) & ~bit;
        }

        m.actedMask |= bit;
        m.actedAt[seat] = m.target;
        m.streetPaid[seat] = paid + contribution;
        v.stacks[seat] = stack - contribution;
        v.committed[seat] += contribution;
        v.pot += contribution;
    }

    function canRaise(Round storage m, MatchView storage v, uint8 seat) public view returns (bool) {
        uint16 bit = _bit(seat);
        return (_withChips(v) & ~bit) != 0
            && ((m.actedMask & bit) == 0 || m.target - m.actedAt[seat] >= m.minRaise);
    }

    function awardShowdown(MatchView storage v, uint16 live) public {
        awardShowdown(v, live, 0);
    }

    function awardShowdown(MatchView storage v, uint16 live, uint16 forfeited) public returns (uint256 seized) {
        uint32[] memory scores = new uint32[](v.seatCount);
        uint8[7] memory cards;
        for (uint8 i; i < 5; ++i) cards[i + 2] = v.openedCards[2 * v.seatCount + i];
        for (uint8 seat; seat < v.seatCount; ++seat) {
            if ((live & _bit(seat)) == 0) continue;
            cards[0] = v.openedCards[2 * seat];
            cards[1] = v.openedCards[2 * seat + 1];
            scores[seat] = PokerHandRank.score(cards);
        }

        uint256 previous;
        uint256 left = v.pot;
        while (left != 0) {
            (uint16 winners, uint256 level, uint256 count) = _potLayer(v, scores, live, previous);
            uint256 layer = (level - previous) * count;
            // An uncalled or ineligible layer returns each surviving contribution.
            // A forfeiting contributor's share goes to the penalty pool instead.
            uint256 penalty = (level - previous) * _count(winners & forfeited);
            winners &= ~forfeited;
            if (winners != 0) split(v, winners, layer - penalty);
            seized += penalty;
            previous = level;
            left -= layer;
        }
    }

    function _potLayer(MatchView storage v, uint32[] memory scores, uint16 live, uint256 previous)
        private view returns (uint16 winners, uint256 level, uint256 count)
    {
        level = type(uint256).max;
        uint32 best;
        uint16 contributors;
        for (uint8 seat; seat < v.seatCount; ++seat) {
            uint256 stake = v.committed[seat];
            if (stake <= previous) continue;
            if (stake < level) level = stake;
            ++count;
            uint16 bit = _bit(seat);
            contributors |= bit;
            if ((live & bit) == 0 || scores[seat] < best) continue;
            if (scores[seat] > best) winners = 0;
            winners |= bit;
            best = scores[seat];
        }
        // An uncalled excess belongs to its contributor. The fallback for
        // an empty eligible layer restores each contributor's own excess.
        if (winners == 0 || count == 1) winners = contributors;
    }

    function split(MatchView storage v, uint16 winners, uint256 amount) public {
        uint256 count = _count(winners);
        uint256 each = amount / count;
        uint256 remainder = amount % count;
        for (uint8 seat; seat < v.seatCount; ++seat) {
            if ((winners & _bit(seat)) == 0) continue;
            uint256 prize = each;
            if (remainder != 0) {
                ++prize;
                --remainder;
            }
            v.stacks[seat] += prize;
        }
    }

    function _withChips(MatchView storage v) private view returns (uint16 mask) {
        mask = _live(v);
        for (uint8 i; i < v.seatCount; ++i) if (v.stacks[i] == 0) mask &= ~_bit(i);
    }

    function _live(MatchView storage v) private view returns (uint16) {
        return _all(v.seatCount) & ~v.foldedMask;
    }

    function _all(uint8 n) private pure returns (uint16) {
        return uint16((uint256(1) << n) - 1);
    }

    function _bit(uint8 seat) private pure returns (uint16) {
        return uint16(1) << seat;
    }

    function _count(uint16 mask) private pure returns (uint256 count) {
        while (mask != 0) {
            mask &= mask - 1;
            ++count;
        }
    }

    function _single(uint16 mask) private pure returns (bool) {
        return mask != 0 && (mask & (mask - 1)) == 0;
    }

    function _next(uint16 mask, uint8 previous, uint8 count) private pure returns (uint8) {
        for (uint8 step = 1; step <= count; ++step) {
            uint8 seat = (previous + step) % count;
            if ((mask & _bit(seat)) != 0) return seat;
        }
        revert InvalidAction();
    }
}
