// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerTable} from "../src/PokerTable.sol";
import {PokerMatchmaking} from "../src/PokerMatchmaking.sol";
import {PokerTableMatched} from "../src/PokerTableMatched.sol";
import {PokerTableSession} from "../src/PokerTableSession.sol";
import {PokerSessionRelay, ISessionPokerTable} from "../src/PokerSessionRelay.sol";
import {PokerShowdownLock} from "../src/PokerShowdownLock.sol";
import {PokerShareBatch} from "../src/PokerShareBatch.sol";
import {PokerBabyJub} from "../src/PokerBabyJub.sol";
import {VmTable} from "./PokerTable.t.sol";

interface VmSession is VmTable {
    function txGasPrice(uint256 newGasPrice) external;
    function prank(address caller, address origin) external;
}

// These tests isolate relay authorization and settlement. The browser test runs the actual Groth16 circuits.
contract SessionProofStub {
    function poseidon(uint256[2] calldata) external pure returns (uint256) { return 1; }
    function verifyProof(uint256[2] calldata, uint256[2][2] calldata, uint256[2] calldata, uint256[4] calldata)
        external pure returns (bool) { return true; }
    function verifyProof(uint256[2] calldata, uint256[2][2] calldata, uint256[2] calldata, uint256[12] calldata)
        external pure returns (bool) { return true; }
}

contract PokerTableSessionTest {
    VmSession private constant VM = VmSession(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant STAKE = 0.001 ether;
    uint64 private constant EXPIRY = 200;
    bytes32 private constant PROPOSAL = keccak256("proposal");
    bytes32 private constant DOMAIN = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant PROPOSAL_TYPE = keccak256("MatchProposal(bytes32 proposalId,bytes32 roster,uint64 expiresAt)");
    bytes32 private constant CONSENT = keccak256("MatchConsent(bytes32 proposalId,bytes32 roster,uint64 expiresAt,address sessionKey)");
    bytes32 private constant BUDGET_CONSENT = keccak256("BudgetMatchConsent(bytes32 proposalId,bytes32 roster,uint64 expiresAt,address sessionKey,uint128 gasCap)");
    bytes32 private constant ACTION = keccak256("PokerAction(address table,bytes32 matchId,address player,bytes32 callHash)");
    bytes32 private constant LOCK = keccak256("LockShowdown(address table,bytes32 matchId,bytes32 checkpoint)");

    PokerSessionRelay private relay;
    PokerTableSession private table;
    address[] private players;
    address[] private keys;
    uint256[] private stakes;

    function setUp() public {
        VM.chainId(31337);
        VM.warp(100);
        relay = new PokerSessionRelay();
        address stub = address(new SessionProofStub());
        table = new PokerTableSession(
            PokerMatchmaking.QueueConfig(VM.addr(1), 3, 16, 24, new uint256[](0)),
            PokerTable.ProofConfig(stub, stub, stub, stub, stub), 90, 60, address(relay)
        );
        for (uint256 i; i < 3; ++i) {
            players.push(VM.addr(i + 2));
            keys.push(VM.addr(i + 12));
            stakes.push(STAKE);
            VM.deal(players[i], STAKE);
        }
    }

    function testFundingIsAtomicAndOwnerConsentCannotBeReplayed() public {
        _deposit(0);
        _deposit(1);
        VM.expectRevert(abi.encodeWithSelector(PokerTableSession.InsufficientCollateral.selector, players[2]));
        _open();
        require(table.credits(players[0]) == STAKE && !table.reservedWallets(players[0]), "partial open");
        _deposit(2);
        bytes32 id = _open();
        require(table.getMatch(id).fundedMask == 7 && table.getMatch(id).seq == 1, "not active");
        VM.expectRevert(PokerTableMatched.InvalidMatchProposal.selector);
        _open();
    }

    function testOnlySignedActionsAttributeProofToOwnerAndTimeoutUsesActualDuties() public {
        for (uint256 i; i < 3; ++i) _deposit(i);
        bytes32 id = _open();
        bytes memory action = abi.encodeCall(PokerTable.registerKey, (id, 1, [uint256(2), uint256(3)], new bytes(256)));
        bytes32 statement = keccak256(abi.encode(ACTION, address(table), id, players[0], keccak256(action)));
        bytes32 digest = _typed("MentalPokerSession", address(relay), statement);
        bytes memory signature = _sign(12, digest);
        VM.expectRevert(PokerSessionRelay.InvalidAuthorization.selector);
        relay.relay(address(table), players[1], action, signature);
        VM.expectRevert(PokerSessionRelay.InvalidAuthorization.selector);
        relay.relay(address(table), players[0], action, _sign(13, digest));
        VM.expectRevert(PokerSessionRelay.UnsupportedAction.selector);
        relay.relay(address(table), players[0], abi.encodePacked(PokerTable.withdraw.selector, new bytes(64)), signature);

        VM.recordLogs();
        require(abi.decode(relay.relay(address(table), players[0], action, signature), (bool)), "key not registered");
        VmTable.Log[] memory logs = VM.getRecordedLogs();
        require(logs[0].topics[2] == bytes32(uint256(uint160(players[0]))), "wrong event actor");
        require(table.getMatch(id).pendingMask == 6, "wrong seat completed");
        VM.expectRevert(PokerTable.IneligibleActor.selector);
        relay.relay(address(table), players[0], action, signature);

        VM.warp(table.getMatch(id).deadline);
        relay.finalize(table, id, 1, true);
        require(table.getMatch(id).status == uint8(PokerTable.Status.Aborted), "timeouts no longer enforce duties");
        require(table.credits(players[0]) == STAKE * 3, "remaining player did not receive forfeitures");
    }

    function _deposit(uint256 seat) private {
        VM.prank(players[seat]);
        table.depositCollateral{value: STAKE}();
    }

    function testBudgetConsentSeparatesGasFromStakeAndRefundsOnTimeout() public {
        uint128 cap = relay.gasBudgetPerPlayer();
        for (uint256 i; i < 3; ++i) {
            VM.deal(players[i], STAKE + cap);
            VM.prank(players[i]);
            table.depositCollateral{value: STAKE + cap}();
        }
        (bytes[] memory consents, bytes memory issuerSig) = _approvals(0);
        ISessionPokerTable target = ISessionPokerTable(address(table));
        VM.expectRevert(PokerSessionRelay.InvalidAuthorization.selector);
        relay.openBudgetMatch(target, PROPOSAL, players, stakes, EXPIRY, cap, keys, consents, issuerSig);
        (consents, issuerSig) = _approvals(cap);
        VM.expectRevert(PokerSessionRelay.InvalidGasBudget.selector);
        relay.openBudgetMatch(target, PROPOSAL, players, stakes, EXPIRY, cap + 1, keys, consents, issuerSig);

        address payer = address(0xBEEF);
        VM.txGasPrice(0.05 gwei);
        VM.prank(payer, payer);
        bytes32 id = relay.openBudgetMatch(target, PROPOSAL, players, stakes, EXPIRY, cap, keys, consents, issuerSig);
        require(address(table).balance == STAKE * 3, "budget included in poker stake");
        uint256 initialPayment = payer.balance;
        require(initialPayment > 0 && relay.gasBudgetRemaining(address(table), id) == uint256(cap) * 3 - initialPayment,
            "incorrect opening reimbursement");

        VM.warp(table.getMatch(id).deadline);
        VM.prank(payer, payer);
        relay.finalize(table, id, 1, true);
        (, uint64 availableAt) = table.showdownState(id);
        require(table.credits(players[0]) == 0 && availableAt > block.timestamp, "old exit must be contestable");
        require(relay.gasBudgetRemaining(address(table), id) > 0, "provisional close released budget");
        VM.warp(availableAt);
        table.finalizeClose(id);
        require(payer.balance > initialPayment && relay.gasBudgetRemaining(address(table), id) == 0, "budget must close");
        require(address(relay).balance == 0, "unused budget is stuck");
        uint256 returned;
        for (uint256 i; i < 3; ++i) {
            uint256 credit = table.credits(players[i]);
            require(credit >= STAKE && credit <= STAKE + cap, "stake or budget exceeded");
            returned += credit - STAKE;
        }
        require(returned + payer.balance == uint256(cap) * 3, "deposit was not conserved");
        relay.returnUnusedGasBudget(table, id);
        require(address(table).balance == 3 * STAKE + returned, "double refund");
    }

    function testDirectTimeoutReturnsUnusedBudgetWithoutRelayService() public {
        uint128 cap = relay.gasBudgetPerPlayer();
        for (uint256 i; i < 3; ++i) {
            VM.deal(players[i], STAKE + cap);
            VM.prank(players[i]);
            table.depositCollateral{value: STAKE + cap}();
        }
        (bytes[] memory consents, bytes memory issuerSig) = _approvals(cap);
        bytes32 id = relay.openBudgetMatch(ISessionPokerTable(address(table)), PROPOSAL, players, stakes, EXPIRY, cap, keys, consents, issuerSig);
        VM.warp(table.getMatch(id).deadline);
        table.claimTimeout(id);
        (, uint64 availableAt) = table.showdownState(id);
        VM.expectRevert(PokerTable.TimeoutNotReady.selector);
        table.finalizeClose(id);
        VM.warp(availableAt);
        table.finalizeClose(id);
        for (uint256 i; i < 3; ++i) require(table.credits(players[i]) == STAKE + cap, "direct timeout did not refund");
        require(relay.gasBudgetRemaining(address(table), id) == 0, "budget still locked");
    }

    function testSignedShowdownOverridesAnEarlierCloseAndEnforcesMissingShares() public {
        uint128 cap = relay.gasBudgetPerPlayer();
        for (uint256 i; i < 3; ++i) {
            VM.deal(players[i], STAKE + cap);
            VM.prank(players[i]);
            table.depositCollateral{value: STAKE + cap}();
        }
        (bytes[] memory approvals, bytes memory issuerSig) = _approvals(cap);
        ISessionPokerTable target = ISessionPokerTable(address(table));
        bytes32 id = relay.openBudgetMatch(target, PROPOSAL, players, stakes, EXPIRY, cap, keys, approvals, issuerSig);
        VM.warp(table.getMatch(id).deadline);
        table.claimTimeout(id);
        require(table.getMatch(id).status == uint8(PokerTable.Status.Cancelled), "simulate earlier state on competing branch");
        require(table.credits(players[0]) == 0 && table.reservedWallets(players[0]), "old branch escaped escrow");

        uint256[2] memory base = [
            uint256(5299619240641551281634865583518297030282874472190772894086521144482721001553),
            uint256(16950150798460657717958625567821834550301663161624707787222815936182638968203)
        ];
        PokerShowdownLock.State memory s;
        s.handId = 1;
        s.seq = 21;
        s.deckRoot = 24;
        s.folded = 4;
        s.board = [uint8(5), 6, 7, 8, 9];
        s.keys = [base, base, base];
        s.committed = [STAKE / 2, STAKE / 2, uint256(0)];
        // No card is read until its owner's share is verified.
        for (uint256 i; i < 4; ++i) s.encryptedRemainders[i] = base;
        uint256[2][] memory twice = new uint256[2][](2);
        uint256[2][] memory thrice = new uint256[2][](3);
        for (uint256 i; i < 2; ++i) twice[i] = thrice[i] = base;
        thrice[2] = base;
        s.encryptedRemainders[0] = PokerBabyJub.jointKey(twice);
        s.encryptedRemainders[1] = PokerBabyJub.jointKey(thrice);
        bytes memory payload = abi.encode(s);
        bytes32 digest = _typed("MentalPokerSession", address(relay), keccak256(abi.encode(LOCK, address(table), id, keccak256(payload))));
        bytes[3] memory signatures = [_sign(12, digest), _sign(13, digest), _sign(12, digest)];
        VM.expectRevert(PokerSessionRelay.InvalidAuthorization.selector);
        relay.certifyShowdown(target, id, payload, signatures);
        signatures[2] = _sign(14, digest);
        relay.certifyShowdown(target, id, payload, signatures);
        (bytes32 checkpoint, uint64 releaseAt) = table.showdownState(id);
        require(checkpoint == keccak256(payload) && releaseAt == 0 && table.getMatch(id).pendingMask == 3, "certification failed");
        require(table.getMatch(id).openedCards[0] == 255 && table.getMatch(id).seq == 21, "unsafe recovery");
        require(table.getMatch(id).jointPk[0] != 0, "joint key missing after recovery");
        VM.expectRevert(PokerTable.InvalidPhase.selector);
        table.act(id, 1, 4, 0);
        // A participant can submit their shares directly after a recovery.
        PokerShareBatch.ShareSubmission[] memory reveals = new PokerShareBatch.ShareSubmission[](2);
        for (uint8 i; i < 2; ++i) {
            reveals[i] = PokerShareBatch.ShareSubmission(i, [base[0], base[1], base[0], base[1]], base, new bytes(256));
        }
        VM.prank(players[0]);
        require(table.reveal(id, 21, reveals), "direct reveal after recovery failed");
        require(table.getMatch(id).openedCards[0] == 0 && table.getMatch(id).openedCards[1] == 1, "wrong recovered cards");
        require(table.getMatch(id).pendingMask == 2, "wrong remaining reveal duty");
        VM.warp(table.getMatch(id).deadline);
        table.claimTimeout(id);
        require(table.getMatch(id).status == uint8(PokerTable.Status.Aborted), "forgot timeout");
        require(table.credits(players[0]) == STAKE * 7 / 4 + cap && table.credits(players[1]) == cap, "wrong timeout winner");
        require(table.credits(players[2]) == STAKE * 5 / 4 + cap, "folded seat received contested pot");
        require(relay.gasBudgetRemaining(address(table), id) == 0, "budget not returned");
    }

    function _open() private returns (bytes32) {
        (bytes[] memory approvals, bytes memory issuerSig) = _approvals(0);
        return relay.openMatch(ISessionPokerTable(address(table)), PROPOSAL, players, stakes, EXPIRY, keys, approvals, issuerSig);
    }

    function _approvals(uint128 cap) private returns (bytes[] memory approvals, bytes memory issuerSig) {
        bytes32 roster = keccak256(abi.encode(players, stakes));
        approvals = new bytes[](3);
        for (uint256 i; i < 3; ++i) {
            bytes32 statement = cap == 0 ? keccak256(abi.encode(CONSENT, PROPOSAL, roster, EXPIRY, keys[i]))
                : keccak256(abi.encode(BUDGET_CONSENT, PROPOSAL, roster, EXPIRY, keys[i], cap));
            approvals[i] = _sign(i + 2, _typed("MentalPokerMatch", address(table), statement));
        }
        issuerSig = _sign(1, _typed("MentalPokerMatch", address(table), keccak256(abi.encode(PROPOSAL_TYPE, PROPOSAL, roster, EXPIRY))));
    }

    function _typed(string memory name, address target, bytes32 statement) private view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(DOMAIN, keccak256(bytes(name)), keccak256("1"), block.chainid, target));
        return keccak256(abi.encodePacked(hex"1901", domain, statement));
    }

    function _sign(uint256 key, bytes32 digest) private returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }
}
