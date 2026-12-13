// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerBetting} from "../src/PokerBetting.sol";

contract PokerBettingTest {
    PokerBetting.MatchView private hand;
    PokerBetting.Round private round;

    function testSidePotAndUncalledExcessUseOnlyEligibleContributions() public {
        hand.seatCount = 4;
        hand.pot = 240;
        hand.committed = [uint256(50), 70, 80, 40];
        hand.stacks = [uint256(50), 30, 20, 60];
        // Quads win the main pot. A folded seat's 40 stays in the pot.
        // A pair of aces then wins the side pot, and seat 2 gets its uncalled 10.
        hand.openedCards = [0, 1, 48, 49, 44, 45, 51, 50, 2, 3, 40, 32, 25];
        PokerBetting.awardShowdown(hand, 7);
        require(hand.stacks[0] == 240, "main pot");
        require(hand.stacks[1] == 70, "side pot");
        require(hand.stacks[2] == 30, "uncalled excess");
        require(hand.stacks[3] == 60, "folded seat");
    }

    function testTiedPotRemainderGoesToLowestEligibleSeat() public {
        hand.seatCount = 3;
        hand.pot = 15;
        hand.committed = [uint256(5), 5, 5];
        hand.stacks = [uint256(0), 0, 0];
        hand.openedCards = [1, 7, 5, 11, 23, 19, 48, 44, 40, 36, 32];
        PokerBetting.awardShowdown(hand, 5);
        require(hand.stacks[0] == 8 && hand.stacks[1] == 0 && hand.stacks[2] == 7, "tie remainder");
    }

    function testEmptyEligibleLayerReturnsOnlyHonestContributionAndSeizesTheDefaultedShare() public {
        hand.seatCount = 4;
        hand.pot = 240;
        hand.committed = [uint256(50), 70, 80, 40];
        hand.stacks = [uint256(50), 0, 20, 60];
        hand.openedCards = [0, 1, 48, 49, 44, 45, 51, 50, 2, 3, 40, 32, 25];
        uint256 seized = PokerBetting.awardShowdown(hand, 1, 2);
        require(seized == 20 && hand.stacks[1] == 0, "forfeiter recovered an orphaned contribution");
        require(hand.stacks[0] == 240 && hand.stacks[2] == 50 && hand.stacks[3] == 60, "pot layers changed");
        require(hand.stacks[0] + hand.stacks[2] + hand.stacks[3] + seized == 370, "layers did not conserve funds");
    }

    function testFuzzSidePotLayersConserveWagersAndNeverCreditAForfeiter(
        uint16[4] memory amounts, uint8 liveMask, uint8 forfeitedMask
    ) public {
        hand.seatCount = 4;
        hand.openedCards = [0, 1, 48, 49, 44, 45, 51, 50, 2, 3, 40, 32, 25];
        uint16 forfeited = uint16(forfeitedMask & 15);
        uint16 eligible = uint16(liveMask & 15) & ~forfeited;
        uint256 deposits = uint256(type(uint16).max) * 4;
        for (uint8 seat; seat < 4; ++seat) {
            hand.committed.push(amounts[seat]);
            hand.pot += amounts[seat];
            hand.stacks.push(type(uint16).max - amounts[seat]);
        }
        uint256 pot = hand.pot;
        uint256 seized = PokerBetting.awardShowdown(hand, eligible, forfeited);
        uint256 distributed = seized;
        uint256 forfeitedContributions;
        for (uint8 seat; seat < 4; ++seat) {
            distributed += hand.stacks[seat];
            if ((forfeited & (uint16(1) << seat)) == 0) continue;
            require(hand.stacks[seat] == type(uint16).max - amounts[seat], "forfeiter received a pot award");
            forfeitedContributions += amounts[seat];
        }
        require(distributed == deposits && seized <= pot && seized <= forfeitedContributions, "pot created or lost funds");
        if (eligible == 0) require(seized == forfeitedContributions, "uncontested layers did not seize defaulted contributions");
    }

    function testShortAllInDoesNotReopenPriorActorButCumulativeFullRaiseDoes() public {
        hand.seatCount = 4;
        hand.pendingMask = 15;
        hand.stacks = [uint256(100), 18, 20, 100];
        hand.committed = [uint256(0), 0, 0, 0];
        round.streetPaid = [uint256(0), 0, 0, 0];
        round.actedAt = [uint256(0), 0, 0, 0];
        PokerBetting.reset(round, 4);
        PokerBetting.play(round, hand, 0, 1, 10);
        PokerBetting.play(round, hand, 1, 3, 18);
        require(!PokerBetting.canRaise(round, hand, 0), "short all-in reopened");
        require(PokerBetting.canRaise(round, hand, 2), "unacted player denied raise");
        PokerBetting.play(round, hand, 2, 3, 20);
        require(PokerBetting.canRaise(round, hand, 0), "cumulative full raise did not reopen");
    }
}
