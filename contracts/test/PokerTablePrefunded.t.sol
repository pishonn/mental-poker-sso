// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerMatchmaking} from "../src/PokerMatchmaking.sol";
import {PokerTable} from "../src/PokerTable.sol";
import {PokerTablePrefunded} from "../src/PokerTablePrefunded.sol";
import {PokerPrefundedRelay, IPrefundedTable} from "../src/PokerPrefundedRelay.sol";
import {PokerSessionRelay} from "../src/PokerSessionRelay.sol";
import {PokerShowdownLock} from "../src/PokerShowdownLock.sol";
import {SessionProofStub, VmSession} from "./PokerTableSession.t.sol";

interface VmBranch {
    function snapshotState() external returns (uint256);
    function revertToState(uint256) external returns (bool);
}

contract PokerTablePrefundedTest {
    address private constant CHEATS = address(uint160(uint256(keccak256("hevm cheat code"))));
    VmSession private constant VM = VmSession(CHEATS);
    bytes32 private constant DOMAIN = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant ENROLLMENT = keccak256("PrefundedEnrollment(address wallet,uint256 maxWei,bytes32 nonce,uint64 expiresAt,uint128 gasCap)");
    bytes32 private constant PROPOSAL = keccak256("MatchProposal(bytes32 proposalId,bytes32 roster,uint64 expiresAt)");
    bytes32 private constant CONSENT = keccak256("BudgetMatchConsent(bytes32 proposalId,bytes32 roster,uint64 expiresAt,address sessionKey,uint128 gasCap)");
    uint256 private constant STAKE = 0.001 ether;
    bytes32 private constant OFFER = bytes32(uint256(10));
    uint64 private constant EXPIRY = 7100;

    PokerTablePrefunded private table;
    PokerPrefundedRelay private relay;
    uint128 private cap;
    address[] private wallets;
    address[] private keys;
    uint256[] private stakes;

    function setUp() public {
        VM.chainId(31337);
        VM.warp(100);
        relay = new PokerPrefundedRelay();
        cap = relay.gasBudgetPerPlayer();
        address proof = address(new SessionProofStub());
        table = new PokerTablePrefunded(PokerMatchmaking.QueueConfig(VM.addr(1), 3, 16, 24, new uint256[](0)),
            PokerTable.ProofConfig(proof, proof, proof, proof, proof), 90, 60, address(relay));
        for (uint256 i; i < 3; ++i) {
            address player = VM.addr(i + 2);
            wallets.push(player);
            keys.push(VM.addr(i + 12));
            stakes.push(STAKE);
            VM.deal(player, STAKE + cap);
            VM.prank(player);
            table.depositCollateral{value: STAKE + cap}();
        }
    }

    function testAnOrphanedOpeningCanOnlyReuseItsOriginalReservation() public {
        _reserve(OFFER, _permits());
        bytes32 expected = keccak256(abi.encode(address(table), OFFER));
        require(table.matchHandLimit() == 1, "unexpected hand limit");
        require(table.getMatch(expected).status == uint8(PokerTable.Status.None), "opened before approval");
        require(table.credits(wallets[0]) == 0 && table.reservedWallets(wallets[0]), "funds were withdrawable");
        VM.expectRevert(PokerShowdownLock.InvalidContinuation.selector);
        table.releasePreparation(OFFER);

        uint256 anchor = VmBranch(CHEATS).snapshotState();
        bytes[] memory consents = _consents(OFFER);
        require(_open(OFFER, consents) == expected, "unexpected match");
        require(table.getMatch(expected).fundedMask == 7, "not funded");
        require(VmBranch(CHEATS).revertToState(anchor), "could not restore anchor");

        VM.warp(220);
        require(table.getMatch(expected).status == uint8(PokerTable.Status.None), "activation was not orphaned");
        VM.expectRevert(PokerSessionRelay.InvalidAuthorization.selector);
        _reserve(bytes32(uint256(11)), _permits());
        require(_open(OFFER, consents) == expected, "different match on new branch");
        require(relay.sessionKey(address(table), expected, wallets[0]) == keys[0], "different session after replay");
        require(table.getMatch(expected).fundedMask == 7 && table.credits(wallets[0]) == 0, "double-charged or missing deposit");
    }

    function testExpiredUnapprovedReservationReturnsAllFundsAndCannotBeReused() public {
        _reserve(OFFER, _permits());
        VM.warp(EXPIRY);
        table.releasePreparation(OFFER);
        for (uint256 i; i < 3; ++i) {
            require(table.credits(wallets[i]) == STAKE + cap, "incorrect refund");
            require(!table.reservedWallets(wallets[i]), "seat stuck");
        }
        VM.expectRevert(PokerShowdownLock.InvalidContinuation.selector);
        table.releasePreparation(OFFER);
    }

    function _reserve(bytes32 id, PokerPrefundedRelay.Permit[3] memory permits) private {
        relay.reserveMatch(IPrefundedTable(address(table)), id, wallets, stakes, EXPIRY, permits, _issuer(id));
    }

    function _open(bytes32 id, bytes[] memory consents) private returns (bytes32) {
        return relay.openBudgetMatch(IPrefundedTable(address(table)), id, wallets, stakes, EXPIRY, cap, keys, consents, _issuer(id));
    }

    function _permits() private returns (PokerPrefundedRelay.Permit[3] memory permits) {
        for (uint256 i; i < 3; ++i) {
            bytes32 nonce = bytes32(i + 1);
            permits[i] = PokerPrefundedRelay.Permit(nonce, EXPIRY,
                _sign(i + 2, keccak256(abi.encode(ENROLLMENT, wallets[i], STAKE, nonce, EXPIRY, cap))));
        }
    }

    function _consents(bytes32 id) private returns (bytes[] memory approvals) {
        bytes32 roster = keccak256(abi.encode(wallets, stakes));
        approvals = new bytes[](3);
        for (uint256 i; i < 3; ++i) {
            approvals[i] = _sign(i + 2, keccak256(abi.encode(CONSENT, id, roster, EXPIRY, keys[i], cap)));
        }
    }

    function _issuer(bytes32 id) private returns (bytes memory) {
        return _sign(1, keccak256(abi.encode(PROPOSAL, id, keccak256(abi.encode(wallets, stakes)), EXPIRY)));
    }

    function _sign(uint256 key, bytes32 dataHash) private returns (bytes memory) {
        bytes32 domain = keccak256(abi.encode(DOMAIN, keccak256("MentalPokerMatch"), keccak256("1"), block.chainid, address(table)));
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(key, keccak256(abi.encodePacked(hex"1901", domain, dataHash)));
        return abi.encodePacked(r, s, v);
    }
}
