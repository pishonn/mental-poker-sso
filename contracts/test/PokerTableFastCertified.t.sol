// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerBetting} from "../src/PokerBetting.sol";
import {PokerFastCertifiedRelay} from "../src/PokerFastCertifiedRelay.sol";
import {PokerMatchmaking} from "../src/PokerMatchmaking.sol";
import {ISessionPokerTable, PokerSessionRelay} from "../src/PokerSessionRelay.sol";
import {PokerTable} from "../src/PokerTable.sol";
import {PokerTableCertified} from "../src/PokerTableCertified.sol";
import {PokerShareBatch} from "../src/PokerShareBatch.sol";
import {ISyntheticLaterShuffleVectors} from "./Groth16Evm.t.sol";
import {ISyntheticShareRoundVectors} from "./PokerShareRound.t.sol";
import {VmSession} from "./PokerTableSession.t.sol";
import {VmCertifiedBranch} from "./PokerTableCertified.t.sol";

contract OpeningProofStub {
    function poseidon(uint256[2] calldata) external pure returns (uint256) { return 1; }
    function poseidon(uint256[5] calldata) external pure returns (uint256) { return 1; }
    function verifyProof(uint256[2] calldata a, uint256[2][2] calldata, uint256[2] calldata, uint256[4] calldata)
        external pure returns (bool) { return a[0] == 0; }
    function verifyProof(uint256[2] calldata, uint256[2][2] calldata, uint256[2] calldata, uint256[6] calldata)
        external pure returns (bool) { return true; }
    function verifyProof(uint256[2] calldata, uint256[2][2] calldata, uint256[2] calldata, uint256[12] calldata)
        external pure returns (bool) { return true; }
}

contract PokerTableFastCertifiedTest {
    address private constant CHEATS = address(uint160(uint256(keccak256("hevm cheat code"))));
    VmSession private constant VM = VmSession(CHEATS);
    uint256 private constant STAKE = 0.001 ether;
    uint64 private constant EXPIRY = 7100;
    bytes32 private constant SALT = keccak256("first match");
    bytes32 private constant NEXT_SALT = keccak256("new match after fold");
    bytes32 private constant DOMAIN = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant PROPOSAL = keccak256("MatchProposal(bytes32 proposalId,bytes32 roster,uint64 expiresAt)");
    bytes32 private constant CONSENT = keccak256("BudgetMatchConsent(bytes32 proposalId,bytes32 roster,uint64 expiresAt,address sessionKey,uint128 gasCap)");
    bytes32 private constant ACTION = keccak256("PokerAction(address table,bytes32 matchId,address player,bytes32 callHash)");

    PokerTableCertified private table;
    PokerFastCertifiedRelay private relay;
    address[] private players;
    address[] private keys;
    uint256[] private stakes;
    uint64[3] private tickets = [uint64(1), 1, 1];
    bytes32 private proposal;
    bytes32 private id;
    bytes private issuer;
    bytes[] private consents;

    function setUp() public {
        VM.chainId(31337);
        VM.warp(100);
        relay = new PokerFastCertifiedRelay();
        uint128 gasCap = relay.gasBudgetPerPlayer();
        address proof = address(new OpeningProofStub());
        table = new PokerTableCertified(PokerMatchmaking.QueueConfig(VM.addr(1), 3, 16, 24, new uint256[](0)),
            PokerTable.ProofConfig(proof, proof, proof, proof, proof), 90, 60, address(relay));
        require(address(table).code.length <= 24_576, "certified table exceeds deployment size");
        proposal = keccak256(abi.encode(SALT, tickets));
        id = keccak256(abi.encode(address(table), proposal));
        for (uint256 i; i < 3; ++i) {
            address player = VM.addr(i + 2);
            players.push(player);
            keys.push(VM.addr(i + 12));
            stakes.push(STAKE);
            VM.deal(player, STAKE + gasCap);
            VM.prank(player);
            table.depositFundingTickets{value: STAKE + gasCap}(1);
        }
        bytes32 roster = keccak256(abi.encode(players, stakes));
        issuer = _sign(1, "MentalPokerMatch", address(table), keccak256(abi.encode(PROPOSAL, proposal, roster, EXPIRY)));
        for (uint256 i; i < 3; ++i) {
            consents.push(_sign(i + 2, "MentalPokerMatch", address(table),
                keccak256(abi.encode(CONSENT, proposal, roster, EXPIRY, keys[i], gasCap))));
        }
    }

    function testOpeningIsAtomicAndReplayRegistersTheSameKeys() public {
        (bytes[3] memory registrations, bytes[3] memory signatures) = _registrations(false);
        uint256 anchor = VmCertifiedBranch(CHEATS).snapshotState();
        require(relay.checkOpeningKey(PokerTable(address(table)), id, players[0], registrations[0]), "key preflight");
        require(_open(registrations, signatures) == id, "different match ID");
        PokerBetting.MatchView memory original = table.getMatch(id);
        require(table.matchHandLimit() == 1 && original.phase == uint8(PokerTable.Phase.Shuffle) && original.fundedMask == 7, "not ready");
        require(VmCertifiedBranch(CHEATS).revertToState(anchor), "failed to restore deposits");
        require(_open(registrations, signatures) == id, "different match after rollback");
        PokerBetting.MatchView memory replay = table.getMatch(id);
        require(keccak256(abi.encode(replay.playerPks, replay.jointPk, replay.fundedMask, replay.seq)) ==
            keccak256(abi.encode(original.playerPks, original.jointPk, original.fundedMask, original.seq)), "different replay");
    }

    function testWrongSignatureOrInvalidProofCannotConsumeAnyTicket() public {
        (bytes[3] memory registrations, bytes[3] memory signatures) = _registrations(false);
        signatures[2] = signatures[0];
        VM.expectRevert(PokerSessionRelay.InvalidAuthorization.selector);
        _open(registrations, signatures);
        (registrations, signatures) = _registrations(true);
        require(!relay.checkOpeningKey(PokerTable(address(table)), id, players[2], registrations[2]), "invalid key passed preflight");
        VM.expectRevert(PokerFastCertifiedRelay.InvalidOpeningKey.selector);
        _open(registrations, signatures);
        require(!table.usedNonces(proposal), "consumed proposal");
        for (uint256 i; i < 3; ++i) {
            (, uint128 amount,) = relay.fundingTicket(address(table), players[i], 1);
            require(amount == STAKE + relay.gasBudgetPerPlayer() && !table.reservedWallets(players[i]), "consumed ticket");
        }
    }

    function testFoldHandoffReplaysAtomicallyAndKeepsOldSharesAndNewReservation() public {
        (bytes[3] memory registrations, bytes[3] memory signatures) = _registrations(false);
        _open(registrations, signatures);
        ISyntheticShareRoundVectors rounds = ISyntheticShareRoundVectors(
            _fixture("SyntheticShareRoundVectors.sol:SyntheticShareRoundVectors"));
        _deal(rounds);
        uint128 cap = relay.gasBudgetPerPlayer();
        _deposit(players[1], cap);
        _deposit(VM.addr(5), cap);
        _deposit(VM.addr(6), cap);
        bytes memory fold = abi.encodeCall(PokerTable.act, (id, 6, uint8(PokerBetting.Action.Fold), 0));
        bytes memory signature = _signAction(13, id, players[1], fold);
        uint256 anchor = VmCertifiedBranch(CHEATS).snapshotState();
        relay.relay(address(table), players[1], fold, signature);
        require(relay.foldBlock(address(table), id, players[1]) == block.number, "fold not discoverable");
        bytes32 next = _openNext(fold, signature, false);
        require(table.getMatch(id).foldedMask == 2 && table.bettingMatch(players[1]) == next, "handoff failed");
        require(VmCertifiedBranch(CHEATS).revertToState(anchor), "rollback failed");
        _openNext(fold, _signAction(12, id, players[0], fold), true);
        (, uint128 unspent,) = relay.fundingTicket(address(table), players[1], 2);
        require(unspent == STAKE + cap && table.getMatch(id).foldedMask == 0, "failed opening changed old match or ticket");
        require(_openNext(fold, signature, false) == next, "new match id changed");
        require(table.getMatch(id).foldedMask == 2 && table.getMatch(next).fundedMask == 7, "fold or new funding lost");
        _act(2, 7, uint8(PokerBetting.Action.Check));
        _act(0, 8, uint8(PokerBetting.Action.Check));
        _post(rounds, 0, 9, 3);
        _post(rounds, 2, 9, 5);
        require(table.getMatch(id).pendingMask == 2, "folded seat lost its duty");
        _post(rounds, 1, 9, 4);
        require(table.getMatch(id).openedCards[6] < 52, "old player could not open flop");
        _act(2, 10, uint8(PokerBetting.Action.Fold));
        table.settle(id);
        (, uint64 availableAt) = table.showdownState(id);
        VM.warp(availableAt);
        table.finalizeClose(id);
        require(table.credits(players[1]) >= STAKE, "old payout lost");
        require(table.reservedWallets(players[1]) && table.bettingMatch(players[1]) == next, "old close cleared new reservation");
        require(table.getMatch(next).handId == 1, "new match is not one hand");
    }

    function _deposit(address player, uint128 cap) private {
        VM.deal(player, STAKE + cap);
        VM.prank(player);
        table.depositFundingTickets{value: STAKE + cap}(1);
    }

    function _openNext(bytes memory fold, bytes memory foldSignature, bool invalid) private returns (bytes32) {
        uint64[3] memory numbers = [uint64(2), 1, 1];
        bytes32 nextProposal = keccak256(abi.encode(NEXT_SALT, numbers));
        bytes32 next = keccak256(abi.encode(address(table), nextProposal));
        address[] memory nextPlayers = new address[](3);
        nextPlayers[0] = players[1];
        nextPlayers[1] = VM.addr(5);
        nextPlayers[2] = VM.addr(6);
        uint256[3] memory ownerKeys = [uint256(3), 5, 6];
        address[] memory nextKeys = new address[](3);
        bytes[] memory nextConsents = new bytes[](3);
        bytes[3] memory actions;
        bytes[3] memory signatures;
        bytes32 roster = keccak256(abi.encode(nextPlayers, stakes));
        for (uint256 i; i < 3; ++i) {
            uint256 key = i + 20;
            nextKeys[i] = VM.addr(key);
            nextConsents[i] = _sign(ownerKeys[i], "MentalPokerMatch", address(table),
                keccak256(abi.encode(CONSENT, nextProposal, roster, EXPIRY, nextKeys[i], relay.gasBudgetPerPlayer())));
            actions[i] = _registration(next, false);
            signatures[i] = _signAction(key, next, nextPlayers[i], actions[i]);
        }
        bytes memory approval = _sign(1, "MentalPokerMatch", address(table),
            keccak256(abi.encode(PROPOSAL, nextProposal, roster, EXPIRY)));
        PokerFastCertifiedRelay.FoldHandoff[3] memory handoffs;
        handoffs[0] = PokerFastCertifiedRelay.FoldHandoff(id, fold, foldSignature);
        if (invalid) VM.expectRevert(PokerSessionRelay.InvalidAuthorization.selector);
        return relay.openCertifiedMatchWithHandoffs(ISessionPokerTable(address(table)), NEXT_SALT, numbers, nextPlayers,
            stakes, EXPIRY, nextKeys, nextConsents, approval, actions, signatures, handoffs);
    }

    function _deal(ISyntheticShareRoundVectors rounds) private {
        uint256[208] memory deck = ISyntheticLaterShuffleVectors(
            _fixture("SyntheticLaterShuffleVectors.sol:SyntheticLaterShuffleVectors")).finalDeck();
        for (uint8 i; i < 3; ++i) {
            VM.prank(players[i]);
            require(table.submitShuffle(id, 2 + i, deck, new bytes(256)), "fixture shuffle failed");
        }
        for (uint8 i; i < 3; ++i) _post(rounds, i, 5, i);
    }

    function _post(ISyntheticShareRoundVectors rounds, uint8 seat, uint32 seq, uint8 batch) private {
        (uint256[12][] memory signals, bytes[] memory proofs) = rounds.batch(batch);
        PokerShareBatch.ShareSubmission[] memory submissions = new PokerShareBatch.ShareSubmission[](signals.length);
        for (uint256 i; i < signals.length; ++i) {
            uint256[12] memory input = signals[i];
            submissions[i] = PokerShareBatch.ShareSubmission(
                uint8(input[2]), [input[5], input[6], input[7], input[8]], [input[9], input[10]], proofs[i]);
        }
        bytes memory action = abi.encodeCall(PokerTable.postShares, (id, seq, submissions));
        require(abi.decode(relay.relay(address(table), players[seat], action, _signAction(seat + 12, id, players[seat], action)),
            (bool)), "old share submission failed");
    }

    function _act(uint8 seat, uint32 seq, uint8 kind) private {
        VM.prank(players[seat]);
        table.act(id, seq, kind, 0);
    }

    function _fixture(string memory name) private returns (address instance) {
        bytes memory bytecode = VM.getCode(name);
        assembly ("memory-safe") { instance := create(0, add(bytecode, 32), mload(bytecode)) }
        require(instance != address(0), "could not load synthetic cards");
    }

    function _open(bytes[3] memory registrations, bytes[3] memory signatures) private returns (bytes32) {
        return relay.openCertifiedMatchWithKeys(ISessionPokerTable(address(table)), SALT, tickets, players, stakes, EXPIRY,
            keys, consents, issuer, registrations, signatures);
    }

    function _registrations(bool invalid) private returns (bytes[3] memory actions, bytes[3] memory signatures) {
        for (uint256 i; i < 3; ++i) {
            actions[i] = _registration(id, invalid && i == 2);
            signatures[i] = _signAction(i + 12, id, players[i], actions[i]);
        }
    }

    function _registration(bytes32 matchId, bool invalid) private pure returns (bytes memory) {
        uint256[2] memory key = [
            uint256(5299619240641551281634865583518297030282874472190772894086521144482721001553),
            uint256(16950150798460657717958625567821834550301663161624707787222815936182638968203)
        ];
        uint256[8] memory proof;
        if (invalid) proof[0] = 1;
        return abi.encodeCall(PokerTable.registerKey, (matchId, 1, key, abi.encode(proof)));
    }

    function _signAction(uint256 key, bytes32 matchId, address player, bytes memory action) private returns (bytes memory) {
        return _sign(key, "MentalPokerSession", address(relay),
            keccak256(abi.encode(ACTION, address(table), matchId, player, keccak256(action))));
    }

    function _sign(uint256 key, string memory domain, address verifier, bytes32 statement) private returns (bytes memory) {
        bytes32 separator = keccak256(abi.encode(DOMAIN, keccak256(bytes(domain)), keccak256("1"), block.chainid, verifier));
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(key, keccak256(abi.encodePacked(hex"1901", separator, statement)));
        return abi.encodePacked(r, s, v);
    }
}
