// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Groth16Proofs, IShuffleVerifier} from "./Groth16Proofs.sol";
import {IPoseidon2, IPoseidon5} from "./PokerCommitments.sol";
import {PokerProofStatements} from "./PokerProofStatements.sol";

/// @dev The table checks the shuffler, sequence and deadline and supplies
/// the context, current accepted root and validated joint key.
library PokerShuffleChain {
    // Poseidon commitment to the v1 public deck ((0,1),(index+1)*Base8).
    uint256 internal constant INITIAL_ROOT =
        16231056208984299105509059996057328284881480795991085927082858543504076945610;

    struct Verifier {
        IPoseidon2 hash2;
        IPoseidon5 hash5;
        IShuffleVerifier shuffle;
    }

    /// @dev Returns the expected statement for logs if accepted. The table
    /// advances its stored root only after a valid verdict.
    function verify(
        Verifier memory verifier,
        uint256 ctx,
        uint256 previousRoot,
        uint256[2] memory jointKey,
        uint256[2] memory shufflerKey,
        uint256[208] calldata deck,
        bytes calldata proof,
        uint256 failureGasReserve
    ) public view returns (bool, uint256[6] memory) {
        uint256[6] memory expected = PokerProofStatements.shuffle(
            verifier.hash2, verifier.hash5, ctx, previousRoot, jointKey, shufflerKey, deck
        );
        if (!Groth16Proofs.verifyShuffle(verifier.shuffle, proof, expected, failureGasReserve)) {
            uint256[6] memory empty;
            return (false, empty);
        }
        return (true, expected);
    }
}
