// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {
    Groth16Proofs, IDecryptShareVerifier, IKeyOwnershipVerifier, IShuffleVerifier
} from "../src/Groth16Proofs.sol";
import {PokerBabyJub} from "../src/PokerBabyJub.sol";
import {IPoseidon2, IPoseidon5, PokerCommitments} from "../src/PokerCommitments.sol";
import {PokerProofStatements} from "../src/PokerProofStatements.sol";
import {PokerShareBatch} from "../src/PokerShareBatch.sol";
import {PokerShareRound} from "../src/PokerShareRound.sol";
import {PokerShuffleChain} from "../src/PokerShuffleChain.sol";
import {
    VmArtifacts, ISyntheticCryptoVectors, ISyntheticLaterShuffleVectors
} from "./Groth16Evm.t.sol";
import {PoseidonFixtures} from "./PoseidonFixtures.sol";

interface ISyntheticShareBatches {
    function batch(uint8 id) external pure returns (uint256[12][] memory, bytes[] memory);
}

interface ISyntheticShareRoundVectors is ISyntheticShareBatches {
    function cardAt(uint8 index) external pure returns (uint8);
}

contract PokerShareRoundTest {
    VmArtifacts private constant VM = VmArtifacts(address(uint160(uint256(keccak256("hevm cheat code")))));
    ISyntheticShareRoundVectors private vectors;
    ISyntheticShareBatches private lateVectors;
    ISyntheticCryptoVectors private cryptoVectors;
    ISyntheticLaterShuffleVectors private shuffleVectors;
    IDecryptShareVerifier private verifier;
    IShuffleVerifier private shuffleVerifier;
    IPoseidon2 private hash2;
    IPoseidon5 private hash5;
    PokerShareRound.State private round;
    uint256 private shuffleRoot;
    uint256[2][3] private registeredKeys;
    uint256 private acceptedRoot;

    function setUp() public {
        vectors = ISyntheticShareRoundVectors(
            _deploy(VM.getCode("SyntheticShareRoundVectors.sol:SyntheticShareRoundVectors"))
        );
        lateVectors = ISyntheticShareBatches(
            _deploy(VM.getCode("SyntheticLateShareVectors.sol:SyntheticLateShareVectors"))
        );
        cryptoVectors = ISyntheticCryptoVectors(
            _deploy(VM.getCode("SyntheticCryptoVectors.sol:SyntheticCryptoVectors"))
        );
        shuffleVectors = ISyntheticLaterShuffleVectors(
            _deploy(VM.getCode("SyntheticLaterShuffleVectors.sol:SyntheticLaterShuffleVectors"))
        );
        verifier = IDecryptShareVerifier(_deploy(VM.getCode("decryptShareVerifier.sol:DecryptShareVerifier")));
        shuffleVerifier = IShuffleVerifier(_deploy(VM.getCode("shuffleVerifier.sol:ShuffleVerifier")));
        hash2 = IPoseidon2(PoseidonFixtures.hash2());
        hash5 = IPoseidon5(PoseidonFixtures.hash5(address(hash2)));
        shuffleRoot = PokerShuffleChain.INITIAL_ROOT;
        uint256[2][3] memory keys = cryptoVectors.playerKeys();
        for (uint256 seat = 0; seat < keys.length; ++seat) {
            registeredKeys[seat][0] = keys[seat][0];
            registeredKeys[seat][1] = keys[seat][1];
        }
        acceptedRoot = this.root(shuffleVectors.finalDeck());
    }

    function testHoleCardsOpenOnlyWhenAnEligibleOwnerReveals() public {
        _submitWithoutOpening(0, 0, 4);
        _submitWithoutOpening(1, 0, 4);
        _submitWithoutOpening(2, 0, 4);
        require(round.positions[0].contributors == 6, "owner share present at distribution");
        require(round.positions[2].contributors == 5, "folded seat share present at distribution");

        _expectRevert(12, 1, false, false, PokerShareBatch.InvalidShareDuty.selector);
        (bool valid, uint256 count, PokerShareRound.OpenedCard[] memory opened) = this.submit(12, 2, false, false);
        require(valid && count == 2 && opened.length == 2, "showdown did not open two cards");
        _checkOpened(opened, 0);
        _expectRevert(12, 2, false, false, PokerShareRound.ShareAlreadyRecorded.selector);
        require(round.positions[2].contributors == 5, "folded hole card gained a contributor");
    }

    function testFlopRequiresAllThreeSeatsAndBadLastProofWritesNothing() public {
        _submitWithoutOpening(3, 2, 3);
        _submitWithoutOpening(5, 2, 3);
        require(round.positions[6].contributors == 5, "expected two flop contributors");
        (bool valid, uint256 count, PokerShareRound.OpenedCard[] memory opened) = this.submit(4, 2, true, false);
        require(!valid && count == 0 && opened.length == 0, "invalid proof returned accepted effects");
        for (uint8 index = 6; index <= 8; ++index) {
            require(round.positions[index].contributors == 5, "partial batch was recorded");
        }

        (valid, count, opened) = this.submit(4, 2, false, false);
        require(valid && count == 3 && opened.length == 3, "flop failed after folded seat submitted");
        _checkOpened(opened, 6);
    }

    function testDuplicateAndChangedDeckAreRejectedBeforeAnyFalseVerdict() public {
        _submitWithoutOpening(0, 0, 4);
        _expectRevert(0, 0, true, false, PokerShareRound.ShareAlreadyRecorded.selector);
        _expectRevert(1, 0, true, true, PokerShareRound.ShareRoundMismatch.selector);
        require(round.positions[0].contributors == 0, "rejected submission changed the round");
    }

    function testThreeKeyAndShuffleProofsLeadToAllFiveBoardCards() public {
        uint256[2] memory jointKey = _verifyKeyRegistrations();
        require(shuffleRoot == this.root(cryptoVectors.initialDeck()), "initial root differs");
        (, bytes memory proof) = cryptoVectors.shuffle();
        require(this.acceptShuffle(0, jointKey, cryptoVectors.shuffledDeck(), proof), "first proof rejected");
        uint256 firstRoot = shuffleRoot;

        (, bytes memory finalProof) = shuffleVectors.finalShuffle();
        uint256[208] memory finalDeck = shuffleVectors.finalDeck();
        require(!this.acceptShuffle(2, jointKey, finalDeck, finalProof), "third shuffle skipped its predecessor");
        require(shuffleRoot == firstRoot, "rejected shuffle advanced root");

        (, proof) = shuffleVectors.secondShuffle();
        require(this.acceptShuffle(1, jointKey, shuffleVectors.secondDeck(), proof), "second proof rejected");
        require(this.acceptShuffle(2, jointKey, finalDeck, finalProof), "third proof rejected");
        require(shuffleRoot == acceptedRoot, "final commitment differs");
        acceptedRoot = shuffleRoot;
        _completeFlopOnFinalDeck(firstRoot);
        _completeSingleCardStreet(6, 9);
        require(round.positions[10].contributors == 0, "turn recorded a river share");
        _completeSingleCardStreet(9, 10);
    }

    function _completeFlopOnFinalDeck(uint256 staleRoot) private {
        uint256 finalRoot = acceptedRoot;
        acceptedRoot = staleRoot;
        (bool valid, uint256 count, PokerShareRound.OpenedCard[] memory opened) = this.submit(3, 2, false, false);
        require(!valid && count == 0 && opened.length == 0 && round.seatCount == 0, "share accepted for old deck");
        acceptedRoot = finalRoot;
        _submitWithoutOpening(3, 2, 3);
        _submitWithoutOpening(4, 2, 3);
        (valid, count, opened) = this.submit(5, 2, false, false);
        require(valid && count == 3 && opened.length == 3, "flop did not open");
        _checkOpened(opened, 6);
    }

    function _completeSingleCardStreet(uint8 firstBatch, uint8 index) private {
        _submitWithoutOpening(firstBatch, 2, 1);
        _submitWithoutOpening(firstBatch + 2, 2, 1);
        (bool valid, uint256 count, PokerShareRound.OpenedCard[] memory opened) =
            this.submit(firstBatch + 1, 2, false, false);
        require(valid && count == 1 && opened.length == 1, "street did not open after folded seat submitted");
        _checkOpened(opened, index);
    }

    function submit(uint8 id, uint16 foldedMask, bool replaceLastProof, bool changeRoot)
        external returns (bool, uint256, PokerShareRound.OpenedCard[] memory)
    {
        (uint256[12][] memory signals, bytes[] memory proofs) = (id < 6 ? vectors : lateVectors).batch(id);
        PokerShareBatch.ShareSubmission[] memory submissions = new PokerShareBatch.ShareSubmission[](proofs.length);
        for (uint256 i = 0; i < proofs.length; ++i) {
            uint256[12] memory input = signals[i];
            submissions[i] = PokerShareBatch.ShareSubmission(
                uint8(input[2]), [input[5], input[6], input[7], input[8]], [input[9], input[10]], proofs[i]
            );
        }
        if (replaceLastProof) submissions[proofs.length - 1].proof = proofs[0];
        (bool valid, uint256[12][] memory statements, PokerShareRound.OpenedCard[] memory opened) =
            this.record(id, foldedMask, changeRoot, submissions);
        return (valid, statements.length, opened);
    }

    function record(uint8 id, uint16 foldedMask, bool changeRoot, PokerShareBatch.ShareSubmission[] calldata submissions)
        external returns (bool, uint256[12][] memory, PokerShareRound.OpenedCard[] memory)
    {
        uint8 seat = id % 3;
        uint8 phase = id < 3 ? 2 : id < 12 ? 4 : 5;
        uint8 street = phase == 2 ? 255 : phase == 4 ? id / 3 : 3;
        PokerShareBatch.Duty memory duty = PokerShareBatch.Duty(3, seat, phase, street, foldedMask);
        return PokerShareRound.verifyAndRecord(
            round, hash2, verifier, duty, _statement(duty, changeRoot), submissions, 100_000
        );
    }

    function _statement(PokerShareBatch.Duty memory duty, bool changeRoot)
        private view returns (PokerShareBatch.StatementState memory)
    {
        uint32 seq = duty.phase == 2 ? 5 : duty.phase == 4 ? 8 + uint32(duty.street) : 12;
        return PokerShareBatch.StatementState(
            _context(1, duty.phase, seq, duty.seat), acceptedRoot + (changeRoot ? 1 : 0), registeredKeys[duty.seat]
        );
    }

    function root(uint256[208] calldata deck) external view returns (uint256) {
        return PokerCommitments.deckRoot(hash2, hash5, deck);
    }

    function acceptShuffle(uint8 seat, uint256[2] calldata jointKey, uint256[208] calldata deck, bytes calldata proof)
        external returns (bool)
    {
        PokerShuffleChain.Verifier memory dependencies = PokerShuffleChain.Verifier(hash2, hash5, shuffleVerifier);
        (bool valid, uint256[6] memory expected) = PokerShuffleChain.verify(
            dependencies, _context(1, 1, 2 + uint32(seat), seat), shuffleRoot, jointKey, registeredKeys[seat], deck, proof, 100_000
        );
        if (valid) {
            require(expected[1] == shuffleRoot && expected[2] == this.root(deck), "invalid log statement");
            shuffleRoot = expected[2];
        } else {
            require(expected[2] == 0, "invalid shuffle has an accepted root");
        }
        return valid;
    }

    function _verifyKeyRegistrations() private returns (uint256[2] memory) {
        IKeyOwnershipVerifier keyVerifier =
            IKeyOwnershipVerifier(_deploy(VM.getCode("keyOwnershipVerifier.sol:KeyOwnershipVerifier")));
        (, bytes memory first) = cryptoVectors.key();
        (, bytes memory second) = shuffleVectors.secondKey();
        (, bytes memory third) = shuffleVectors.thirdKey();
        bytes[3] memory proofs = [first, second, third];
        uint256[2][] memory keys = new uint256[2][](3);
        for (uint8 seat = 0; seat < 3; ++seat) {
            keys[seat] = registeredKeys[seat];
            uint256[4] memory expected = PokerProofStatements.key(hash2, _context(0, 0, 1, seat), keys[seat]);
            require(this.checkKey(keyVerifier, proofs[seat], expected), "seat key proof rejected");
        }
        return PokerBabyJub.jointKey(keys);
    }

    function checkKey(IKeyOwnershipVerifier keyVerifier, bytes calldata proof, uint256[4] calldata expected)
        external view returns (bool)
    {
        return Groth16Proofs.verifyKey(keyVerifier, proof, expected);
    }

    function _context(uint32 handId, uint8 phase, uint32 seq, uint8 seat) private pure returns (uint256) {
        uint160 actorOffset = uint160(seat) * (type(uint160).max / 255);
        address actor = address(uint160(0x3333333333333333333333333333333333333333) + actorOffset);
        return Groth16Proofs.context(
            31337, 0x1111111111111111111111111111111111111111,
            0x69fd320045040b374b02f6609e831bce06ae930634c4a7a747464a87b0f1339e,
            handId, phase, seq, actor
        );
    }

    function _submitWithoutOpening(uint8 id, uint16 foldedMask, uint256 expectedCount) private {
        (bool valid, uint256 count, PokerShareRound.OpenedCard[] memory opened) = this.submit(id, foldedMask, false, false);
        require(valid && count == expectedCount && opened.length == 0, "valid batch rejected or opened early");
    }

    function _checkOpened(PokerShareRound.OpenedCard[] memory opened, uint8 firstIndex) private view {
        for (uint8 i = 0; i < opened.length; ++i) {
            uint8 index = firstIndex + i;
            require(opened[i].index == index && opened[i].card == vectors.cardAt(index), "opened wrong card");
            require(round.positions[index].contributors == 7, "opening missed a contributor");
            require(round.positions[index].remaining.z == 0, "completed accumulator retained");
        }
    }

    function _expectRevert(uint8 id, uint16 foldedMask, bool replaceLastProof, bool changeRoot, bytes4 selector) private {
        try this.submit(id, foldedMask, replaceLastProof, changeRoot) {
            revert("expected rejection before proof verdict");
        } catch (bytes memory reason) {
            require(bytes4(reason) == selector, "unexpected round error");
        }
    }

    function _deploy(bytes memory creationCode) private returns (address deployed) {
        assembly ("memory-safe") {
            deployed := create(0, add(creationCode, 0x20), mload(creationCode))
        }
        require(deployed.code.length != 0, "fixture deployment failed");
    }
}
