// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerTable} from "../src/PokerTable.sol";
import {PokerMatchmaking} from "../src/PokerMatchmaking.sol";
import {PokerSessionRelay, ISessionPokerTable} from "../src/PokerSessionRelay.sol";
import {PokerShowdownLock} from "../src/PokerShowdownLock.sol";
import {PokerTableSeries} from "../src/PokerTableSeries.sol";
import {PokerTableSingle} from "../src/PokerTableSingle.sol";
import {SessionProofStub, VmSession} from "./PokerTableSession.t.sol";

contract PokerTableSingleTest {
    VmSession private constant VM = VmSession(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant STAKE = 0.001 ether;
    bytes32 private constant DOMAIN = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant PROPOSAL = keccak256("MatchProposal(bytes32 proposalId,bytes32 roster,uint64 expiresAt)");
    bytes32 private constant CONSENT = keccak256("BudgetMatchConsent(bytes32 proposalId,bytes32 roster,uint64 expiresAt,address sessionKey,uint128 gasCap)");

    PokerTableSingle private table;
    PokerSessionRelay private relay;
    address[] private wallets;
    address[] private keys;
    uint256[] private stakes;

    function setUp() public {
        VM.chainId(31337);
        VM.warp(100);
        relay = new PokerSessionRelay();
        address proof = address(new SessionProofStub());
        table = new PokerTableSingle(PokerMatchmaking.QueueConfig(VM.addr(1), 3, 16, 24, new uint256[](0)),
            PokerTable.ProofConfig(proof, proof, proof, proof, proof), 90, 60, address(relay));
        for (uint256 i; i < 3; ++i) {
            address player = VM.addr(i + 2);
            wallets.push(player);
            keys.push(VM.addr(i + 12));
            stakes.push(STAKE);
            uint256 funding = (STAKE + relay.gasBudgetPerPlayer()) * 2;
            VM.deal(player, funding);
            VM.prank(player);
            table.depositCollateral{value: funding}();
        }
    }

    function testPendingCashoutDoesNotBlockOrReleaseTheNextMatch() public {
        require(table.matchHandLimit() == 1, "expected one hand");
        bytes32 previous = _open(bytes32(uint256(1)));
        VM.warp(table.getMatch(previous).deadline);
        relay.finalize(table, previous, 1, true);
        (, uint64 claimAt) = table.showdownState(previous);
        VM.expectRevert(PokerTableSeries.InvalidContinuation.selector);
        table.continueSeries(previous, [STAKE, STAKE, STAKE]);
        require(table.pendingCashouts(wallets[0])[0] == previous, "pending payout missing");
        require(!table.reservedWallets(wallets[0]), "finished game retained seats");
        require(table.credits(wallets[0]) == STAKE + relay.gasBudgetPerPlayer(), "previous payout was released early");
        VM.expectRevert(PokerShowdownLock.TimeoutNotReady.selector);
        table.finalizeClose(previous);

        bytes32 current = _open(bytes32(uint256(2)));
        require(current != previous && table.getMatch(current).status == uint8(PokerTable.Status.Active), "cannot start new match");
        VM.warp(table.getMatch(current).deadline);
        relay.finalize(table, current, 1, true);
        bytes32 latest = _openAfterTopUp();
        VM.warp(claimAt);
        table.finalizeClose(previous);
        require(table.reservedWallets(wallets[0]) && table.getMatch(latest).fundedMask == 7, "old payout released a live seat");
        bytes32[] memory remaining = table.pendingCashouts(wallets[0]);
        require(remaining.length == 1 && remaining[0] == current, "second payout was lost");
        require(table.credits(wallets[0]) == STAKE + relay.gasBudgetPerPlayer(), "old payout was not credited");
    }

    function _openAfterTopUp() private returns (bytes32) {
        for (uint256 i; i < wallets.length; ++i) {
            uint256 funding = STAKE + relay.gasBudgetPerPlayer();
            VM.deal(wallets[i], funding);
            VM.prank(wallets[i]);
            table.depositCollateral{value: funding}();
        }
        return _open(bytes32(uint256(3)));
    }

    function _open(bytes32 proposalId) private returns (bytes32) {
        uint64 expiry = uint64(block.timestamp) + 60;
        uint128 cap = relay.gasBudgetPerPlayer();
        bytes32 roster = keccak256(abi.encode(wallets, stakes));
        bytes[] memory approvals = new bytes[](3);
        for (uint256 i; i < 3; ++i) {
            approvals[i] = _sign(i + 2, keccak256(abi.encode(CONSENT, proposalId, roster, expiry, keys[i], cap)));
        }
        bytes memory issuer = _sign(1, keccak256(abi.encode(PROPOSAL, proposalId, roster, expiry)));
        return relay.openBudgetMatch(ISessionPokerTable(address(table)), proposalId, wallets, stakes, expiry, cap, keys, approvals, issuer);
    }

    function _sign(uint256 key, bytes32 dataHash) private returns (bytes memory) {
        bytes32 domain = keccak256(abi.encode(DOMAIN, keccak256("MentalPokerMatch"), keccak256("1"), block.chainid, address(table)));
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(key, keccak256(abi.encodePacked(hex"1901", domain, dataHash)));
        return abi.encodePacked(r, s, v);
    }
}
