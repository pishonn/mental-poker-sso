// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Groth16Proofs} from "./Groth16Proofs.sol";
import {IPoseidon2, IPoseidon5, PokerCommitments} from "./PokerCommitments.sol";

/// @dev The table checks the caller, phase, sequence, deadline and permitted
/// positions before constructing a statement. Roots and registered keys for
/// the current state must come from the table. Only submission data is untrusted.
library PokerProofStatements {
    error NonCanonicalCoordinate(uint256 signalIndex);
    error InvalidDeckPosition(uint8 index);

    struct ShareContext {
        uint256 ctx;
        uint256 ctxTag;
        uint256 deckRoot;
        uint256[2] registeredKey;
    }

    function key(IPoseidon2 hash2, uint256 ctx, uint256[2] memory publicKey)
        internal view returns (uint256[4] memory)
    {
        return [ctx, _coordinate(publicKey[0], 1), _coordinate(publicKey[1], 2), PokerCommitments.contextTag(hash2, ctx)];
    }

    function shuffle(
        IPoseidon2 hash2,
        IPoseidon5 hash5,
        uint256 ctx,
        uint256 previousRoot,
        uint256[2] memory jointKey,
        uint256[2] memory shufflerKey,
        uint256[208] calldata submittedDeck
    ) internal view returns (uint256[6] memory) {
        return [
            ctx,
            previousRoot,
            PokerCommitments.deckRoot(hash2, hash5, submittedDeck),
            jointKey[0],
            jointKey[1],
            hash5.poseidon([uint256(2), ctx, shufflerKey[0], shufflerKey[1], uint256(0)])
        ];
    }

    function share(
        IPoseidon2 hash2,
        uint256 ctx,
        uint256 deckRoot,
        uint8 index,
        uint256[2] memory registeredKey,
        uint256[4] memory ciphertext,
        uint256[2] memory submittedShare
    ) internal view returns (uint256[12] memory) {
        ShareContext memory context = ShareContext(ctx, PokerCommitments.contextTag(hash2, ctx), deckRoot, registeredKey);
        return shareWithContextTag(context, index, ciphertext, submittedShare);
    }

    /// @dev ctxTag must be computed from ctx with the same Poseidon2 as share().
    function shareWithContextTag(
        ShareContext memory context,
        uint8 index,
        uint256[4] memory ciphertext,
        uint256[2] memory submittedShare
    ) internal pure returns (uint256[12] memory signals) {
        if (index >= 52) revert InvalidDeckPosition(index);
        signals[0] = context.ctx;
        signals[1] = context.deckRoot;
        signals[2] = index;
        signals[3] = context.registeredKey[0];
        signals[4] = context.registeredKey[1];
        for (uint256 i = 0; i < 4; ++i) {
            signals[i + 5] = _coordinate(ciphertext[i], i + 5);
        }
        signals[9] = _coordinate(submittedShare[0], 9);
        signals[10] = _coordinate(submittedShare[1], 10);
        signals[11] = context.ctxTag;
    }

    function _coordinate(uint256 value, uint256 signalIndex) private pure returns (uint256) {
        if (value >= Groth16Proofs.SCALAR_FIELD) revert NonCanonicalCoordinate(signalIndex);
        return value;
    }
}
