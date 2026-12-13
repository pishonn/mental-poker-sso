// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerMatchmaking} from "../src/PokerMatchmaking.sol";
import {PokerTable} from "../src/PokerTable.sol";
import {PokerBetting} from "../src/PokerBetting.sol";
import {PokerShowdownLock} from "../src/PokerShowdownLock.sol";
import {PokerBabyJub} from "../src/PokerBabyJub.sol";
import {PokerShareBatch} from "../src/PokerShareBatch.sol";
import {PokerTableCertified} from "../src/PokerTableCertified.sol";
import {PokerCertifiedRelay} from "../src/PokerCertifiedRelay.sol";
import {ISessionPokerTable} from "../src/PokerSessionRelay.sol";
import {SessionProofStub, VmSession} from "./PokerTableSession.t.sol";

interface VmCertifiedBranch {
    function snapshotState() external returns (uint256);
    function revertToState(uint256) external returns (bool);
}

contract PokerTableCertifiedTest {
    address private constant CHEATS = address(uint160(uint256(keccak256("hevm cheat code"))));
    VmSession private constant VM = VmSession(CHEATS);
    bytes32 private constant DOMAIN = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant PROPOSAL = keccak256("MatchProposal(bytes32 proposalId,bytes32 roster,uint64 expiresAt)");
    bytes32 private constant CONSENT = keccak256("BudgetMatchConsent(bytes32 proposalId,bytes32 roster,uint64 expiresAt,address sessionKey,uint128 gasCap)");
    bytes32 private constant LOCK = keccak256("LockShowdown(address table,bytes32 matchId,bytes32 checkpoint)");
    uint256 private constant STAKE = 0.001 ether;
    bytes32 private constant OFFER = bytes32(uint256(10));
    uint64 private constant EXPIRY = 7100;

    PokerTableCertified private table;
    PokerCertifiedRelay private relay;
    uint128 private cap;
    address[] private wallets;
    address[] private keys;
    uint256[] private stakes;

    function setUp() public {
        VM.chainId(31337);
        VM.warp(100);
        relay = new PokerCertifiedRelay();
        cap = relay.gasBudgetPerPlayer();
        address proof = address(new SessionProofStub());
        table = new PokerTableCertified(PokerMatchmaking.QueueConfig(VM.addr(1), 3, 16, 24, new uint256[](0)),
            PokerTable.ProofConfig(proof, proof, proof, proof, proof), 90, 60, address(relay));
        for (uint256 i; i < 3; ++i) {
            address player = VM.addr(i + 2);
            wallets.push(player);
            keys.push(VM.addr(i + 12));
            stakes.push(STAKE);
            VM.deal(player, (STAKE + cap) * 2);
            VM.prank(player);
            table.depositFundingTickets{value: (STAKE + cap) * 2}(2);
        }
    }

    function testRollbackRestoresExactlyTheSameAssignmentAndRefund() public {
        uint64[3] memory first = [uint64(1), 1, 1];
        uint64[3] memory second = [uint64(2), 2, 2];
        bytes32 expected = keccak256(abi.encode(address(table), keccak256(abi.encode(OFFER, first))));
        require(table.matchHandLimit() == 1, "unexpected hand limit");
        require(table.getMatch(expected).status == uint8(PokerTable.Status.None), "opened before approval");
        require(table.credits(wallets[0]) == 0 && !table.reservedWallets(wallets[0]), "improper pre-match liability");
        uint256 anchor = VmCertifiedBranch(CHEATS).snapshotState();
        require(_open(OFFER, first) == expected, "unexpected match");
        require(table.getMatch(expected).fundedMask == 7, "not funded");
        bytes32 other = bytes32(uint256(11));
        _rejectOpening(other, first);
        uint256 firstRefund = _refund(expected);
        require(_open(other, second) != expected, "unexpected second match");
        require(VmCertifiedBranch(CHEATS).revertToState(anchor), "could not restore deposit anchor");
        VM.warp(220);
        VM.prank(wallets[0]);
        table.requestFundingExit(1);
        _rejectOpening(other, second);
        require(_open(OFFER, first) == expected, "different match on new branch");
        require(relay.sessionKey(address(table), expected, wallets[0]) == keys[0], "different session after replay");
        require(table.getMatch(expected).fundedMask == 7 && table.credits(wallets[0]) == 0, "double-charged or missing deposit");
        require(_refund(expected) == firstRefund, "refund changed after replay");
    }

    function testShowdownAndPayoutRecoverAfterTheEntireOriginalMatchWasOrphaned() public {
        uint64[3] memory first = [uint64(1), 1, 1];
        uint256 anchor = VmCertifiedBranch(CHEATS).snapshotState();
        bytes32 id = _open(OFFER, first);
        (bytes memory checkpoint, bytes[3] memory signatures) = _showdown(id);
        uint256 winner = _finishShowdown(id, checkpoint, signatures);
        require(VmCertifiedBranch(CHEATS).revertToState(anchor), "deposit anchor unavailable");
        require(_open(OFFER, first) == id, "new match ID");
        require(_finishShowdown(id, checkpoint, signatures) == winner, "different showdown payout");
    }

    function testUnusedTicketWithdrawalWaitsThroughTheCertificateWindow() public {
        address player = wallets[0];
        VM.prank(player);
        table.requestFundingExit(1);
        (, uint128 amount, uint64 unlock) = relay.fundingTicket(address(table), player, 1);
        require(amount == STAKE + cap && unlock == 100 + 2 hours, "exit window");
        VM.warp(unlock - 1);
        VM.prank(player);
        VM.expectRevert(PokerCertifiedRelay.InvalidFundingTicket.selector);
        table.withdrawFundingTicket(1);
        VM.warp(unlock);
        VM.prank(player);
        table.withdrawFundingTicket(1);
        require(player.balance == STAKE + cap, "incorrect withdrawal");
    }

    function _refund(bytes32 id) private returns (uint256) {
        PokerBetting.MatchView memory viewData = table.getMatch(id);
        VM.warp(viewData.deadline);
        relay.finalize(table, id, viewData.seq, true);
        require(table.getMatch(id).status == uint8(PokerTable.Status.Cancelled), "not cancelled");
        (, uint64 claimAt) = table.showdownState(id);
        VM.warp(claimAt);
        table.finalizeClose(id);
        uint256 balance = table.credits(wallets[0]);
        for (uint256 i; i < 3; ++i) {
            require(!table.reservedWallets(wallets[i]) && table.credits(wallets[i]) >= STAKE, "deposit not released");
        }
        return balance;
    }

    function _open(bytes32 salt, uint64[3] memory numbers) private returns (bytes32) {
        bytes32 id = keccak256(abi.encode(salt, numbers));
        return relay.openCertifiedMatch(ISessionPokerTable(address(table)), salt, numbers, wallets, stakes, EXPIRY, keys,
            _consents(id), _issuer(id));
    }

    function _rejectOpening(bytes32 salt, uint64[3] memory numbers) private {
        bytes32 proposal = keccak256(abi.encode(salt, numbers));
        bytes[] memory consents = _consents(proposal);
        bytes memory issuerSignature = _issuer(proposal);
        VM.expectRevert(PokerCertifiedRelay.InvalidFundingTicket.selector);
        relay.openCertifiedMatch(ISessionPokerTable(address(table)), salt, numbers, wallets, stakes, EXPIRY, keys, consents, issuerSignature);
    }

    function _base() private pure returns (uint256[2] memory) {
        return [uint256(5299619240641551281634865583518297030282874472190772894086521144482721001553),
            uint256(16950150798460657717958625567821834550301663161624707787222815936182638968203)];
    }

    function _showdown(bytes32 id) private returns (bytes memory checkpoint, bytes[3] memory signatures) {
        PokerShowdownLock.State memory snapshot;
        uint256[2] memory base = _base();
        snapshot.handId = 1;
        snapshot.seq = 21;
        snapshot.deckRoot = 24;
        snapshot.folded = 4;
        snapshot.board = [uint8(5), 6, 7, 8, 9];
        snapshot.keys = [base, base, base];
        snapshot.committed = [STAKE / 2, STAKE / 2, uint256(0)];
        uint256[2][] memory pair = new uint256[2][](2);
        uint256[2][] memory triple = new uint256[2][](3);
        for (uint256 i; i < 2; ++i) pair[i] = triple[i] = base;
        triple[2] = base;
        snapshot.encryptedRemainders[0] = snapshot.encryptedRemainders[2] = PokerBabyJub.jointKey(pair);
        snapshot.encryptedRemainders[1] = snapshot.encryptedRemainders[3] = PokerBabyJub.jointKey(triple);
        checkpoint = abi.encode(snapshot);
        bytes32 statement = keccak256(abi.encode(LOCK, address(table), id, keccak256(checkpoint)));
        for (uint256 i; i < 3; ++i) signatures[i] = _signFor(i + 12, statement, "MentalPokerSession", address(relay));
    }

    function _finishShowdown(bytes32 id, bytes memory checkpoint, bytes[3] memory signatures) private returns (uint256) {
        relay.certifyShowdown(ISessionPokerTable(address(table)), id, checkpoint, signatures);
        require(table.getMatch(id).phase == uint8(PokerTable.Phase.Showdown), "showdown not restored");
        uint256[2] memory base = _base();
        PokerShareBatch.ShareSubmission[] memory reveals = new PokerShareBatch.ShareSubmission[](2);
        for (uint8 i; i < 2; ++i) {
            reveals[i] = PokerShareBatch.ShareSubmission(i, [base[0], base[1], base[0], base[1]], base, new bytes(256));
        }
        VM.prank(wallets[0]);
        require(table.reveal(id, 21, reveals), "reveal failed");
        PokerBetting.MatchView memory viewData = table.getMatch(id);
        VM.warp(viewData.deadline);
        relay.finalize(table, id, viewData.seq, true);
        (, uint64 claimAt) = table.showdownState(id);
        VM.warp(claimAt);
        table.finalizeClose(id);
        require(table.getMatch(id).status == uint8(PokerTable.Status.Aborted), "missing showdown timeout settlement");
        require(table.credits(wallets[0]) == STAKE * 7 / 4 + cap, "wrong timeout winner");
        require(table.credits(wallets[1]) == cap, "wrong timeout loser");
        return table.credits(wallets[0]);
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
        return _signFor(key, dataHash, "MentalPokerMatch", address(table));
    }

    function _signFor(uint256 key, bytes32 dataHash, string memory name, address target) private returns (bytes memory) {
        bytes32 domain = keccak256(abi.encode(DOMAIN, keccak256(bytes(name)), keccak256("1"), block.chainid, target));
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(key, keccak256(abi.encodePacked(hex"1901", domain, dataHash)));
        return abi.encodePacked(r, s, v);
    }
}
