// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {
    Groth16Proofs, IKeyOwnershipVerifier, IShuffleVerifier, IDecryptShareVerifier
} from "../src/Groth16Proofs.sol";
import {IPoseidon2, IPoseidon5, PokerCommitments} from "../src/PokerCommitments.sol";
import {PokerProofStatements} from "../src/PokerProofStatements.sol";
import {PokerBabyJub} from "../src/PokerBabyJub.sol";
import {PoseidonFixtures} from "./PoseidonFixtures.sol";

interface VmArtifacts {
    function getCode(string calldata artifactPath) external view returns (bytes memory creationCode);
    function chainId(uint256 chainId) external;
}

interface ISyntheticHoleShareVectors {
    function hole() external pure returns (uint256[12][4] memory, bytes[4] memory);
}

interface ISyntheticCryptoVectors {
    function key() external pure returns (uint256[4] memory, bytes memory);
    function shuffle() external pure returns (uint256[6] memory, bytes memory);
    function initialDeck() external pure returns (uint256[208] memory);
    function shuffledDeck() external pure returns (uint256[208] memory);
    function playerKeys() external pure returns (uint256[2][3] memory);
    function board() external pure returns (uint256[12][3] memory, bytes[3] memory, uint8);
}

interface ISyntheticLaterShuffleVectors {
    function secondKey() external pure returns (uint256[4] memory, bytes memory);
    function thirdKey() external pure returns (uint256[4] memory, bytes memory);
    function secondShuffle() external pure returns (uint256[6] memory, bytes memory);
    function finalShuffle() external pure returns (uint256[6] memory, bytes memory);
    function secondDeck() external pure returns (uint256[208] memory);
    function finalDeck() external pure returns (uint256[208] memory);
}

contract Groth16EvmTest {
    VmArtifacts private constant VM = VmArtifacts(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant TABLE = 0x1111111111111111111111111111111111111111;
    bytes32 private constant MATCH_ID = 0x69fd320045040b374b02f6609e831bce06ae930634c4a7a747464a87b0f1339e;
    address private constant ACTOR = 0x3333333333333333333333333333333333333333;
    uint8 private constant BOARD_INDEX = 6;
    uint256 private constant FAILURE_RESERVE = 100_000;

    ISyntheticCryptoVectors private vectors;
    ISyntheticHoleShareVectors private holeVectors;
    ISyntheticLaterShuffleVectors private laterVectors;
    IKeyOwnershipVerifier private keyVerifier;
    IShuffleVerifier private shuffleVerifier;
    IDecryptShareVerifier private shareVerifier;
    IPoseidon2 private hash2;
    IPoseidon5 private hash5;

    function setUp() public {
        // Run node circuits/scripts/prepare-evm.mjs before forge test. Absent
        // artifacts fail setup, so a passing run must execute real verifiers.
        vectors = ISyntheticCryptoVectors(_deploy(VM.getCode("SyntheticCryptoVectors.sol:SyntheticCryptoVectors")));
        holeVectors = ISyntheticHoleShareVectors(_deploy(VM.getCode("SyntheticHoleShareVectors.sol:SyntheticHoleShareVectors")));
        laterVectors = ISyntheticLaterShuffleVectors(
            _deploy(VM.getCode("SyntheticLaterShuffleVectors.sol:SyntheticLaterShuffleVectors"))
        );
        keyVerifier = IKeyOwnershipVerifier(_deploy(VM.getCode("keyOwnershipVerifier.sol:KeyOwnershipVerifier")));
        shuffleVerifier = IShuffleVerifier(_deploy(VM.getCode("shuffleVerifier.sol:ShuffleVerifier")));
        shareVerifier = IDecryptShareVerifier(_deploy(VM.getCode("decryptShareVerifier.sol:DecryptShareVerifier")));
        hash2 = IPoseidon2(PoseidonFixtures.hash2());
        hash5 = IPoseidon5(PoseidonFixtures.hash5(address(hash2)));
    }

    function testActualKeyProofRejectsAnotherSequence() public view {
        (uint256[4] memory exported, bytes memory proof) = vectors.key();
        uint256[2] memory publicKey = [exported[1], exported[2]];
        uint256[4] memory expected = PokerProofStatements.key(hash2, _context(0, 0, 1), publicKey);
        require(keccak256(abi.encode(expected)) == keccak256(abi.encode(exported)), "key signals disagree");
        require(this.verifyKey(proof, expected), "real key proof rejected");

        expected = PokerProofStatements.key(hash2, _context(0, 0, 2), publicKey);
        require(!this.verifyKey(proof, expected), "key proof replay accepted");
    }

    function testDevelopmentVerifiersCannotBeDeployedOnArbitrumSepolia() public {
        bytes[3] memory initCode = [
            VM.getCode("keyOwnershipVerifier.sol:KeyOwnershipVerifier"),
            VM.getCode("shuffleVerifier.sol:ShuffleVerifier"),
            VM.getCode("decryptShareVerifier.sol:DecryptShareVerifier")
        ];
        VM.chainId(421614);
        for (uint256 i; i < initCode.length; ++i) {
            bytes memory code = initCode[i];
            address deployed;
            assembly ("memory-safe") {
                deployed := create(0, add(code, 32), mload(code))
            }
            require(deployed == address(0), "DEV ONLY verifier deployed on Sepolia");
        }
        (uint256[4] memory signals, bytes memory proof) = vectors.key();
        (bool ok,) = address(this).staticcall(abi.encodeCall(this.verifyKey, (proof, signals)));
        require(!ok, "DEV ONLY verifier usable on Sepolia");
    }

    function testLowGasCannotReportAValidProofAsInvalid() public view {
        (uint256[4] memory signals, bytes memory proof) = vectors.key();
        require(this.verifyKey{gas: 500_000}(proof, signals), "real key proof must fit the budget");
        Groth16Proofs.Proof memory points = abi.decode(proof, (Groth16Proofs.Proof));
        require(
            !keyVerifier.verifyProof{gas: 120_000}(points.a, points.b, points.c, signals),
            "raw verifier must reach its precompile failure branch"
        );

        try this.verifyKey{gas: 120_000}(proof, signals) returns (bool) {
            revert("low gas returned a proof verdict");
        } catch (bytes memory reason) {
            require(
                keccak256(reason) == keccak256(abi.encodeWithSelector(Groth16Proofs.InsufficientVerificationGas.selector)),
                "unexpected low gas error"
            );
        }
    }

    function testKeyVerificationWithFailureReserveDistinguishesInvalidProofFromLowGas() public view {
        (uint256[4] memory signals, bytes memory proof) = vectors.key();
        require(this.verifyKeyWithFailureReserve{gas: 600_000}(proof, signals), "real key proof rejected");

        uint256[2] memory publicKey = [signals[1], signals[2]];
        uint256[4] memory staleSignals = PokerProofStatements.key(hash2, _context(0, 0, 2), publicKey);
        require(!this.verifyKeyWithFailureReserve{gas: 600_000}(proof, staleSignals), "replay proof accepted");

        // The unreserved adapter already proves 500,000 gas sufficient for this proof.
        try this.verifyKeyWithFailureReserve{gas: 500_000}(proof, signals) returns (bool) {
            revert("verification spent the failure reserve");
        } catch (bytes memory reason) {
            require(bytes4(reason) == Groth16Proofs.InsufficientVerificationGas.selector, "wrong reserve error");
        }
    }

    function testActualShuffleProofChecksThePublishedDeck() public view {
        (uint256[6] memory exported, bytes memory proof) = vectors.shuffle();
        uint256[208] memory deck = vectors.shuffledDeck();
        uint256 prevRoot = this.root(vectors.initialDeck());
        uint256[2] memory jointKey = PokerBabyJub.jointKey(_playerKeys());
        uint256[6] memory expected = this.shuffleSignals(prevRoot, jointKey, deck);
        require(keccak256(abi.encode(expected)) == keccak256(abi.encode(exported)), "shuffle signals disagree");
        require(this.verifyShuffle(proof, expected), "real shuffle proof rejected");

        // Replace the first complete ciphertext with another valid point pair.
        for (uint256 i = 0; i < 4; ++i) deck[i] = deck[4 + i];
        expected = this.shuffleSignals(prevRoot, jointKey, deck);
        require(expected[2] != exported[2], "published deck edit did not change the root");
        require(!this.verifyShuffle(proof, expected), "changed published deck accepted");
    }

    function testActualShuffleProofRejectsAnotherRegisteredKey() public view {
        (uint256[6] memory expected, bytes memory proof) = vectors.shuffle();
        uint256[2] memory otherKey = vectors.playerKeys()[1];
        expected[5] = hash5.poseidon([uint256(2), expected[0], otherKey[0], otherKey[1], uint256(0)]);
        require(!this.verifyShuffle(proof, expected), "other registered key accepted");
    }

    function testActualShareProofRejectsAProofFromAnotherAllowedPosition() public view {
        (uint256[12][4] memory exported, bytes[4] memory proofs) = holeVectors.hole();
        (uint256[4] memory keySignals,) = vectors.key();
        uint256[208] memory deck = laterVectors.finalDeck();
        uint256 deckRoot = this.root(deck);
        uint256[12] memory expected = _shareSignals(deck, deckRoot, keySignals, 2, [exported[0][9], exported[0][10]]);
        uint256[12] memory otherExpected = _shareSignals(deck, deckRoot, keySignals, 3, [exported[1][9], exported[1][10]]);
        require(keccak256(abi.encode(expected)) == keccak256(abi.encode(exported[0])), "share signals disagree");
        require(keccak256(abi.encode(otherExpected)) == keccak256(abi.encode(exported[1])), "other share signals disagree");
        require(this.verifyShare{gas: 500_000}(proofs[0], expected), "real share proof must fit the budget");
        require(this.verifyShare(proofs[1], otherExpected), "replacement must be a valid proof for its own position");
        require(!this.verifyShare(proofs[1], expected), "wrong-position proof accepted");
    }

    function testActualBoardProofsOpenThePublicCardOnChain() public view {
        (uint256[12][3] memory exported, bytes[3] memory proofs, uint8 card) = vectors.board();
        uint256[208] memory deck = laterVectors.finalDeck();
        uint256 deckRoot = this.root(deck);
        uint256 offset = 4 * uint256(BOARD_INDEX);
        uint256[4] memory ciphertext = [deck[offset], deck[offset + 1], deck[offset + 2], deck[offset + 3]];
        uint256[2][] memory keys = _playerKeys();
        uint256[2][] memory shares = new uint256[2][](keys.length);
        for (uint256 seat = 0; seat < keys.length; ++seat) {
            shares[seat] = _verifiedBoardShare(keys[seat], deckRoot, ciphertext, seat, exported[seat], proofs[seat]);
        }
        require(PokerBabyJub.openCard([ciphertext[2], ciphertext[3]], shares) == card, "wrong board card");

        shares = _firstTwo(shares);
        try this.openCard([ciphertext[2], ciphertext[3]], shares) {
            revert("partial board opened");
        } catch (bytes memory reason) {
            require(bytes4(reason) == PokerBabyJub.UnknownCard.selector, "unexpected partial opening error");
        }
    }

    function testAggregateCanBeIdentityWithValidIndividualKeys() public view {
        uint256[2][] memory keys = _firstTwo(_playerKeys());
        keys[1] = [Groth16Proofs.SCALAR_FIELD - keys[0][0], keys[0][1]];
        uint256[2] memory aggregate = PokerBabyJub.jointKey(keys);
        require(aggregate[0] == 0 && aggregate[1] == 1, "identity aggregate must be detected");
    }

    function testCardOpeningCoversBothEndsOfTheCardTable() public view {
        uint256[208] memory deck = vectors.initialDeck();
        uint256[2][] memory shares = new uint256[2][](1);
        shares[0] = [Groth16Proofs.SCALAR_FIELD - deck[2], deck[3]]; // -Base8
        require(PokerBabyJub.openCard([uint256(0), 1], shares) == 0, "identity ciphertext S did not open");
        require(PokerBabyJub.openCard([deck[202], deck[203]], shares) == 51, "last card did not open");
    }

    function testShareStatementRejectsNoncanonicalCoordinatesAndPaddingPositions() public view {
        (uint256[12][4] memory exported,) = holeVectors.hole();
        uint256[12] memory signals = exported[0];
        uint256[2] memory key = [signals[3], signals[4]];
        uint256[4] memory ciphertext = [signals[5], signals[6], signals[7], signals[8]];
        uint256[2] memory share = [signals[9], signals[10]];
        uint256 deckRoot = signals[1];
        uint8 index = uint8(signals[2]);

        try this.shareSignals(deckRoot, 52, key, ciphertext, share) {
            revert("padding index accepted");
        } catch (bytes memory reason) {
            require(
                keccak256(reason) == keccak256(abi.encodeWithSelector(PokerProofStatements.InvalidDeckPosition.selector, 52)),
                "unexpected invalid position error"
            );
        }
        for (uint256 i = 5; i <= 10; ++i) {
            if (i < 9) ciphertext[i - 5] = signals[i] + Groth16Proofs.SCALAR_FIELD;
            else share[i - 9] = signals[i] + Groth16Proofs.SCALAR_FIELD;
            try this.shareSignals(deckRoot, index, key, ciphertext, share) {
                revert("noncanonical share statement accepted");
            } catch (bytes memory reason) {
                require(
                    keccak256(reason)
                        == keccak256(abi.encodeWithSelector(PokerProofStatements.NonCanonicalCoordinate.selector, i)),
                    "unexpected noncanonical coordinate error"
                );
            }
            if (i < 9) ciphertext[i - 5] = signals[i];
            else share[i - 9] = signals[i];
        }
    }

    function testDeckRejectsANoncanonicalFieldAlias() public view {
        uint256[208] memory deck = vectors.initialDeck();
        deck[0] = Groth16Proofs.SCALAR_FIELD; // Field alias of the first R.x, which is zero.
        try this.root(deck) {
            revert("noncanonical deck accepted");
        } catch (bytes memory reason) {
            require(
                keccak256(reason)
                    == keccak256(abi.encodeWithSelector(PokerCommitments.NonCanonicalDeckCoordinate.selector, 0)),
                "unexpected deck alias failure"
            );
        }
    }

    function root(uint256[208] calldata deck) external view returns (uint256) {
        return PokerCommitments.deckRoot(hash2, hash5, deck);
    }

    function shuffleSignals(uint256 previousRoot, uint256[2] calldata jointKey, uint256[208] calldata deck)
        external view returns (uint256[6] memory)
    {
        return PokerProofStatements.shuffle(hash2, hash5, _context(1, 1, 2), previousRoot, jointKey, vectors.playerKeys()[0], deck);
    }

    function shareSignals(
        uint256 deckRoot,
        uint8 index,
        uint256[2] calldata key,
        uint256[4] calldata ciphertext,
        uint256[2] calldata share
    ) external view returns (uint256[12] memory) {
        return PokerProofStatements.share(hash2, _context(1, 2, 5), deckRoot, index, key, ciphertext, share);
    }

    function verifyKey(bytes calldata proof, uint256[4] calldata signals) external view returns (bool) {
        return Groth16Proofs.verifyKey(keyVerifier, proof, signals);
    }

    function verifyKeyWithFailureReserve(bytes calldata proof, uint256[4] calldata signals) external view returns (bool) {
        bool valid = Groth16Proofs.verifyKey(keyVerifier, proof, signals, FAILURE_RESERVE);
        if (!valid) require(gasleft() >= FAILURE_RESERVE, "failure reserve consumed");
        return valid;
    }

    function verifyShuffle(bytes calldata proof, uint256[6] calldata signals) external view returns (bool) {
        return Groth16Proofs.verifyShuffle(shuffleVerifier, proof, signals);
    }

    function verifyShare(bytes calldata proof, uint256[12] calldata signals) external view returns (bool) {
        return Groth16Proofs.verifyShare(shareVerifier, proof, signals);
    }

    function openCard(uint256[2] calldata encryptedS, uint256[2][] calldata shares) external pure returns (uint8) {
        return PokerBabyJub.openCard(encryptedS, shares);
    }

    function _playerKeys() private view returns (uint256[2][] memory keys) {
        uint256[2][3] memory registered = vectors.playerKeys();
        keys = new uint256[2][](registered.length);
        for (uint256 i = 0; i < registered.length; ++i) keys[i] = registered[i];
    }

    function _firstTwo(uint256[2][] memory points) private pure returns (uint256[2][] memory pair) {
        pair = new uint256[2][](2);
        pair[0] = points[0];
        pair[1] = points[1];
    }

    function _verifiedBoardShare(
        uint256[2] memory key,
        uint256 deckRoot,
        uint256[4] memory ciphertext,
        uint256 seat,
        uint256[12] memory exported,
        bytes memory proof
    ) private view returns (uint256[2] memory share) {
        // The fixture actors are 0x33..33, 0x34..34 and 0x35..35.
        address actor = address(uint160(ACTOR) + uint160(seat) * (type(uint160).max / 255));
        uint256 ctx = Groth16Proofs.context(31337, TABLE, MATCH_ID, 1, 4, 9, actor);
        share = [exported[9], exported[10]];
        uint256[12] memory expected = PokerProofStatements.share(hash2, ctx, deckRoot, BOARD_INDEX, key, ciphertext, share);
        require(keccak256(abi.encode(expected)) == keccak256(abi.encode(exported)), "board signals disagree");
        require(this.verifyShare(proof, expected), "real board share rejected");
    }

    function _shareSignals(
        uint256[208] memory deck,
        uint256 deckRoot,
        uint256[4] memory key,
        uint8 index,
        uint256[2] memory share
    ) private view returns (uint256[12] memory) {
        uint256[4] memory ciphertext;
        for (uint256 i = 0; i < 4; ++i) ciphertext[i] = deck[4 * uint256(index) + i];
        return PokerProofStatements.share(hash2, _context(1, 2, 5), deckRoot, index, [key[1], key[2]], ciphertext, share);
    }

    function _context(uint32 handId, uint8 phase, uint32 seq) private pure returns (uint256) {
        return Groth16Proofs.context(31337, TABLE, MATCH_ID, handId, phase, seq, ACTOR);
    }

    function _deploy(bytes memory creationCode) private returns (address deployed) {
        assembly ("memory-safe") {
            deployed := create(0, add(creationCode, 0x20), mload(creationCode))
        }
        require(deployed.code.length != 0, "fixture deployment failed");
    }
}
