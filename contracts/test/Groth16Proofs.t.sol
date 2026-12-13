// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Groth16Proofs} from "../src/Groth16Proofs.sol";

contract Groth16ProofsTest {
    address private constant TABLE = 0x1111111111111111111111111111111111111111;
    bytes32 private constant MATCH_ID = 0x2222222222222222222222222222222222222222222222222222222222222222;
    address private constant ACTOR = 0x3333333333333333333333333333333333333333;
    uint256 private constant FP = 21888242871839275222246405745257275088696311157297823662689037894645226208583;

    function testContextMatchesIndependentSyntheticVector() public pure {
        require(
            Groth16Proofs.context(31337, TABLE, MATCH_ID, 1, 1, 4, ACTOR)
                == 2476532825060309934780238676928879007201999737554008309014251366816936430131,
            "context vector mismatch"
        );
    }

    function testProofDecodesSolidityG2Order() public view {
        uint256[2] memory a = [uint256(11), 12];
        uint256[2][2] memory b = [[uint256(22), 21], [uint256(24), 23]];
        uint256[2] memory c = [uint256(31), 32];
        Groth16Proofs.Proof memory proof = this.decode(abi.encode(a, b, c));
        require(proof.a[0] == 11 && proof.c[1] == 32, "G1 mismatch");
        require(proof.b[0][0] == 22 && proof.b[0][1] == 21, "first G2 mismatch");
        require(proof.b[1][0] == 24 && proof.b[1][1] == 23, "second G2 mismatch");
    }

    function testRejectsMalformedProofLength() public {
        bytes memory malformed = new bytes(255);
        try this.decode(malformed) {
            revert("malformed length accepted");
        } catch (bytes memory reason) {
            require(
                keccak256(reason) == keccak256(abi.encodeWithSelector(Groth16Proofs.MalformedProofLength.selector, 255)),
                "unexpected error"
            );
        }
    }

    function testChecksEveryProofCoordinateAgainstThePairingBaseField() public view {
        uint256[8] memory words;
        words[7] = FP - 1;
        require(this.decode(abi.encode(words)).c[1] == FP - 1, "canonical coordinate rejected");
        words[7] = 0;

        for (uint256 i = 0; i < words.length; ++i) {
            words[i] = FP;
            try this.decode(abi.encode(words)) {
                revert("noncanonical coordinate accepted");
            } catch (bytes memory reason) {
                require(
                    keccak256(reason)
                        == keccak256(abi.encodeWithSelector(Groth16Proofs.NonCanonicalProofCoordinate.selector, i)),
                    "unexpected error"
                );
            }
            words[i] = 0;
        }
    }

    function decode(bytes calldata encoded) external pure returns (Groth16Proofs.Proof memory) {
        return Groth16Proofs.decode(encoded);
    }
}
