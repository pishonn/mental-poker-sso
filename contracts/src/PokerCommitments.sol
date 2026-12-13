// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Groth16Proofs} from "./Groth16Proofs.sol";

interface IPoseidon2 {
    function poseidon(uint256[2] calldata inputs) external view returns (uint256);
}

interface IPoseidon5 {
    function poseidon(uint256[5] calldata inputs) external view returns (uint256);
}

/// @dev Callers must use the pinned circomlib Poseidon implementations and a
/// context derived from the current chain and table state via Groth16Proofs.
library PokerCommitments {
    uint256 private constant DECK_SIZE = 52;
    // Poseidon2 roots of four and eight zero leaves. The 64-leaf tree
    // appends these subtrees just after position 51, in that order.
    uint256 private constant PAD4 =
        7423237065226347324353380772367382631490014989348495481811164164159255474657;
    uint256 private constant PAD8 =
        11286972368698509976183087595462810875513684078608517520839298933882497716792;

    error NonCanonicalDeckCoordinate(uint256 wordIndex);

    function contextTag(IPoseidon2 hash2, uint256 context) internal view returns (uint256) {
        return hash2.poseidon([uint256(1), context]);
    }

    function deckRoot(IPoseidon2 hash2, IPoseidon5 hash5, uint256[208] calldata deck)
        internal view returns (uint256)
    {
        uint256[DECK_SIZE] memory row;
        for (uint256 i = 0; i < DECK_SIZE; ++i) {
            uint256[5] memory leaf;
            leaf[0] = i;
            for (uint256 j = 0; j < 4; ++j) {
                uint256 wordIndex = i * 4 + j;
                uint256 coordinate = deck[wordIndex];
                // The hash works modulo Fr. Reject aliases before committing.
                if (coordinate >= Groth16Proofs.SCALAR_FIELD) revert NonCanonicalDeckCoordinate(wordIndex);
                leaf[j + 1] = coordinate;
            }
            row[i] = hash5.poseidon(leaf);
        }

        for (uint256 width = DECK_SIZE; width > 1; width = (width + 1) / 2) {
            if (width == 13) row[13] = PAD4;
            if (width == 7) row[7] = PAD8;
            for (uint256 i = 0; i < (width + 1) / 2; ++i) {
                row[i] = hash2.poseidon([row[2 * i], row[2 * i + 1]]);
            }
        }
        return row[0];
    }
}
