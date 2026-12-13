// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerHandRank} from "../src/PokerHandRank.sol";

contract PokerHandRankTest {
    function testWheelLosesToSixHighAndFlushRanksCompareAllFiveCards() public pure {
        uint32 wheel = PokerHandRank.score([uint8(48), 1, 6, 11, 12, 21, 39]);
        uint32 six = PokerHandRank.score([uint8(48), 1, 6, 11, 12, 17, 39]);
        require(wheel >> 20 == 4 && six > wheel, "ace-low straight misranked");
        uint32 flush1 = PokerHandRank.score([uint8(48), 44, 24, 8, 0, 5, 41]);
        uint32 flush2 = PokerHandRank.score([uint8(48), 44, 24, 8, 4, 5, 41]);
        require(flush1 >> 20 == 5 && flush2 > flush1, "flush fifth kicker ignored");
    }

    function testTwoTriplesMakeFullHouseUsingHighestTripsAndTwoBestPairRanks() public pure {
        uint32 full = PokerHandRank.score([uint8(48), 49, 50, 44, 45, 46, 3]);
        require(full == (6 << 20) | (14 << 16) | (13 << 12), "two triples misranked");
        uint32 pairs = PokerHandRank.score([uint8(48), 49, 44, 45, 40, 41, 3]);
        require(pairs == (2 << 20) | (14 << 16) | (13 << 12) | (12 << 8), "two pair kicker misranked");
    }

    function testBoardRoyalFlushTiesUnrelatedHoleCards() public pure {
        uint8[7] memory first = [uint8(48), 44, 40, 36, 32, 1, 7];
        uint8[7] memory second = [uint8(48), 44, 40, 36, 32, 23, 19];
        require(PokerHandRank.score(first) == PokerHandRank.score(second), "royal board should tie");
    }
}
