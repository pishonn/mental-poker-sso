// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @dev Scores seven distinct cards encoded as rank * 4 + suit.
library PokerHandRank {
    function score(uint8[7] memory cards) public pure returns (uint32) {
        uint8[15] memory counts;
        uint16[4] memory suits;
        uint8[4] memory suitCounts;
        uint16 ranks;
        for (uint256 i; i < cards.length; ++i) {
            uint8 rank = cards[i] / 4 + 2;
            uint8 suit = cards[i] % 4;
            uint16 bit = uint16(1) << rank;
            ++counts[rank];
            ++suitCounts[suit];
            suits[suit] |= bit;
            ranks |= bit;
        }

        uint16 flush;
        for (uint256 suit; suit < 4; ++suit) {
            if (suitCounts[suit] >= 5) flush = suits[suit];
        }
        uint8 straight = _straight(flush);
        if (straight != 0) return (8 << 20) | (uint32(straight) << 16);

        uint16 pairs;
        uint8 trips;
        for (uint8 rank = 14; rank >= 2; --rank) {
            uint16 bit = uint16(1) << rank;
            if (counts[rank] == 4) return (7 << 20) | (uint32(rank) << 16) | _top(ranks ^ bit, 1, 12);
            if (counts[rank] == 3 && trips == 0) {
                trips = rank;
            } else if (counts[rank] >= 2) {
                pairs |= bit;
            }
        }
        if (trips != 0 && pairs != 0) return (6 << 20) | (uint32(trips) << 16) | _top(pairs, 1, 12);
        if (flush != 0) return (5 << 20) | _top(flush, 5, 16);
        straight = _straight(ranks);
        if (straight != 0) return (4 << 20) | (uint32(straight) << 16);
        if (trips != 0) return (3 << 20) | (uint32(trips) << 16) | _top(ranks ^ (uint16(1) << trips), 2, 12);

        uint32 pairRanks = _top(pairs, 2, 16);
        if (pairRanks == 0) return _top(ranks, 5, 16);
        uint8 highPair = uint8(pairRanks >> 16);
        uint8 lowPair = uint8((pairRanks >> 12) & 15);
        uint16 remaining = ranks ^ (uint16(1) << highPair);
        if (lowPair == 0) return (1 << 20) | pairRanks | _top(remaining, 3, 12);
        remaining ^= uint16(1) << lowPair;
        return (2 << 20) | pairRanks | _top(remaining, 1, 8);
    }

    function _straight(uint16 ranks) private pure returns (uint8) {
        if ((ranks & (1 << 14)) != 0) ranks |= 1 << 1;
        for (uint8 high = 14; high >= 5; --high) {
            if (((ranks >> (high - 4)) & 31) == 31) return high;
        }
        return 0;
    }

    function _top(uint16 ranks, uint8 count, uint8 shift) private pure returns (uint32 score_) {
        for (uint8 rank = 14; rank >= 2; --rank) {
            if ((ranks & (uint16(1) << rank)) == 0) continue;
            score_ |= uint32(rank) << shift;
            if (--count == 0) break;
            shift -= 4;
        }
    }
}
