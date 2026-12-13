// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// These signatures match the three distinct snarkjs-generated verifier contracts.
interface IKeyOwnershipVerifier {
    function verifyProof(uint256[2] calldata a, uint256[2][2] calldata b, uint256[2] calldata c, uint256[4] calldata signals)
        external view returns (bool);
}

interface IShuffleVerifier {
    function verifyProof(uint256[2] calldata a, uint256[2][2] calldata b, uint256[2] calldata c, uint256[6] calldata signals)
        external view returns (bool);
}

interface IDecryptShareVerifier {
    function verifyProof(uint256[2] calldata a, uint256[2][2] calldata b, uint256[2] calldata c, uint256[12] calldata signals)
        external view returns (bool);
}

library Groth16Proofs {
    uint16 internal constant PROTOCOL_VERSION = 1;
    uint256 internal constant SCALAR_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 internal constant BASE_FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583;
    uint256 internal constant PROOF_BYTES = 256;
    // Budget for the pinned generated verifiers, including the 12-input share
    // verifier. Leave room for call overhead and EVM gas forwarding.
    uint256 private constant VERIFIER_GAS = 400_000;
    uint256 private constant CALL_HEADROOM = 20_000;

    error MalformedProofLength(uint256 length);
    error NonCanonicalProofCoordinate(uint256 wordIndex);
    error InsufficientVerificationGas();

    struct Proof {
        uint256[2] a;
        uint256[2][2] b;
        uint256[2] c;
    }

    function context(
        uint256 chainId,
        address table,
        bytes32 matchId,
        uint32 handId,
        uint8 phase,
        uint32 seq,
        address actor
    ) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(PROTOCOL_VERSION, chainId, table, matchId, handId, phase, seq, actor)))
            % SCALAR_FIELD;
    }

    function decode(bytes calldata encoded) internal pure returns (Proof memory) {
        if (encoded.length != PROOF_BYTES) revert MalformedProofLength(encoded.length);

        // Each wire word is one affine coordinate, including each Fp2 limb.
        for (uint256 offset = 0; offset < PROOF_BYTES; offset += 32) {
            uint256 coordinate = uint256(bytes32(encoded[offset:offset + 32]));
            if (coordinate >= BASE_FIELD) revert NonCanonicalProofCoordinate(offset / 32);
        }
        return abi.decode(encoded, (Proof));
    }

    // Callers must derive expected signals from trusted table state and calldata.
    // A verifier revert propagates so it cannot be attributed as a bad proof.
    // snarkjs returns false when an internal precompile call fails. Prevent a
    // short gas limit from reaching that path with an otherwise valid proof.
    function verificationGas(uint256 gasReserve) private view returns (uint256) {
        if (gasleft() < VERIFIER_GAS + CALL_HEADROOM + gasReserve) revert InsufficientVerificationGas();
        return VERIFIER_GAS;
    }

    function verifyKey(IKeyOwnershipVerifier verifier, bytes calldata encoded, uint256[4] memory expected)
        internal view returns (bool)
    {
        return verifyKey(verifier, encoded, expected, 0);
    }

    function verifyKey(
        IKeyOwnershipVerifier verifier,
        bytes calldata encoded,
        uint256[4] memory expected,
        uint256 failureGasReserve
    ) internal view returns (bool) {
        Proof memory proof = decode(encoded);
        return verifier.verifyProof{gas: verificationGas(failureGasReserve)}(proof.a, proof.b, proof.c, expected);
    }

    function verifyShuffle(IShuffleVerifier verifier, bytes calldata encoded, uint256[6] memory expected)
        internal view returns (bool)
    {
        return verifyShuffle(verifier, encoded, expected, 0);
    }

    function verifyShuffle(
        IShuffleVerifier verifier,
        bytes calldata encoded,
        uint256[6] memory expected,
        uint256 failureGasReserve
    ) internal view returns (bool) {
        Proof memory proof = decode(encoded);
        return verifier.verifyProof{gas: verificationGas(failureGasReserve)}(proof.a, proof.b, proof.c, expected);
    }

    function verifyShare(IDecryptShareVerifier verifier, bytes calldata encoded, uint256[12] memory expected)
        internal view returns (bool)
    {
        return verifyDecodedShare(verifier, decode(encoded), expected, 0);
    }

    /// @dev Requires a proof already checked by decode and a reserve from trusted caller state.
    function verifyDecodedShare(
        IDecryptShareVerifier verifier,
        Proof memory proof,
        uint256[12] memory expected,
        uint256 gasReserve
    ) internal view returns (bool) {
        return verifier.verifyProof{gas: verificationGas(gasReserve)}(proof.a, proof.b, proof.c, expected);
    }
}
