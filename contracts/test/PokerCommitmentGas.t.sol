// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Groth16Proofs} from "../src/Groth16Proofs.sol";
import {IPoseidon2, IPoseidon5, PokerCommitments} from "../src/PokerCommitments.sol";
import {ISyntheticCryptoVectors, VmArtifacts} from "./Groth16Evm.t.sol";
import {PoseidonFixtures} from "./PoseidonFixtures.sol";

contract PokerCommitmentGasTest {
    VmArtifacts private constant VM = VmArtifacts(address(uint160(uint256(keccak256("hevm cheat code")))));
    IPoseidon2 private hash2;
    IPoseidon5 private hash5;
    IPoseidon2 private hash2WithConstants;
    IPoseidon5 private sparse5;
    ISyntheticCryptoVectors private vectors;

    function setUp() public {
        hash2 = IPoseidon2(PoseidonFixtures.reference2());
        hash5 = IPoseidon5(PoseidonFixtures.reference5());
        hash2WithConstants = IPoseidon2(PoseidonFixtures.hash2());
        sparse5 = IPoseidon5(PoseidonFixtures.hash5(address(hash2WithConstants)));
        vectors = ISyntheticCryptoVectors(_deploy(VM.getCode("SyntheticCryptoVectors.sol:SyntheticCryptoVectors")));
    }

    function testGasCurrentShuffleCommitment() public view {
        (uint256[6] memory signals,) = vectors.shuffle();
        require(this.currentRoot(vectors.shuffledDeck()) == signals[2], "current root changed");
    }

    function testGasFixedPaddingShuffleCommitment() public view {
        (uint256[6] memory signals,) = vectors.shuffle();
        require(this.fixedPaddingRoot(vectors.shuffledDeck()) == signals[2], "fixed padding changed proof statement");
    }

    function testGasSparsePoseidonShuffleCommitment() public view {
        (uint256[6] memory signals,) = vectors.shuffle();
        require(this.sparseRoot(vectors.shuffledDeck()) == signals[2], "sparse root changed proof statement");
    }

    function testGasOptimizedShuffleCommitment() public view {
        (uint256[6] memory signals,) = vectors.shuffle();
        require(this.optimizedRoot(vectors.shuffledDeck()) == signals[2], "optimized root changed proof statement");
    }

    function testFuzzSparsePoseidonMatchesReference(uint256[5] calldata words) public view {
        uint256[2] memory pair = [words[3], words[4]];
        require(hash2WithConstants.poseidon(pair) == hash2.poseidon(pair), "Poseidon2 mismatch");
        require(sparse5.poseidon(words) == hash5.poseidon(words), "Poseidon5 mismatch");
    }

    function testSparsePoseidonMatchesReferenceAtFieldBoundaries() public view {
        uint256 p = Groth16Proofs.SCALAR_FIELD;
        this.testFuzzSparsePoseidonMatchesReference([uint256(0), 0, 0, 0, 0]);
        this.testFuzzSparsePoseidonMatchesReference([p - 1, p, p + 1, type(uint256).max, p - 1]);
        this.testFuzzSparsePoseidonMatchesReference([p, p, p, p, p]);
    }

    function testFixedPaddingMatchesOnCanonicalMutationsAndRejectsFieldAliases() public view {
        uint256[208] memory deck = vectors.shuffledDeck();
        for (uint256 i; i < 3; ++i) {
            uint256 word = (i == 0 ? 0 : i == 1 ? 48 : 51) * 4;
            deck[word] = addmod(deck[word], 1, Groth16Proofs.SCALAR_FIELD);
            require(this.fixedPaddingRoot(deck) == this.currentRoot(deck), "padding altered the deck commitment");
            require(this.optimizedRoot(deck) == this.currentRoot(deck), "optimized deck commitment differs");
        }
        deck[207] = Groth16Proofs.SCALAR_FIELD;
        (bool ok, bytes memory reason) = address(this).staticcall(abi.encodeCall(this.fixedPaddingRoot, (deck)));
        require(!ok && bytes4(reason) == PokerCommitments.NonCanonicalDeckCoordinate.selector, "field alias accepted");
        (ok, reason) = address(this).staticcall(abi.encodeCall(this.optimizedRoot, (deck)));
        require(
            !ok && keccak256(reason) ==
                keccak256(abi.encodeWithSelector(PokerCommitments.NonCanonicalDeckCoordinate.selector, 207)),
            "optimized route accepted alias or reported wrong index"
        );
    }

    function currentRoot(uint256[208] calldata deck) external view returns (uint256) {
        return _referenceRoot(hash2, hash5, deck);
    }

    function fixedPaddingRoot(uint256[208] calldata deck) external view returns (uint256) {
        return PokerCommitments.deckRoot(hash2, hash5, deck);
    }

    function sparseRoot(uint256[208] calldata deck) external view returns (uint256) {
        return _referenceRoot(hash2WithConstants, sparse5, deck);
    }

    function optimizedRoot(uint256[208] calldata deck) external view returns (uint256) {
        return PokerCommitments.deckRoot(hash2WithConstants, sparse5, deck);
    }

    function _referenceRoot(IPoseidon2 hashPair, IPoseidon5 hashLeaf, uint256[208] calldata deck)
        private view returns (uint256)
    {
        // Baseline builds the entire tree, including padding leaves.
        uint256[64] memory row;
        for (uint256 index; index < 52; ++index) {
            uint256[5] memory leaf;
            leaf[0] = index;
            for (uint256 j; j < 4; ++j) {
                uint256 word = 4 * index + j;
                uint256 coordinate = deck[word];
                if (coordinate >= Groth16Proofs.SCALAR_FIELD) revert PokerCommitments.NonCanonicalDeckCoordinate(word);
                leaf[j + 1] = coordinate;
            }
            row[index] = hashLeaf.poseidon(leaf);
        }
        for (uint256 live = row.length; live > 1; live /= 2) {
            for (uint256 i; i < live / 2; ++i) {
                row[i] = hashPair.poseidon([row[2 * i], row[2 * i + 1]]);
            }
        }
        return row[0];
    }

    function _deploy(bytes memory initCode) private returns (address instance) {
        assembly ("memory-safe") { instance := create(0, add(initCode, 32), mload(initCode)) }
        require(instance != address(0), "fixture deployment failed");
    }
}
