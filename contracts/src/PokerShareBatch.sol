// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Groth16Proofs, IDecryptShareVerifier} from "./Groth16Proofs.sol";
import {IPoseidon2, PokerCommitments} from "./PokerCommitments.sol";
import {PokerProofStatements} from "./PokerProofStatements.sol";

/// @dev v1 rulesId=1. The table authenticates the actor and checks its current
/// pending obligation, hand, sequence and deadline before calling this library.
library PokerShareBatch {
    error InvalidShareDuty();
    error InvalidShareBatchPositions();

    struct ShareSubmission {
        uint8 index;
        uint256[4] ciphertext;
        uint256[2] share;
        bytes proof;
    }

    struct Duty {
        uint8 seatCount;
        uint8 seat;
        uint8 phase;
        uint8 street;
        uint16 foldedMask;
    }

    struct StatementState {
        uint256 ctx;
        uint256 deckRoot;
        uint256[2] registeredKey;
    }

    function positions(Duty memory duty) internal pure returns (uint256) {
        if ((duty.seatCount != 3 && duty.seatCount != 4) || duty.seat >= duty.seatCount) revert InvalidShareDuty();

        uint256 ownCards = uint256(3) << (2 * uint256(duty.seat));
        uint256 boardStart = 2 * uint256(duty.seatCount);
        if (duty.phase == 2) return ((uint256(1) << boardStart) - 1) ^ ownCards;
        if (duty.phase == 4) {
            if (duty.street == 1) return uint256(7) << boardStart;
            if (duty.street == 2) return uint256(1) << (boardStart + 3);
            if (duty.street == 3) return uint256(1) << (boardStart + 4);
        }
        if (duty.phase == 5 && (uint256(duty.foldedMask) & (uint256(1) << duty.seat)) == 0) return ownCards;
        revert InvalidShareDuty();
    }

    /// @dev The table computes duty and state from the current match and sets a
    /// reserve for its failure path. Only a verifier's false becomes false here.
    /// True returns statements in submission order for logs. False returns none.
    function verify(
        IPoseidon2 hash2,
        IDecryptShareVerifier verifier,
        Duty memory duty,
        StatementState memory state,
        ShareSubmission[] calldata submissions,
        uint256 failureGasReserve
    ) internal view returns (bool, uint256[12][] memory) {
        _checkPositions(positions(duty), submissions);

        (Groth16Proofs.Proof[] memory proofs, uint256[12][] memory statements) = _prepare(hash2, state, submissions);
        for (uint256 i = 0; i < proofs.length; ++i) {
            if (!Groth16Proofs.verifyDecodedShare(verifier, proofs[i], statements[i], failureGasReserve)) {
                return (false, new uint256[12][](0));
            }
        }
        return (true, statements);
    }

    function _prepare(IPoseidon2 hash2, StatementState memory state, ShareSubmission[] calldata submissions)
        private view returns (Groth16Proofs.Proof[] memory proofs, uint256[12][] memory statements)
    {
        uint256 count = submissions.length;
        PokerProofStatements.ShareContext memory context = PokerProofStatements.ShareContext(
            state.ctx, PokerCommitments.contextTag(hash2, state.ctx), state.deckRoot, state.registeredKey
        );
        statements = new uint256[12][](count);
        proofs = new Groth16Proofs.Proof[](count);
        // Preflight the entire batch before any proof verdict can be attributed.
        for (uint256 i = 0; i < count; ++i) {
            ShareSubmission calldata submission = submissions[i];
            statements[i] = PokerProofStatements.shareWithContextTag(
                context, submission.index, submission.ciphertext, submission.share
            );
            proofs[i] = Groth16Proofs.decode(submission.proof);
        }
    }

    function _checkPositions(uint256 remaining, ShareSubmission[] calldata submissions) private pure {
        for (uint256 i = 0; i < submissions.length; ++i) {
            uint256 bit = uint256(1) << submissions[i].index;
            if ((remaining & bit) == 0) revert InvalidShareBatchPositions();
            remaining ^= bit;
        }
        if (remaining != 0) revert InvalidShareBatchPositions();
    }
}
