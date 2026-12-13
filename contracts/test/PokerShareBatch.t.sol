// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Groth16Proofs, IDecryptShareVerifier} from "../src/Groth16Proofs.sol";
import {IPoseidon2} from "../src/PokerCommitments.sol";
import {PokerProofStatements} from "../src/PokerProofStatements.sol";
import {PokerShareBatch} from "../src/PokerShareBatch.sol";
import {VmArtifacts, ISyntheticHoleShareVectors} from "./Groth16Evm.t.sol";
import {PoseidonFixtures} from "./PoseidonFixtures.sol";

contract PokerSharePositionsTest {
    function testEachHoleDutyExcludesOwnCardsForEverySupportedSeat() public pure {
        for (uint8 seats = 3; seats <= 4; ++seats) {
            for (uint8 seat = 0; seat < seats; ++seat) {
                uint256 mask = PokerShareBatch.positions(PokerShareBatch.Duty(seats, seat, 2, 255, 0));
                for (uint8 index = 0; index < 2 * seats; ++index) {
                    require((((mask >> index) & 1) != 0) == (index / 2 != seat), "hole obligation disagrees");
                }
                require((mask >> (2 * seats)) == 0, "non-hole position required");
            }
        }
    }

    function testFoldedSeatOwesOnlyTheCurrentBoardStreet() public pure {
        require(PokerShareBatch.positions(PokerShareBatch.Duty(3, 1, 4, 1, 2)) == 0x1c0, "wrong flop");
        require(PokerShareBatch.positions(PokerShareBatch.Duty(3, 1, 4, 2, 2)) == 0x200, "wrong turn");
        require(PokerShareBatch.positions(PokerShareBatch.Duty(3, 1, 4, 3, 2)) == 0x400, "wrong river");
        require(PokerShareBatch.positions(PokerShareBatch.Duty(4, 3, 4, 3, 8)) == (uint256(1) << 12), "wrong 4-seat river");
    }

    function testBoardAndShowdownPositionsForEveryConfiguredSeatCount() public pure {
        for (uint8 seats = 3; seats <= 4; ++seats) {
            uint8 start = 2 * seats;
            for (uint8 seat; seat < seats; ++seat) {
                uint16 folded = uint16(1) << seat;
                require(PokerShareBatch.positions(PokerShareBatch.Duty(seats, seat, 4, 1, folded)) == (uint256(7) << start),
                    "wrong flop positions");
                require(PokerShareBatch.positions(PokerShareBatch.Duty(seats, seat, 4, 2, folded)) == (uint256(1) << (start + 3)),
                    "wrong turn position");
                require(PokerShareBatch.positions(PokerShareBatch.Duty(seats, seat, 4, 3, folded)) == (uint256(1) << (start + 4)),
                    "wrong river position");
                require(PokerShareBatch.positions(PokerShareBatch.Duty(seats, seat, 5, 3, 0)) == (uint256(3) << (2 * seat)),
                    "wrong showdown positions");
            }
        }
    }

    function testUnsupportedSeatCountsHaveNoShareDuty() public view {
        for (uint256 seats; seats <= type(uint8).max; ++seats) {
            if (seats == 3 || seats == 4) continue;
            _expectInvalidDuty(PokerShareBatch.Duty(uint8(seats), 0, 2, 255, 0));
        }
    }

    function testOnlyEligibleShowdownSeatOwesOwnHoleShares() public view {
        require(PokerShareBatch.positions(PokerShareBatch.Duty(3, 1, 5, 3, 1)) == 0x0c, "wrong showdown positions");
        _expectInvalidDuty(PokerShareBatch.Duty(3, 1, 5, 3, 2));
        _expectInvalidDuty(PokerShareBatch.Duty(3, 1, 4, 0, 0));
        _expectInvalidDuty(PokerShareBatch.Duty(3, 1, 3, 3, 0));
        _expectInvalidDuty(PokerShareBatch.Duty(3, 3, 2, 255, 0));
        _expectInvalidDuty(PokerShareBatch.Duty(17, 1, 2, 255, 0));
    }

    function positionMask(PokerShareBatch.Duty calldata duty) external pure returns (uint256) {
        return PokerShareBatch.positions(duty);
    }

    function _expectInvalidDuty(PokerShareBatch.Duty memory duty) private view {
        try this.positionMask(duty) {
            revert("unauthorized duty accepted");
        } catch (bytes memory reason) {
            require(bytes4(reason) == PokerShareBatch.InvalidShareDuty.selector, "unexpected duty error");
        }
    }
}

contract PokerShareBatchTest {
    VmArtifacts private constant VM = VmArtifacts(address(uint160(uint256(keccak256("hevm cheat code")))));
    // Synthetic reserve exercises the gas boundary. Settlement has its own budget.
    uint256 private constant FAILURE_RESERVE = 100_000;

    ISyntheticHoleShareVectors private vectors;
    IDecryptShareVerifier private shareVerifier;
    IPoseidon2 private hash2;
    uint256 private deckRoot;
    uint256[2] private registeredKey;

    function setUp() public {
        vectors = ISyntheticHoleShareVectors(_deployArtifact("SyntheticHoleShareVectors.sol:SyntheticHoleShareVectors"));
        shareVerifier = IDecryptShareVerifier(_deployArtifact("decryptShareVerifier.sol:DecryptShareVerifier"));
        hash2 = IPoseidon2(PoseidonFixtures.hash2());
        (uint256[12][4] memory signals,) = vectors.hole();
        deckRoot = signals[0][1];
        registeredKey = [signals[0][3], signals[0][4]];
    }

    function testCompleteRealBatchReturnsStatementsInSubmissionOrder() public view {
        PokerShareBatch.ShareSubmission[] memory submissions = _submissions();
        PokerShareBatch.ShareSubmission memory first = submissions[0];
        submissions[0] = submissions[3];
        submissions[3] = first;
        (bool valid, uint256[12][] memory statements) = this.verifyHoleBatch(submissions);
        require(valid && statements.length == 4, "valid batch rejected");
        (uint256[12][4] memory expected,) = vectors.hole();
        for (uint256 i = 0; i < submissions.length; ++i) {
            uint256 index = submissions[i].index;
            require(keccak256(abi.encode(statements[i])) == keccak256(abi.encode(expected[index - 2])), "wrong statement");
        }
    }

    function testWrongLastProofReturnsFalseWithoutAcceptedStatements() public view {
        PokerShareBatch.ShareSubmission[] memory submissions = _submissions();
        submissions[3].proof = submissions[2].proof;
        (bool valid, uint256[12][] memory statements) = this.verifyHoleBatch(submissions);
        require(!valid && statements.length == 0, "bad proof accepted or statements returned");
    }

    function testAllFormatsAreCheckedBeforeAnInvalidProofVerdict() public view {
        PokerShareBatch.ShareSubmission[] memory submissions = _submissions();
        submissions[0].proof = submissions[1].proof;
        bytes memory lastProof = submissions[3].proof;
        submissions[3].proof = new bytes(255);
        _expectRevert(submissions, 5_000_000, Groth16Proofs.MalformedProofLength.selector);
        submissions[3].proof = lastProof;
        submissions[3].share[0] = Groth16Proofs.SCALAR_FIELD;
        _expectRevert(submissions, 5_000_000, PokerProofStatements.NonCanonicalCoordinate.selector);
    }

    function testRejectsMissingDuplicateOwnAndFuturePositions() public view {
        PokerShareBatch.ShareSubmission[] memory submissions = _submissions();
        submissions[3].index = 4;
        _expectRevert(submissions, 5_000_000, PokerShareBatch.InvalidShareBatchPositions.selector);
        submissions[3].index = 0;
        _expectRevert(submissions, 5_000_000, PokerShareBatch.InvalidShareBatchPositions.selector);
        submissions[3].index = 6;
        _expectRevert(submissions, 5_000_000, PokerShareBatch.InvalidShareBatchPositions.selector);
        PokerShareBatch.ShareSubmission[] memory missing = new PokerShareBatch.ShareSubmission[](3);
        for (uint256 i = 0; i < missing.length; ++i) missing[i] = submissions[i];
        _expectRevert(missing, 5_000_000, PokerShareBatch.InvalidShareBatchPositions.selector);
    }

    function testValidBatchWithInsufficientFailureReserveHasNoVerdict() public view {
        _expectRevert(_submissions(), 500_000, Groth16Proofs.InsufficientVerificationGas.selector);
    }

    function verifyHoleBatch(PokerShareBatch.ShareSubmission[] calldata submissions)
        external view returns (bool, uint256[12][] memory)
    {
        uint256 ctx = Groth16Proofs.context(
            31337,
            0x1111111111111111111111111111111111111111,
            0x69fd320045040b374b02f6609e831bce06ae930634c4a7a747464a87b0f1339e,
            1, 2, 5, 0x3333333333333333333333333333333333333333
        );
        (bool valid, uint256[12][] memory statements) = PokerShareBatch.verify(
            hash2, shareVerifier, PokerShareBatch.Duty(3, 0, 2, 255, 0),
            PokerShareBatch.StatementState(ctx, deckRoot, registeredKey), submissions, FAILURE_RESERVE
        );
        if (!valid) require(gasleft() >= FAILURE_RESERVE, "failure reserve consumed");
        return (valid, statements);
    }

    function _submissions() private view returns (PokerShareBatch.ShareSubmission[] memory submissions) {
        (uint256[12][4] memory signals, bytes[4] memory proofs) = vectors.hole();
        submissions = new PokerShareBatch.ShareSubmission[](signals.length);
        for (uint256 i = 0; i < signals.length; ++i) {
            uint256[12] memory inputs = signals[i];
            submissions[i] = PokerShareBatch.ShareSubmission(
                uint8(inputs[2]), [inputs[5], inputs[6], inputs[7], inputs[8]], [inputs[9], inputs[10]], proofs[i]
            );
        }
    }

    function _expectRevert(PokerShareBatch.ShareSubmission[] memory submissions, uint256 gasLimit, bytes4 selector)
        private view
    {
        try this.verifyHoleBatch{gas: gasLimit}(submissions) {
            revert("expected rejection before a proof verdict");
        } catch (bytes memory reason) {
            require(bytes4(reason) == selector, "unexpected batch error");
        }
    }

    function _deployArtifact(string memory path) private returns (address) {
        return _deploy(VM.getCode(path));
    }

    function _deploy(bytes memory creationCode) private returns (address deployed) {
        assembly ("memory-safe") {
            deployed := create(0, add(creationCode, 0x20), mload(creationCode))
        }
        require(deployed.code.length != 0, "fixture deployment failed");
    }
}
