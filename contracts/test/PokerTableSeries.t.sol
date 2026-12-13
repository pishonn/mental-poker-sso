// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerTableSeries} from "../src/PokerTableSeries.sol";
import {PokerSeriesRelay, ISeriesTable} from "../src/PokerSeriesRelay.sol";
import {PokerSessionRelay, ISessionPokerTable} from "../src/PokerSessionRelay.sol";
import {PokerTable} from "../src/PokerTable.sol";
import {PokerMatchmaking} from "../src/PokerMatchmaking.sol";
import {PokerShowdownLock} from "../src/PokerShowdownLock.sol";
import {SessionProofStub, VmSession} from "./PokerTableSession.t.sol";

interface VmSeries is VmSession {
    function snapshotState() external returns (uint256);
    function revertToState(uint256) external returns (bool);
}

contract SeriesHarness is PokerTableSeries {
    constructor(QueueConfig memory queue, ProofConfig memory proof, address relay)
        PokerTableSeries(queue, proof, 90, 60, relay) {}

    function finishHand(bytes32 id) external {
        matches[id].viewData.phase = uint8(Phase.HandDone);
    }
}

contract PokerTableSeriesTest {
    VmSeries private constant VM = VmSeries(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant STAKE = 0.003 ether;
    uint64 private constant EXPIRES = 200;
    bytes32 private constant PROPOSAL = keccak256("series");
    bytes32 private constant DOMAIN = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant PROPOSE = keccak256("MatchProposal(bytes32 proposalId,bytes32 roster,uint64 expiresAt)");
    bytes32 private constant CONSENT = keccak256(
        "SeriesMatchConsent(bytes32 proposalId,bytes32 roster,uint64 expiresAt,address sessionKey,uint128 gasCap,uint8 hands)"
    );
    bytes32 private constant CONTINUE = keccak256("ContinueSeries(address table,bytes32 root,bytes32 balances)");
    bytes32 private constant LOCK = keccak256("LockShowdown(address table,bytes32 matchId,bytes32 checkpoint)");

    PokerSeriesRelay private relay;
    SeriesHarness private table;
    address[] private players;
    address[] private keys;
    uint256[] private amounts;

    function setUp() public {
        VM.chainId(31337);
        VM.warp(100);
        relay = new PokerSeriesRelay();
        address proof = address(new SessionProofStub());
        uint256[] memory bands = new uint256[](1);
        bands[0] = STAKE;
        table = new SeriesHarness(PokerMatchmaking.QueueConfig(VM.addr(1), 3, 16, 24, bands),
            PokerTable.ProofConfig(proof, proof, proof, proof, proof), address(relay));
        for (uint256 i; i < 3; ++i) {
            players.push(VM.addr(i + 2));
            keys.push(VM.addr(i + 12));
            amounts.push(STAKE);
            uint256 deposit = STAKE + relay.gasBudgetPerPlayer();
            VM.deal(players[i], deposit);
            VM.prank(players[i]);
            table.depositCollateral{value: deposit}();
        }
    }

    function testOneEscrowAndBudgetFundTwoHandsAndRefundOnce() public {
        bytes32 root = _open();
        table.finishHand(root);
        table.settle(root);
        (, bool closed, uint256[3] memory balances) = table.seriesState(root);
        require(!closed && balances[0] == STAKE && table.credits(players[0]) == 0, "escrow escaped");
        uint256 budget = relay.gasBudgetRemaining(address(table), root);
        bytes[3] memory votes = _continuation(root, balances);
        bytes32 child = relay.openNextHand(ISeriesTable(address(table)), root, balances, votes);
        require(child != root && table.seriesRoot(child) == root && table.getMatch(child).fundedMask == 7, "child binds root");
        require(table.getMatch(child).stakeWei == STAKE && address(table).balance == 3 * STAKE, "deposit charged twice");
        require(relay.gasBudgetRemaining(address(table), root) == budget, "budget charged twice");
        require(relay.sessionKey(address(table), child, players[0]) == keys[0], "session key missing");
        require(relay.openNextHand(ISeriesTable(address(table)), root, balances, votes) == child, "non-idempotent");
        VM.expectRevert(PokerTableSeries.InvalidContinuation.selector);
        table.finalizeClose(root);
        table.finishHand(child);
        table.settle(child);
        (, uint64 deadline) = table.showdownState(child);
        VM.expectRevert(PokerShowdownLock.TimeoutNotReady.selector);
        table.finalizeClose(child);
        VM.warp(deadline);
        table.finalizeClose(child);
        for (uint256 i; i < 3; ++i) {
            require(table.credits(players[i]) == STAKE + relay.gasBudgetPerPlayer(), "principal or budget missing");
            require(!table.reservedWallets(players[i]), "seat remained locked");
        }
        VM.expectRevert(PokerShowdownLock.InvalidContinuation.selector);
        relay.openNextHand(ISeriesTable(address(table)), root, balances, votes);
    }

    function testUnanimousCheckpointRestoresLostContinuationAndLocksShowdown() public {
        bytes32 root = _open();
        uint256 branch = VM.snapshotState();
        table.finishHand(root);
        table.settle(root);
        (, , uint256[3] memory balances) = table.seriesState(root);
        bytes[3] memory votes = _continuation(root, balances);
        bytes32 child = relay.openNextHand(ISeriesTable(address(table)), root, balances, votes);
        bytes memory checkpoint = _checkpoint();
        bytes[3] memory locks = _signAll(keccak256(abi.encode(LOCK, address(table), child, keccak256(checkpoint))));

        require(VM.revertToState(branch), "reorg simulation failed");
        require(table.getMatch(child).seatCount == 0, "continuation survived branch reset");
        bytes[3] memory forged = [votes[0], votes[1], votes[1]];
        VM.expectRevert(PokerSessionRelay.InvalidAuthorization.selector);
        relay.restoreNextShowdown(ISeriesTable(address(table)), root, balances, forged, checkpoint, locks);
        relay.restoreNextShowdown(ISeriesTable(address(table)), root, balances, votes, checkpoint, locks);
        (bytes32 locked,) = table.showdownState(child);
        require(locked == keccak256(checkpoint) && table.getMatch(child).pendingMask == 3, "wrong recovered showdown");
        require(table.getMatch(child).openedCards[0] == 255, "private cards exposed");
        require(table.credits(players[0]) == 0 && address(table).balance == 3 * STAKE, "branch released funds");
        VM.expectRevert(PokerTableSeries.InvalidContinuation.selector);
        table.finalizeClose(root);
    }

    function testParticipantCanWithdrawMaturedSettlementInOneCall() public {
        bytes32 root = _open();
        VM.warp(table.getMatch(root).deadline);
        table.claimTimeout(root);
        (, uint64 deadline) = table.showdownState(root);
        VM.expectRevert(PokerShowdownLock.TimeoutNotReady.selector);
        VM.prank(players[0]);
        table.withdrawSeries(root);

        VM.warp(deadline);
        VM.prank(players[0]);
        table.withdrawSeries(root);
        uint256 refund = STAKE + relay.gasBudgetPerPlayer();
        require(players[0].balance == refund && table.credits(players[0]) == 0, "withdrawal missing");
        require(table.credits(players[1]) == refund && table.credits(players[2]) == refund, "other credits missing");
        require(!table.reservedWallets(players[0]), "seat was not released");
        VM.expectRevert(PokerTable.NothingToWithdraw.selector);
        VM.prank(players[0]);
        table.withdrawSeries(root);
    }

    function _open() private returns (bytes32) {
        uint128 cap = relay.gasBudgetPerPlayer();
        bytes32 roster = keccak256(abi.encode(players, amounts));
        bytes[] memory consents = new bytes[](3);
        for (uint256 i; i < 3; ++i) consents[i] = _sign(i + 2, _digest("MentalPokerMatch", address(table),
            keccak256(abi.encode(CONSENT, PROPOSAL, roster, EXPIRES, keys[i], cap, uint8(2)))));
        bytes memory issuer = _sign(1, _digest("MentalPokerMatch", address(table), keccak256(abi.encode(PROPOSE, PROPOSAL, roster, EXPIRES))));
        return relay.openBudgetMatch(ISessionPokerTable(address(table)), PROPOSAL, players, amounts, EXPIRES, cap, keys, consents, issuer);
    }

    function _continuation(bytes32 root, uint256[3] memory balances) private returns (bytes[3] memory) {
        return _signAll(keccak256(abi.encode(CONTINUE, address(table), root, keccak256(abi.encode(balances)))));
    }

    function _checkpoint() private pure returns (bytes memory) {
        uint256[2] memory point = [
            uint256(5299619240641551281634865583518297030282874472190772894086521144482721001553),
            uint256(16950150798460657717958625567821834550301663161624707787222815936182638968203)
        ];
        PokerShowdownLock.State memory s;
        s.handId = 1;
        s.seq = 21;
        s.folded = 4;
        s.deckRoot = 24;
        s.keys = [point, point, point];
        s.board = [uint8(5), 6, 7, 8, 9];
        s.committed = [STAKE / 2, STAKE / 2, uint256(0)];
        for (uint256 i; i < 4; ++i) s.encryptedRemainders[i] = point;
        return abi.encode(s);
    }

    function _signAll(bytes32 statement) private returns (bytes[3] memory) {
        bytes32 digest = _digest("MentalPokerSession", address(relay), statement);
        return [_sign(12, digest), _sign(13, digest), _sign(14, digest)];
    }

    function _digest(string memory name, address target, bytes32 statement) private view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(DOMAIN, keccak256(bytes(name)), keccak256("1"), block.chainid, target));
        return keccak256(abi.encodePacked(hex"1901", domain, statement));
    }

    function _sign(uint256 key, bytes32 digest) private returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }
}
