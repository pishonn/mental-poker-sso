// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerBetting} from "../src/PokerBetting.sol";
import {PokerTable} from "../src/PokerTable.sol";
import {PokerMatchmaking} from "../src/PokerMatchmaking.sol";
import {PokerShareBatch} from "../src/PokerShareBatch.sol";
import {PokerBabyJub} from "../src/PokerBabyJub.sol";
import {Groth16Proofs} from "../src/Groth16Proofs.sol";
import {
    ISyntheticCryptoVectors, ISyntheticLaterShuffleVectors
} from "./Groth16Evm.t.sol";
import {PoseidonFixtures} from "./PoseidonFixtures.sol";
import {ISyntheticShareBatches, ISyntheticShareRoundVectors} from "./PokerShareRound.t.sol";

interface VmTable {
    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }

    function getCode(string calldata artifactPath) external returns (bytes memory);
    function chainId(uint256) external;
    function roll(uint256) external;
    function warp(uint256) external;
    function getBlockTimestamp() external view returns (uint256);
    function setBlockhash(uint256 number, bytes32 blockHash) external;
    function addr(uint256 privateKey) external returns (address);
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8, bytes32, bytes32);
    function prank(address sender) external;
    function etch(address account, bytes calldata code) external;
    function deal(address account, uint256 balance) external;
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata reason) external;
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory);
}

contract ReenteringPlayer {
    PokerTable private immutable table;
    bool public reentryRejected;
    bool private rejectTransfer;

    constructor(PokerTable table_) { table = table_; }

    function take(bool reject) external {
        rejectTransfer = reject;
        table.withdraw();
    }

    receive() external payable {
        if (rejectTransfer) revert();
        (bool ok, bytes memory reason) = address(table).call(abi.encodeCall(PokerTable.withdraw, ()));
        reentryRejected = !ok && bytes4(reason) == PokerTable.ReentrantWithdrawal.selector;
    }
}

contract ForcedEther {
    constructor(address payable target) payable { selfdestruct(target); }
}

contract PokerTableTest {
    VmTable private constant VM = VmTable(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant ISSUER_KEY = 0xA11CE; // DEV ONLY synthetic signer.
    uint256 private constant STAKE = 101;
    uint256 private constant MIN_STAKE = 0.001 ether;
    address private constant TABLE = 0x1111111111111111111111111111111111111111;
    bytes32 private constant ID = 0x69fd320045040b374b02f6609e831bce06ae930634c4a7a747464a87b0f1339e;
    PokerTable private table;
    PokerTable.ProofConfig private dependencies;
    ISyntheticCryptoVectors private vectors;
    ISyntheticLaterShuffleVectors private later;
    ISyntheticShareRoundVectors private rounds;
    ISyntheticShareBatches private late;

    function setUp() public {
        VM.chainId(31337);
        VM.roll(100);
        VM.warp(10_000);
        address hash2 = PoseidonFixtures.hash2();
        dependencies = PokerTable.ProofConfig(
            hash2,
            PoseidonFixtures.hash5(hash2),
            _artifact("keyOwnershipVerifier.sol:KeyOwnershipVerifier"),
            _artifact("shuffleVerifier.sol:ShuffleVerifier"),
            _artifact("decryptShareVerifier.sol:DecryptShareVerifier")
        );
        PokerTable deployed = _newTable(new uint256[](0));
        require(address(deployed).code.length <= 24_576, "table exceeds deployment size");
        // Fixed chain/table coordinates used to produce real, replay-bound fixtures.
        VM.etch(TABLE, address(deployed).code);
        table = PokerTable(TABLE);
        vectors = ISyntheticCryptoVectors(_artifact("SyntheticCryptoVectors.sol:SyntheticCryptoVectors"));
        later = ISyntheticLaterShuffleVectors(_artifact("SyntheticLaterShuffleVectors.sol:SyntheticLaterShuffleVectors"));
        rounds = ISyntheticShareRoundVectors(_artifact("SyntheticShareRoundVectors.sol:SyntheticShareRoundVectors"));
        late = ISyntheticShareBatches(_artifact("SyntheticLateShareVectors.sol:SyntheticLateShareVectors"));
    }

    function testRealProofsFromMatchingThroughEscrowShowdownAndWithdrawal() public {
        VM.recordLogs();
        _throughHoles();
        _checkDeckHistory(VM.getRecordedLogs());
        PokerBetting.MatchView memory v = table.getMatch(ID);
        require(v.phase == 3 && v.actorSeat == 1 && v.seq == 6, "initial betting state");
        for (uint8 i; i < 11; ++i) require(v.openedCards[i] == 255, "premature public card");
        PokerShareBatch.ShareSubmission[] memory owner = _batch(late, 12);
        VM.expectRevert(PokerTable.InvalidPhase.selector);
        VM.prank(_player(0));
        table.reveal(ID, v.seq, owner);

        VM.expectRevert(PokerTable.IneligibleActor.selector);
        VM.prank(_player(0));
        table.act(ID, 6, 0, 0);
        _act(1, 6, 4, 0);
        VM.expectRevert(PokerTable.InvalidAction.selector);
        VM.prank(_player(2));
        table.act(ID, 7, 1, STAKE + 1);
        _act(2, 7, 1, STAKE);
        _act(0, 8, 2, 0);
        v = table.getMatch(ID);
        require(v.pot == STAKE * 2 && v.pendingMask == 7 && v.foldedMask == 2, "fold and all-in accounting");

        _post(0, 9, _batch(rounds, 3));
        _post(2, 9, _batch(rounds, 5));
        require(table.getMatch(ID).openedCards[6] == 255, "board opened without folded contributor");
        _post(1, 9, _batch(rounds, 4));
        for (uint8 i; i < 3; ++i) _post(i, 10, _batch(late, 6 + i));
        for (uint8 i; i < 3; ++i) _post(i, 11, _batch(late, 9 + i));

        v = table.getMatch(ID);
        require(v.phase == 5 && v.seq == 12 && v.pendingMask == 5, "showdown duties");
        VM.expectRevert(PokerTable.IneligibleActor.selector);
        VM.prank(_player(1));
        table.reveal(ID, 12, owner);
        VM.prank(_player(0));
        require(table.reveal(ID, 12, owner), "first reveal did not report acceptance");
        PokerShareBatch.ShareSubmission[] memory other = _batch(late, 13);
        VM.prank(_player(2));
        require(table.reveal(ID, 12, other), "last reveal did not report acceptance");

        v = table.getMatch(ID);
        require(v.phase == 6 && v.pot == STAKE * 2 && v.deadline == 0, "hand not ready");
        for (uint8 i; i < 11; ++i) {
            uint8 expected = i == 2 || i == 3 ? 255 : rounds.cardAt(i);
            require(v.openedCards[i] == expected, "wrong opening or folded card leaked");
        }
        table.settle(ID);
        v = table.getMatch(ID);
        require(v.status == 3 && v.pot == 0 && v.committed[0] == 0, "settlement not final");
        require(table.credits(_player(1)) == STAKE, "fold confiscated balance");
        // The keyed fixture gives seat 0 a pair of fives and seat 2 a pair of fours.
        require(table.credits(_player(0)) == STAKE * 2 && table.credits(_player(2)) == 0, "wrong winner");
        VM.expectRevert(PokerTable.InvalidPhase.selector);
        table.settle(ID);
        for (uint8 i; i < 2; ++i) {
            VM.prank(_player(i));
            table.withdraw();
            VM.expectRevert(PokerTable.NothingToWithdraw.selector);
            VM.prank(_player(i));
            table.withdraw();
        }
        require(address(table).balance == 0, "settlement did not conserve funds");
    }

    function testOnlyCurrentActorCanTriggerInvalidProofConfiscation() public {
        _formAndFund();
        (uint256[4] memory signals, bytes memory proof) = vectors.key();
        uint256[2] memory key = [signals[1], signals[2]];
        VM.expectRevert(PokerTable.StaleSequence.selector);
        VM.prank(_player(1));
        table.registerKey(ID, 0, key, proof);
        VM.expectRevert(PokerTable.IneligibleActor.selector);
        table.registerKey(ID, 1, key, proof);
        VM.expectRevert(abi.encodeWithSelector(Groth16Proofs.MalformedProofLength.selector, 1));
        VM.prank(_player(1));
        table.registerKey(ID, 1, key, hex"01");
        VM.expectRevert(Groth16Proofs.InsufficientVerificationGas.selector);
        VM.prank(_player(0));
        table.registerKey{gas: 500_000}(ID, 1, key, proof);
        require(table.getMatch(ID).pendingMask == 7 && table.getMatch(ID).status == 2, "a precheck changed state");

        // Valid proof belonging to another actor, submitted by an obligated seat.
        VM.prank(_player(1));
        require(!table.registerKey(ID, 1, key, proof), "normal return concealed verifier false");
        require(table.getMatch(ID).status == 4 && table.credits(_player(1)) == 0, "wrong proof outcome");
        require(table.credits(_player(0)) == 152 && table.credits(_player(2)) == 151, "incorrect penalty remainder");
    }

    function testProofEventsPreserveKeyAndShuffleSignals() public {
        _formAndFund();
        (uint256[4] memory key, bytes memory keyProof) = vectors.key();
        (uint256[4] memory second, bytes memory secondProof) = later.secondKey();
        (uint256[4] memory third, bytes memory thirdProof) = later.thirdKey();
        VM.recordLogs();
        VM.prank(_player(0));
        require(table.registerKey(ID, 1, [key[1], key[2]], keyProof), "real key rejected");
        uint256[] memory keySignals = new uint256[](key.length);
        for (uint256 i; i < key.length; ++i) keySignals[i] = key[i];
        _checkProofEvent(VM.getRecordedLogs(), 0, 1, 1, keySignals, keyProof);

        VM.prank(_player(1));
        require(table.registerKey(ID, 1, [second[1], second[2]], secondProof), "second key rejected");
        VM.prank(_player(2));
        require(table.registerKey(ID, 1, [third[1], third[2]], thirdProof), "third key rejected");
        (uint256[6] memory shuffle, bytes memory shuffleProof) = vectors.shuffle();
        require(table.getMatch(ID).deckRoot == shuffle[1], "initial public root differs from verified statement");
        uint256[208] memory deck = vectors.shuffledDeck();
        VM.recordLogs();
        VM.prank(_player(0));
        require(table.submitShuffle(ID, 2, deck, shuffleProof), "real shuffle rejected");
        require(table.getMatch(ID).deckRoot == shuffle[2], "stored root differs from verified statement");
        uint256[] memory shuffleSignals = new uint256[](shuffle.length);
        for (uint256 i; i < shuffle.length; ++i) shuffleSignals[i] = shuffle[i];
        _checkProofEvent(VM.getRecordedLogs(), 1, 2, 2, shuffleSignals, shuffleProof);
    }

    function testRejectedSecondShufflePreservesAcceptedRootAndPublishesNoAcceptance() public {
        _registerKeys();
        (uint256[6] memory first, bytes memory firstProof) = vectors.shuffle();
        uint256[208] memory firstDeck = vectors.shuffledDeck();
        VM.prank(_player(0));
        require(table.submitShuffle(ID, 2, firstDeck, firstProof), "first shuffle rejected");
        (uint256[6] memory second, bytes memory secondProof) = later.secondShuffle();
        require(table.getMatch(ID).deckRoot == first[2] && first[2] == second[1], "wrong predecessor root");

        // Keep legitimate field coordinates and the correct proof for this
        // actor and sequence. Change only the ordering of the last two cards.
        uint256[208] memory deck = later.secondDeck();
        for (uint256 i = 200; i < 204; ++i) (deck[i], deck[i + 4]) = (deck[i + 4], deck[i]);
        VM.recordLogs();
        VM.prank(_player(1));
        require(!table.submitShuffle(ID, 3, deck, secondProof), "modified deck accepted");
        VmTable.Log[] memory logs = VM.getRecordedLogs();

        PokerBetting.MatchView memory afterFault = table.getMatch(ID);
        require(afterFault.status == uint8(PokerTable.Status.Aborted) && afterFault.pendingMask == 0, "fault not final");
        require(afterFault.deckRoot == first[2] && afterFault.seq == 3, "rejected shuffle rewrote history");
        _checkPayouts(152, 0, 151);

        uint256 aborts;
        for (uint256 i; i < logs.length; ++i) {
            VmTable.Log memory entry = logs[i];
            if (entry.emitter != TABLE || entry.topics.length == 0) continue;
            bytes32 signature = entry.topics[0];
            require(
                signature != PokerTable.DeckAccepted.selector && signature != PokerTable.DeckPublished.selector
                    && signature != PokerTable.ProofAccepted.selector,
                "rejected shuffle published acceptance"
            );
            if (signature != PokerTable.ProtocolAborted.selector) continue;
            (uint8 reason, address[] memory culprits) = abi.decode(entry.data, (uint8, address[]));
            require(entry.topics[1] == ID && uint256(entry.topics[2]) == 1, "wrong aborted hand");
            require(reason == 1 && culprits.length == 1 && culprits[0] == _player(1), "wrong attributed shuffle fault");
            ++aborts;
        }
        require(aborts == 1, "expected one shuffle abort");
    }

    function testTimeoutAtDeadlineConfiscatesAllPendingSeatsAndCannotRepeat() public {
        _formAndFund();
        (uint256[4] memory signals, bytes memory proof) = vectors.key();
        VM.prank(_player(0));
        table.registerKey(ID, 1, [signals[1], signals[2]], proof);
        uint64 deadline = table.getMatch(ID).deadline;
        VM.warp(deadline - 1);
        VM.expectRevert(PokerTable.TimeoutNotReady.selector);
        table.claimTimeout(ID);
        VM.warp(deadline);
        VM.expectRevert(PokerTable.DeadlinePassed.selector);
        VM.prank(_player(2));
        table.registerKey(ID, 1, [signals[1], signals[2]], proof);
        table.claimTimeout(ID);
        require(table.credits(_player(0)) == STAKE * 3, "multiple faults not combined");
        require(table.credits(_player(1)) == 0 && table.credits(_player(2)) == 0, "culprit received credit");
        VM.expectRevert(PokerTable.InvalidPhase.selector);
        table.claimTimeout(ID);
    }

    function testAllSeatsMissKeyRegistrationAndCanWithdrawDeposits() public {
        _formAndFund();
        VM.warp(table.getMatch(ID).deadline);
        table.claimTimeout(ID);
        require(table.getMatch(ID).status == uint8(PokerTable.Status.Cancelled), "match was not cancelled");
        _checkPayouts(STAKE, STAKE, STAKE);
        for (uint8 i; i < 3; ++i) {
            address player = _player(i);
            require(!table.reservedWallets(player), "seat was not released");
            uint256 before = player.balance;
            VM.prank(player);
            table.withdraw();
            require(player.balance == before + STAKE, "player did not receive the full deposit");
        }
        require(address(table).balance == 0, "refunded deposits remain locked");
    }

    function testAllSeatsMissPreBetHoleSharesAndRecoverDeposits() public {
        _throughShuffles();
        PokerBetting.MatchView memory v = table.getMatch(ID);
        require(v.phase == uint8(PokerTable.Phase.HoleShares) && v.pendingMask == 7, "wrong pre-betting phase");
        VM.warp(v.deadline);
        VM.recordLogs();
        table.claimTimeout(ID);
        VmTable.Log[] memory logs = VM.getRecordedLogs();
        require(logs[0].topics[0] == PokerTable.MatchCancelled.selector && logs[0].topics[1] == ID, "missing cancellation");
        require(abi.decode(logs[0].data, (uint8)) == 3, "wrong cancellation reason");
        _checkPayouts(STAKE, STAKE, STAKE);
    }

    function testAllSeatsMissBoardSharesAfterWagersRemainUnallocated() public {
        _throughAllInFlop();
        PokerBetting.MatchView memory v = table.getMatch(ID);
        require(v.phase == uint8(PokerTable.Phase.BoardShares) && v.pot > 0 && v.pendingMask == 7, "wrong post-betting phase");
        VM.warp(v.deadline);
        table.claimTimeout(ID);
        require(table.getMatch(ID).status == uint8(PokerTable.Status.Aborted), "post-betting match was cancelled");
        require(table.unallocated() == STAKE * 3 && address(table).balance == STAKE * 3, "lost no-recipient balance");
        for (uint8 i; i < 3; ++i) require(table.credits(_player(i)) == 0, "culprit received funds");
    }

    function testBettingTimeoutAutoFoldsPreservesPotAndRetainsBoardDuty() public {
        _throughHoles();
        _act(1, 6, 1, 10);
        _act(2, 7, 3, 20);
        _act(0, 8, 2, 0);
        require(table.getMatch(ID).pot == 50 && table.getMatch(ID).actorSeat == 1, "wrong pending bet");
        VM.warp(table.getMatch(ID).deadline);
        VM.recordLogs();
        table.claimTimeout(ID);

        PokerBetting.MatchView memory v = table.getMatch(ID);
        require(v.status == 2 && v.phase == 4 && v.street == 1 && v.seq == 10, "auto-fold did not advance street");
        require(v.pot == 50 && v.committed[1] == 10 && v.committed[2] == 20, "auto-fold changed wagers");
        require(v.foldedMask == 2 && v.pendingMask == 7 && v.stacks[1] == STAKE - 10, "auto-fold removed balance or board duty");
        for (uint8 i; i < 3; ++i) require(table.credits(_player(i)) == 0, "auto-fold credited a penalty");
        VmTable.Log[] memory logs = VM.getRecordedLogs();
        require(logs.length == 2 && logs[0].topics[3] == bytes32(uint256(uint160(_player(1)))), "wrong fold actor");
        (uint32 seq, uint8 kind, uint256 amount, uint256 pot) = abi.decode(logs[0].data, (uint32, uint8, uint256, uint256));
        require(seq == 9 && kind == 4 && amount == 0 && pot == 50, "wrong fold event");
    }

    function testBettingTimeoutLeavesOneWinnerAndSettlesAlreadyCommittedWagers() public {
        _throughHoles();
        _act(1, 6, 1, 10);
        _act(2, 7, 2, 0);
        _act(0, 8, 3, 20);
        _act(1, 9, 4, 0);
        uint64 deadline = table.getMatch(ID).deadline;
        VM.warp(deadline);
        VM.expectRevert(PokerTable.DeadlinePassed.selector);
        VM.prank(_player(2));
        table.act(ID, 10, 2, 0);
        table.claimTimeout(ID);
        PokerBetting.MatchView memory v = table.getMatch(ID);
        require(v.phase == 6 && v.foldedMask == 6 && v.pot == 40, "expected one winner before settlement");
        table.settle(ID);
        _checkPayouts(STAKE + 20, STAKE - 10, STAKE - 10);
    }

    function testShowdownLoserTimeoutCannotRedirectContestedPotToFoldedSeat() public {
        _throughAllInFlop();
        _throughRemainingBoard();
        PokerShareBatch.ShareSubmission[] memory winner = _batch(late, 13);
        VM.prank(_player(2));
        require(table.reveal(ID, 12, winner), "winning reveal failed");
        VM.warp(table.getMatch(ID).deadline);
        table.claimTimeout(ID);
        require(table.getMatch(ID).status == 4, "showdown timeout did not end the hand");
        _checkPayouts(0, STAKE, STAKE * 2);
    }

    function testFalseShowdownProofPreservesOtherRevealerDutyAndPot() public {
        _throughAllInFlop();
        _throughRemainingBoard();
        PokerShareBatch.ShareSubmission[] memory owner = _batch(late, 12);
        PokerShareBatch.ShareSubmission[] memory winner = _batch(late, 13);
        owner[0].proof = winner[0].proof;
        uint64 deadline = table.getMatch(ID).deadline;
        VM.prank(_player(0));
        require(!table.reveal(ID, 12, owner), "context-mismatched proof accepted");
        PokerBetting.MatchView memory v = table.getMatch(ID);
        require(v.status == 2 && v.phase == 5 && v.pendingMask == 5, "unproven seats changed");
        require(table.showdownForfeitures(ID) == 1, "false proof seat was not forfeited");
        require(v.pot == STAKE * 2 && v.seq == 12 && v.deadline == deadline, "pot or proof context changed");
        require(v.openedCards[0] == 255 && v.openedCards[1] == 255, "false proof opened cards");
        PokerShareBatch.ShareSubmission[] memory retry = _batch(late, 12);
        VM.expectRevert(PokerTable.IneligibleActor.selector);
        VM.prank(_player(0));
        table.reveal(ID, 12, retry);
        VM.prank(_player(2));
        require(table.reveal(ID, 12, winner), "honest proof rejected after fault");
        require(table.getMatch(ID).status == 4, "late fault did not settle");
        _checkPayouts(0, STAKE, STAKE * 2);
    }

    function testFoldedLastBoardContributorTimeoutVoidsUnresolvableHand() public {
        _throughAllInFlop();
        PokerShareBatch.ShareSubmission memory lastShare = _batch(rounds, 4)[0];
        PokerShareBatch.ShareSubmission[] memory first = _batch(rounds, 3);
        PokerShareBatch.ShareSubmission[] memory second = _batch(rounds, 5);
        _post(0, 9, first);
        _post(2, 9, second);
        PokerBetting.MatchView memory v = table.getMatch(ID);
        require(v.pendingMask == 2 && v.openedCards[6] == 255 && v.pot == STAKE * 2, "last share was unnecessary");
        uint256[2][] memory observedAndOwn = new uint256[2][](3);
        observedAndOwn[0] = first[0].share;
        observedAndOwn[1] = second[0].share;
        observedAndOwn[2] = lastShare.share;
        require(lastShare.index == 6 && PokerBabyJub.openCard(
            [lastShare.ciphertext[2], lastShare.ciphertext[3]], observedAndOwn
        ) == rounds.cardAt(6), "last contributor could not open the synthetic card locally");
        VM.warp(v.deadline);
        table.claimTimeout(ID);
        require(table.getMatch(ID).status == 4 && table.getMatch(ID).openedCards[6] == 255, "unopened board adjudicated");
        _checkPayouts(152, 0, 151);
    }

    function testAllLiveShowdownDefaultsDoNotLetEitherReceiveThePot() public {
        _throughAllInFlop();
        _throughRemainingBoard();
        VM.warp(table.getMatch(ID).deadline);
        table.claimTimeout(ID);
        _checkPayouts(0, STAKE * 3, 0);
    }

    function testShowdownTimeoutCombinesEarlierFalseProofAndRemainingDefault() public {
        _throughAllInFlop();
        _throughRemainingBoard();
        PokerShareBatch.ShareSubmission[] memory owner = _batch(late, 12);
        owner[0].proof = _batch(late, 13)[0].proof;
        VM.prank(_player(0));
        require(!table.reveal(ID, 12, owner), "context-mismatched proof accepted");
        VM.warp(table.getMatch(ID).deadline);
        table.claimTimeout(ID);
        _checkPayouts(0, STAKE * 3, 0);
    }

    function testFundingFailureOnlyRefundsPaidAmountAndWithdrawalIsReentrySafe() public {
        ReenteringPlayer recipient = new ReenteringPlayer(table);
        _join(table, address(recipient), 1, 101, 1);
        _join(table, _player(1), 2, 102, 2);
        _join(table, _player(2), 3, 103, 3);
        _finalize(table, 1, 6);

        VM.deal(address(recipient), STAKE);
        VM.expectRevert(PokerTable.InvalidStake.selector);
        VM.prank(address(recipient));
        table.fundMatch{value: STAKE - 1}(ID);
        VM.prank(address(recipient));
        table.fundMatch{value: STAKE}(ID);
        VM.warp(table.getMatch(ID).deadline);
        table.claimTimeout(ID);
        require(table.getMatch(ID).status == 5, "funding timeout did not cancel");
        require(table.credits(address(recipient)) == STAKE && !table.reservedWallets(address(recipient)), "refund wrong");
        require(table.credits(_player(1)) == 0 && table.credits(_player(2)) == 0, "unpaid seat credited");
        VM.expectRevert(PokerTable.WithdrawalFailed.selector);
        recipient.take(true);
        require(table.credits(address(recipient)) == STAKE, "failed transfer destroyed refund");
        recipient.take(false);
        require(recipient.reentryRejected() && address(recipient).balance == STAKE, "reentry was not rejected");
        require(address(table).balance == 0, "refund did not conserve funds");
    }

    function testFuzzTwoMatchesKeepRefundsAndForcedEtherSeparate(uint96 depositA, uint96 depositB, uint96 extra) public {
        uint256 firstStake = uint256(depositA) + 1;
        uint256 secondStake = uint256(depositB) + 1;
        uint256 surplus = uint256(extra) + 1;
        ReenteringPlayer first = new ReenteringPlayer(table);
        address second = address(0x5100);
        bytes32 firstId = _formAndPartiallyFund(address(first), 100, firstStake);
        uint64 firstDeadline = table.getMatch(firstId).deadline;
        VM.warp(firstDeadline - 1);
        bytes32 secondId = _formAndPartiallyFund(second, 200, secondStake);
        require(firstId != secondId && address(table).balance == firstStake + secondStake, "escrows did not overlap");
        VM.deal(address(this), surplus);
        new ForcedEther{value: surplus}(payable(address(table)));
        require(table.unallocated() == 0, "forced funds entered the penalty ledger");

        VM.warp(firstDeadline);
        table.claimTimeout(firstId);
        require(table.getMatch(secondId).status == 1 && table.credits(second) == 0, "refund touched the other match");
        VM.expectRevert(PokerTable.WithdrawalFailed.selector);
        first.take(true);
        require(table.credits(address(first)) == firstStake && address(table).balance == firstStake + secondStake + surplus,
            "failed withdrawal changed the accounting");

        VM.warp(table.getMatch(secondId).deadline);
        table.claimTimeout(secondId);
        require(table.credits(second) == secondStake && table.credits(address(first)) == firstStake,
            "credits crossed match boundaries");
        first.take(false);
        require(address(first).balance == firstStake && first.reentryRejected(), "first refund was not paid once");
        VM.prank(second);
        table.withdraw();
        require(second.balance == secondStake && table.credits(second) == 0 && table.credits(address(first)) == 0,
            "refunds or credit balances changed");
        require(address(table).balance == surplus && table.unallocated() == 0, "withdrawals consumed the forced surplus");
    }

    function testAdmissionReplayDuplicatesAndCrossTableSignatureAreRejected() public {
        PokerMatchmaking.Admission memory a = _admission(_player(0), 1, STAKE, 11);
        require(
            table.admissionDigest(a) == 0xd02cf121765eabdd6c897d9a747284deab666ab02ccd2b4aedb3e5aa9e25d57e,
            "digest differs from the EIP-712 issuer"
        );
        bytes memory signature = _sign(table, a);
        VM.expectRevert(PokerMatchmaking.InvalidAdmission.selector);
        VM.prank(_player(1));
        table.joinQueue(a, signature);
        PokerTable other = _newTable(new uint256[](0));
        VM.expectRevert(PokerMatchmaking.InvalidAdmission.selector);
        VM.prank(_player(0));
        other.joinQueue(a, signature);
        VM.prank(_player(0));
        table.joinQueue(a, signature);
        VM.expectRevert(PokerMatchmaking.InvalidAdmission.selector);
        VM.prank(_player(0));
        table.joinQueue(a, signature);

        a = _admission(_player(1), 1, STAKE, 12);
        signature = _sign(table, a);
        VM.expectRevert(PokerMatchmaking.AlreadyReserved.selector);
        VM.prank(_player(1));
        table.joinQueue(a, signature);
        a = _admission(_player(0), 2, STAKE, 13);
        signature = _sign(table, a);
        VM.expectRevert(PokerMatchmaking.AlreadyReserved.selector);
        VM.prank(_player(0));
        table.joinQueue(a, signature);
    }

    function testAccountCanChangeWalletAfterReleaseButAdmissionNonceStaysUsed() public {
        address original = _player(0);
        address replacement = _player(1);
        _join(table, original, 1, STAKE, 11);
        _finalize(table, 1, 37);
        require(!table.reservedWallets(original) && !table.reservedAccounts(bytes32(uint256(1))), "account still reserved");
        require(table.usedNonces(bytes32(uint256(11))), "released nonce became reusable");

        // Check replay independently from the epoch check with the same nonce in epoch 2.
        _rejectJoin(table, replacement, 1, STAKE, 11);
        PokerMatchmaking.Admission memory expired = _admission(replacement, 1, STAKE, 12);
        expired.epoch = 2;
        expired.expiresAt = uint64(VM.getBlockTimestamp());
        bytes memory signature = _sign(table, expired);
        VM.expectRevert(PokerMatchmaking.InvalidAdmission.selector);
        VM.prank(replacement);
        table.joinQueue(expired, signature);
        require(!table.usedNonces(expired.nonce), "expired ticket consumed nonce");

        _join(table, replacement, 1, STAKE, 13);
        require(table.reservedWallets(replacement) && table.reservedAccounts(bytes32(uint256(1))), "replacement not reserved");
        require(!table.reservedWallets(original), "original wallet reserved again");
    }

    function testFixedBandsReleaseUnselectedPlayersAndRejectRedraw() public {
        uint256[] memory bands = new uint256[](2);
        bands[0] = MIN_STAKE + 100;
        bands[1] = MIN_STAKE + 200;
        PokerTable target = _newTable(bands);
        _join(target, address(11), 11, MIN_STAKE + 100, 11);
        _join(target, address(12), 12, MIN_STAKE + 101, 12);
        _join(target, address(13), 13, MIN_STAKE + 175, 13);
        _join(target, address(14), 14, MIN_STAKE + 200, 14);
        _rejectJoin(target, address(15), 15, MIN_STAKE + 201, 15);
        _rejectJoin(target, address(16), 16, MIN_STAKE - 1, 16);
        _finalize(target, 1, 37);
        bytes32 id = keccak256(abi.encode(address(target), uint64(1), uint16(0)));
        PokerBetting.MatchView memory v = target.getMatch(id);
        require(v.stakeWei == MIN_STAKE + 101 && v.policyId == 2 && v.seats.length == 3, "band or common stake mismatch");
        require(!target.reservedWallets(address(11)) && !target.reservedWallets(address(15)), "unmatched seats stuck");
        require(!target.reservedAccounts(bytes32(uint256(11))) && !target.usedNonces(bytes32(uint256(15))), "bad queue bookkeeping");
        for (uint8 i; i < 3; ++i) require(uint160(v.seats[i]) >= 12 && uint160(v.seats[i]) <= 14, "seat outside band");
        VM.expectRevert(PokerMatchmaking.EpochAlreadyFinalized.selector);
        target.finalizeMatch(1);
    }

    function testFundingDefaultCooldownReleasesReservationsAndBindsWalletAndAccount() public {
        uint256[] memory bands = new uint256[](1);
        bands[0] = MIN_STAKE;
        PokerTable target = _newTable(bands);
        for (uint8 i = 1; i <= 3; ++i) _join(target, address(uint160(i + 10)), i, MIN_STAKE, i);
        _finalize(target, 1, 37);
        bytes32 id = keccak256(abi.encode(address(target), uint64(1), uint16(0)));
        require(target.minimumMaxWei() == MIN_STAKE && target.getMatch(id).stakeWei == MIN_STAKE, "floor not enforced");
        for (uint160 i = 11; i <= 12; ++i) {
            VM.deal(address(i), MIN_STAKE);
            VM.prank(address(i));
            target.fundMatch{value: MIN_STAKE}(id);
        }
        VM.warp(target.getMatch(id).deadline);
        target.claimTimeout(id);
        for (uint160 tag = 1; tag <= 3; ++tag) {
            require(!target.reservedWallets(address(tag + 10)), "cancelled wallet still reserved");
            require(!target.reservedAccounts(bytes32(uint256(tag))), "cancelled account still reserved");
        }
        uint64 retryEpoch = target.fundingRetryEpoch(address(13));
        require(retryEpoch == 5 && target.fundingRetryEpoch(address(11)) == 0, "wrong retry boundary");
        _rejectJoin(target, address(13), 4, MIN_STAKE, 4);
        _rejectJoin(target, address(14), 3, MIN_STAKE, 5);
        _join(target, address(11), 1, MIN_STAKE, 6);

        uint256 retryStart = uint256(target.firstHeight()) + uint256(retryEpoch - 1) * target.epochBlocks();
        // The close and seed blocks are the final two blocks of each epoch.
        uint256 lastOpenBlock = retryStart - 3;
        VM.roll(lastOpenBlock);
        (uint64 epoch, uint64 close,) = target.currentEpoch();
        require(epoch == retryEpoch - 1 && close == lastOpenBlock + 1, "not at final open block before retry");
        _rejectJoin(target, address(13), 3, MIN_STAKE, 7);
        _join(target, address(14), 4, MIN_STAKE, 9);

        VM.roll(retryStart);
        (epoch,,) = target.currentEpoch();
        require(epoch == retryEpoch, "not at first retry block");
        _join(target, address(13), 3, MIN_STAKE, 8);
        require(target.reservedWallets(address(13)) && target.reservedAccounts(bytes32(uint256(3))), "retry did not reserve seat");
        require(target.credits(address(11)) == MIN_STAKE && target.credits(address(12)) == MIN_STAKE, "paid seat refund wrong");
        require(target.credits(address(13)) == 0 && address(target).balance == 2 * MIN_STAKE, "wrong funding accounting");

        // The same account and wallet can enter again at the boundary, but a second
        // default must renew the restriction without spending the earlier refunds.
        _join(target, address(12), 2, MIN_STAKE, 10);
        _join(target, address(15), 5, MIN_STAKE, 11);
        _finalize(target, retryEpoch, 38);
        bytes32 retryMatch = keccak256(abi.encode(address(target), retryEpoch, uint16(0)));
        PokerBetting.MatchView memory retry = target.getMatch(retryMatch);
        require(retry.status == 1 && retry.stakeWei == MIN_STAKE, "retry match missing");
        address[2] memory payingWallets = [address(12), address(15)];
        for (uint256 i; i < payingWallets.length; ++i) {
            VM.deal(payingWallets[i], MIN_STAKE);
            VM.prank(payingWallets[i]);
            target.fundMatch{value: MIN_STAKE}(retryMatch);
        }
        VM.warp(retry.deadline);
        target.claimTimeout(retryMatch);
        require(target.getMatch(retryMatch).status == 5, "second default did not cancel");
        require(target.fundingRetryEpoch(address(13)) == retryEpoch + 4, "second default did not renew restriction");
        _rejectJoin(target, address(13), 6, MIN_STAKE, 12);
        _rejectJoin(target, address(16), 3, MIN_STAKE, 13);
        require(!target.reservedWallets(address(13)) && !target.reservedAccounts(bytes32(uint256(3))), "retry reservation stuck");
        require(target.reservedWallets(address(14)) && target.reservedAccounts(bytes32(uint256(4))), "other epoch reservation lost");
        require(target.credits(address(11)) == MIN_STAKE && target.credits(address(12)) == 2 * MIN_STAKE
            && target.credits(address(15)) == MIN_STAKE, "refunds did not accumulate for actual deposits");
        require(target.credits(address(13)) == 0 && address(target).balance == 4 * MIN_STAKE, "second refund broke conservation");
    }

    function testSeedHashIsUsableAtAge256Exactly() public {
        _join(table, _player(0), 1, STAKE, 11);
        _join(table, _player(1), 2, STAKE, 12);
        _join(table, _player(2), 3, STAKE, 13);
        (,,uint64 seed) = table.currentEpoch();
        VM.roll(seed + 256);
        VM.setBlockhash(seed, bytes32(uint256(37)));
        table.finalizeMatch(1);
        require(table.getMatch(ID).status == 1 && table.getMatch(ID).stakeWei == STAKE, "last seed block expired early");
    }

    function testTwoEligibleBandsAndOverlappingEpochsNeverMixOrReuseReservedSeats() public {
        uint256[] memory bands = new uint256[](2);
        bands[0] = MIN_STAKE + 100;
        bands[1] = MIN_STAKE + 200;
        PokerTable target = _newTable(bands);
        for (uint160 i = 11; i <= 16; ++i) {
            uint256 maxWei = i < 14 ? bands[0] : bands[1];
            _join(target, address(i), i, maxWei, i);
        }
        _finalize(target, 1, 37);
        bytes32 firstId = keccak256(abi.encode(address(target), uint64(1), uint16(0)));
        PokerBetting.MatchView memory firstMatch = target.getMatch(firstId);
        uint256 remainingMax = firstMatch.stakeWei == bands[0] ? bands[1] : bands[0];
        require(firstMatch.status == 1 && firstMatch.seats.length == 3, "first match missing");
        for (uint160 i = 11; i <= 16; ++i) {
            bool selected = (i < 14 ? bands[0] : bands[1]) == firstMatch.stakeWei;
            require(target.reservedWallets(address(i)) == selected, "mixed first band");
            if (!selected) _join(target, address(i), i, remainingMax, i + 100);
        }
        _finalize(target, 2, 38);
        bytes32 secondId = keccak256(abi.encode(address(target), uint64(2), uint16(0)));
        PokerBetting.MatchView memory secondMatch = target.getMatch(secondId);
        require(secondMatch.status == 1 && secondMatch.stakeWei == remainingMax, "second match missing");
        for (uint8 i; i < 3; ++i) {
            for (uint8 j; j < 3; ++j) require(firstMatch.seats[i] != secondMatch.seats[j], "seat assigned twice");
        }
    }

    function testWindowExpiryReleasesReservationAndPreventsLateJoin() public {
        _join(table, _player(0), 1, STAKE, 11);
        (, uint64 close, uint64 seed) = table.currentEpoch();
        PokerMatchmaking.Admission memory a = _admission(_player(1), 2, STAKE, 12);
        bytes memory signature = _sign(table, a);
        VM.roll(close);
        VM.expectRevert(PokerMatchmaking.InvalidAdmission.selector);
        VM.prank(_player(1));
        table.joinQueue(a, signature);
        VM.expectRevert(PokerMatchmaking.EpochNotReady.selector);
        table.finalizeMatch(1);
        VM.roll(seed + 257);
        table.finalizeMatch(1);
        require(!table.reservedWallets(_player(0)) && !table.reservedAccounts(bytes32(uint256(1))), "expired queue stuck");
    }

    function testUnsupportedTableSeatCountsRevertAtDeployment() public {
        for (uint256 seats; seats <= type(uint8).max; ++seats) {
            if (seats == 3 || seats == 4) continue;
            PokerMatchmaking.QueueConfig memory config =
                PokerMatchmaking.QueueConfig(VM.addr(ISSUER_KEY), uint8(seats), 64, 24, new uint256[](0));
            VM.expectRevert(PokerMatchmaking.InvalidConfiguration.selector);
            new PokerTable(config, dependencies, 120, 120);
        }
    }

    function testFourSeatsCanCreditEveryRecipientAfterFalseProof() public {
        PokerMatchmaking.QueueConfig memory config =
            PokerMatchmaking.QueueConfig(VM.addr(ISSUER_KEY), 4, 16, 24, new uint256[](0));
        PokerTable target = new PokerTable(config, dependencies, 120, 120);
        require(target.seatCount() == 4 && target.maxEntries() == 16, "table size limits leaked into queue capacity");
        bytes32 id = keccak256(abi.encode(address(target), uint64(1), uint16(0)));
        for (uint8 i = 1; i <= 5; ++i) _join(target, address(uint160(1000 + uint256(i))), i, STAKE, i);
        _finalize(target, 1, 37);
        PokerBetting.MatchView memory v = target.getMatch(id);
        uint8 unmatched;
        for (uint8 i = 1; i <= 5; ++i) {
            bool reserved = target.reservedWallets(address(uint160(1000 + uint256(i))));
            require(target.reservedAccounts(bytes32(uint256(i))) == reserved, "unused candidate account still reserved");
            if (!reserved) ++unmatched;
        }
        require(v.seats.length == 4 && unmatched == 1, "expected five competing candidates for four seats");
        for (uint8 i; i < 4; ++i) {
            VM.deal(v.seats[i], STAKE);
            VM.prank(v.seats[i]);
            target.fundMatch{value: STAKE}(id);
        }
        require(target.getMatch(id).pendingMask == 15, "missing configured seats");
        (uint256[4] memory signals, bytes memory proof) = vectors.key();
        VM.prank(v.seats[0]);
        target.registerKey{gas: 2_200_000}(id, 1, [signals[1], signals[2]], proof);
        require(target.getMatch(id).status == 4 && target.credits(v.seats[0]) == 0, "fault did not settle");
        uint256 total;
        for (uint8 i = 1; i < 4; ++i) total += target.credits(v.seats[i]);
        require(total == STAKE * 4 && !target.reservedWallets(v.seats[3]), "max-seat credits did not conserve funds");
    }

    function _checkDeckHistory(VmTable.Log[] memory logs) private view {
        bytes32 deckEvent = keccak256("DeckPublished(bytes32,uint32,uint32,uint256[208])");
        bytes32 rootEvent = keccak256("DeckAccepted(bytes32,uint32,uint32,uint8,uint256,uint256)");
        uint256 root;
        uint8 publications;
        uint8 commitments;
        for (uint256 i; i < logs.length; ++i) {
            VmTable.Log memory entry = logs[i];
            if (entry.emitter != TABLE || entry.topics.length == 0) continue;
            if (entry.topics[0] == rootEvent) {
                (uint32 seq, uint8 seat, uint256 previous, uint256 next) =
                    abi.decode(entry.data, (uint32, uint8, uint256, uint256));
                require(entry.topics[1] == ID && seat == commitments && seq == 2 + commitments, "wrong root event");
                if (commitments != 0) require(previous == root, "broken root chain in logs");
                root = next;
                ++commitments;
            }
            if (entry.topics[0] == deckEvent) {
                require(entry.topics[1] == ID && uint256(entry.topics[3]) == 2 + publications, "wrong deck event");
                ++publications;
                if (publications == 3) require(keccak256(entry.data) == keccak256(abi.encode(later.finalDeck())), "deck lost");
            }
        }
        require(publications == 3 && commitments == 3 && root == table.getMatch(ID).deckRoot, "incomplete deck history");
    }

    function _checkProofEvent(
        VmTable.Log[] memory logs, uint32 handId, uint32 seq, uint8 circuit, uint256[] memory signals, bytes memory proof
    ) private pure {
        bytes32 signature = keccak256("ProofAccepted(bytes32,uint32,uint32,address,uint8,uint256[],bytes)");
        uint256 count;
        for (uint256 i; i < logs.length; ++i) {
            VmTable.Log memory entry = logs[i];
            if (entry.emitter != TABLE || entry.topics[0] != signature) continue;
            require(entry.topics[1] == ID && uint256(entry.topics[2]) == handId && uint256(entry.topics[3]) == seq,
                "wrong proof event context");
            require(keccak256(entry.data) == keccak256(abi.encode(_player(0), circuit, signals, proof)), "wrong proof event data");
            ++count;
        }
        require(count == 1, "expected one proof event");
    }

    function _registerKeys() private {
        _formAndFund();
        (uint256[4] memory first, bytes memory firstProof) = vectors.key();
        (uint256[4] memory second, bytes memory secondProof) = later.secondKey();
        (uint256[4] memory third, bytes memory thirdProof) = later.thirdKey();
        VM.prank(_player(0));
        table.registerKey(ID, 1, [first[1], first[2]], firstProof);
        VM.prank(_player(1));
        table.registerKey(ID, 1, [second[1], second[2]], secondProof);
        VM.prank(_player(2));
        table.registerKey(ID, 1, [third[1], third[2]], thirdProof);
    }

    function _throughShuffles() private {
        _registerKeys();
        (, bytes memory proof) = vectors.shuffle();
        uint256[208] memory deck = vectors.shuffledDeck();
        VM.prank(_player(0));
        table.submitShuffle(ID, 2, deck, proof);
        (, proof) = later.secondShuffle();
        deck = later.secondDeck();
        VM.prank(_player(1));
        table.submitShuffle(ID, 3, deck, proof);
        (, proof) = later.finalShuffle();
        deck = later.finalDeck();
        VM.prank(_player(2));
        table.submitShuffle(ID, 4, deck, proof);
    }

    function _throughHoles() private {
        _throughShuffles();
        for (uint8 i; i < 3; ++i) _post(i, 5, _batch(rounds, i));
    }

    function _throughAllInFlop() private {
        _throughHoles();
        _act(1, 6, 4, 0);
        _act(2, 7, 1, STAKE);
        _act(0, 8, 2, 0);
    }

    function _throughRemainingBoard() private {
        for (uint8 i; i < 3; ++i) _post(i, 9, _batch(rounds, 3 + i));
        for (uint8 i; i < 3; ++i) _post(i, 10, _batch(late, 6 + i));
        for (uint8 i; i < 3; ++i) _post(i, 11, _batch(late, 9 + i));
    }

    function _checkPayouts(uint256 first, uint256 second, uint256 third) private view {
        require(table.credits(_player(0)) == first && table.credits(_player(1)) == second
            && table.credits(_player(2)) == third, "unexpected seat payout");
        require(first + second + third == address(table).balance && table.unallocated() == 0, "funds not conserved");
        PokerBetting.MatchView memory v = table.getMatch(ID);
        require(v.pot == 0 && v.pendingMask == 0, "terminal duties or pot remained");
    }

    function _formAndFund() private {
        _join(table, _player(0), 1, 101, 1);
        _join(table, _player(1), 2, 103, 2);
        _join(table, _player(2), 3, 102, 3);
        _finalize(table, 1, 6);
        PokerBetting.MatchView memory v = table.getMatch(ID);
        require(v.status == 1 && v.stakeWei == STAKE, "match not created");
        for (uint8 i; i < 3; ++i) {
            address wallet = _player(i);
            require(v.seats[i] == wallet, "shuffle does not match fixture seed");
            VM.deal(wallet, STAKE);
            VM.prank(wallet);
            table.fundMatch{value: STAKE}(ID);
        }
    }

    function _formAndPartiallyFund(address payer, uint256 tag, uint256 stake) private returns (bytes32 id) {
        (uint64 epoch,,) = table.currentEpoch();
        id = keccak256(abi.encode(address(table), epoch, uint16(0)));
        _join(table, payer, tag, stake, tag);
        _join(table, address(uint160(tag + 1)), tag + 1, stake + 1, tag + 1);
        _join(table, address(uint160(tag + 2)), tag + 2, stake + 2, tag + 2);
        _finalize(table, epoch, tag);
        VM.deal(payer, stake);
        VM.prank(payer);
        table.fundMatch{value: stake}(id);
    }

    function _finalize(PokerTable target, uint64 epoch, uint256 blockHash) private {
        (,, uint64 seedHeight) = target.currentEpoch();
        VM.roll(seedHeight + 1);
        VM.setBlockhash(seedHeight, bytes32(blockHash));
        target.finalizeMatch(epoch);
    }

    function _admission(address wallet, uint256 tag, uint256 maxWei, uint256 nonce)
        private view returns (PokerMatchmaking.Admission memory)
    {
        // Each ticket expires relative to the current clock, including after vm.warp.
        return PokerMatchmaking.Admission(wallet, bytes32(tag), 1, maxWei, bytes32(nonce), uint64(VM.getBlockTimestamp() + 100));
    }

    function _join(PokerTable target, address wallet, uint256 tag, uint256 maxWei, uint256 nonce) private {
        PokerMatchmaking.Admission memory a = _admission(wallet, tag, maxWei, nonce);
        (a.epoch,,) = target.currentEpoch();
        bytes memory signature = _sign(target, a);
        VM.prank(wallet);
        target.joinQueue(a, signature);
    }

    function _rejectJoin(PokerTable target, address wallet, uint256 tag, uint256 maxWei, uint256 nonce) private {
        PokerMatchmaking.Admission memory a = _admission(wallet, tag, maxWei, nonce);
        (a.epoch,,) = target.currentEpoch();
        bytes memory signature = _sign(target, a);
        VM.expectRevert(PokerMatchmaking.InvalidAdmission.selector);
        VM.prank(wallet);
        target.joinQueue(a, signature);
    }

    function _sign(PokerTable target, PokerMatchmaking.Admission memory a) private returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(ISSUER_KEY, target.admissionDigest(a));
        return abi.encodePacked(r, s, v);
    }

    function _newTable(uint256[] memory bands) private returns (PokerTable) {
        PokerMatchmaking.QueueConfig memory config = PokerMatchmaking.QueueConfig(VM.addr(ISSUER_KEY), 3, 8, 8, bands);
        return new PokerTable(config, dependencies, 120, 120);
    }

    function _player(uint8 seat) private pure returns (address) {
        return address(uint160(0x3333333333333333333333333333333333333333) + uint160(seat) * (type(uint160).max / 255));
    }

    function _act(uint8 seat, uint32 seq, uint8 kind, uint256 amount) private {
        VM.prank(_player(seat));
        table.act(ID, seq, kind, amount);
    }

    function _post(uint8 seat, uint32 seq, PokerShareBatch.ShareSubmission[] memory submissions) private {
        VM.prank(_player(seat));
        table.postShares(ID, seq, submissions);
    }

    function _batch(ISyntheticShareBatches source, uint8 id)
        private pure returns (PokerShareBatch.ShareSubmission[] memory submissions)
    {
        (uint256[12][] memory signals, bytes[] memory proofs) = source.batch(id);
        submissions = new PokerShareBatch.ShareSubmission[](signals.length);
        for (uint256 i; i < signals.length; ++i) {
            uint256[12] memory input = signals[i];
            submissions[i] = PokerShareBatch.ShareSubmission(
                uint8(input[2]), [input[5], input[6], input[7], input[8]], [input[9], input[10]], proofs[i]
            );
        }
    }

    function _artifact(string memory name) private returns (address) {
        return _deploy(VM.getCode(name));
    }

    function _deploy(bytes memory initCode) private returns (address addr) {
        assembly ("memory-safe") { addr := create(0, add(initCode, 32), mload(initCode)) }
        require(addr != address(0), "fixture deployment failed");
    }
}
