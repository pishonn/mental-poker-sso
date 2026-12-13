// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IDecryptShareVerifier} from "./Groth16Proofs.sol";
import {PokerBabyJub} from "./PokerBabyJub.sol";
import {IPoseidon2} from "./PokerCommitments.sol";
import {PokerShareBatch} from "./PokerShareBatch.sol";

/// @dev One state per match's single hand. The table authenticates the actor,
/// checks phase/sequence/deadline/pending duty and supplies the accepted final
/// deck root, actor's registered key, and context computed from table state.
library PokerShareRound {
    error ShareRoundMismatch();
    error ShareAlreadyRecorded(uint8 index);

    event ProofAccepted(
        bytes32 indexed matchId, uint32 indexed handId, uint32 indexed seq, address actor, uint8 circuitId,
        uint256[] publicSignals, bytes proof
    );
    event SharesPosted(
        bytes32 indexed matchId, uint32 indexed handId, address indexed from, uint32 seq, uint8[] indices,
        uint256[2][] shares
    );
    event CardOpened(bytes32 indexed matchId, uint32 indexed handId, uint32 seq, uint8 index, uint8 card);

    struct Position {
        uint16 contributors;
        PokerBabyJub.Projective remaining;
    }

    struct State {
        uint8 seatCount;
        uint256 deckRoot;
        mapping(uint8 => Position) positions;
    }

    struct OpenedCard {
        uint8 index;
        uint8 card;
    }

    /// @dev The table emits proof and share events before any returned card
    /// openings. A false verdict changes no storage and can be settled by the caller.
    function verifyAndRecord(
        State storage state,
        IPoseidon2 hash2,
        IDecryptShareVerifier verifier,
        PokerShareBatch.Duty memory duty,
        PokerShareBatch.StatementState memory statement,
        PokerShareBatch.ShareSubmission[] calldata submissions,
        uint256 failureGasReserve
    ) public returns (bool, uint256[12][] memory, OpenedCard[] memory) {
        if (state.seatCount != 0 && (state.seatCount != duty.seatCount || state.deckRoot != statement.deckRoot)) {
            revert ShareRoundMismatch();
        }
        uint16 seatBit = uint16(1) << duty.seat;
        for (uint256 i = 0; i < submissions.length; ++i) {
            uint8 index = submissions[i].index;
            if ((state.positions[index].contributors & seatBit) != 0) revert ShareAlreadyRecorded(index);
        }

        (bool valid, uint256[12][] memory statements) =
            PokerShareBatch.verify(hash2, verifier, duty, statement, submissions, failureGasReserve);
        if (!valid) return (false, statements, new OpenedCard[](0));

        if (state.seatCount == 0) {
            state.seatCount = duty.seatCount;
            state.deckRoot = statement.deckRoot;
        }
        return (true, statements, _record(state, duty, submissions, seatBit));
    }

    function publish(
        bytes32 id, uint32 handId, uint32 seq, address player, uint8[] storage cards,
        PokerShareBatch.ShareSubmission[] calldata submissions, uint256[12][] memory statements,
        OpenedCard[] memory opened
    ) public {
        uint8[] memory indices = new uint8[](submissions.length);
        uint256[2][] memory shares = new uint256[2][](submissions.length);
        uint256[] memory signals = new uint256[](12);
        for (uint256 i; i < submissions.length; ++i) {
            indices[i] = submissions[i].index;
            shares[i] = submissions[i].share;
            for (uint256 j; j < signals.length; ++j) signals[j] = statements[i][j];
            emit ProofAccepted(id, handId, seq, player, 3, signals, submissions[i].proof);
        }
        emit SharesPosted(id, handId, player, seq, indices, shares);
        for (uint256 i; i < opened.length; ++i) {
            cards[opened[i].index] = opened[i].card;
            emit CardOpened(id, handId, seq, opened[i].index, opened[i].card);
        }
    }

    function _record(
        State storage state,
        PokerShareBatch.Duty memory duty,
        PokerShareBatch.ShareSubmission[] calldata submissions,
        uint16 seatBit
    ) private returns (OpenedCard[] memory opened) {
        // Hole-card distribution excludes the owner, who contributes only in
        // an eligible showdown. Board positions open in their own street.
        uint16 openMask = duty.phase == 4 || duty.phase == 5 ? uint16((uint256(1) << duty.seatCount) - 1) : 0;
        opened = new OpenedCard[](submissions.length);
        uint256 next;
        for (uint256 i = 0; i < submissions.length; ++i) {
            PokerShareBatch.ShareSubmission calldata submission = submissions[i];
            uint8 card = _recordPosition(state.positions[submission.index], submission, seatBit, openMask);
            if (card != 255) opened[next++] = OpenedCard(submission.index, card);
        }
        assembly ("memory-safe") {
            mstore(opened, next)
        }
    }

    function _recordPosition(
        Position storage position, PokerShareBatch.ShareSubmission calldata submission, uint16 seatBit, uint16 openMask
    ) private returns (uint8) {
        // Each proof binds the full ciphertext to this index and root.
        PokerBabyJub.Projective memory remainder = position.remaining;
        if (position.contributors == 0) {
            remainder = PokerBabyJub.startOpening([submission.ciphertext[2], submission.ciphertext[3]]);
        }
        remainder = PokerBabyJub.subtractShare(remainder, submission.share);
        position.contributors |= seatBit;
        if (position.contributors == openMask) {
            delete position.remaining;
            return PokerBabyJub.openedCard(remainder);
        }
        position.remaining = remainder;
        return 255;
    }
}
