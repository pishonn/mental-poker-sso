// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerCertifiedRelay} from "./PokerCertifiedRelay.sol";
import {ISessionPokerTable} from "./PokerSessionRelay.sol";
import {PokerTable} from "./PokerTable.sol";
import {Groth16Proofs} from "./Groth16Proofs.sol";
import {PokerProofStatements} from "./PokerProofStatements.sol";
import {PokerBetting} from "./PokerBetting.sol";
import {IArbSys} from "./PokerMatchmaking.sol";

interface IFoldHandoffTable {
    function bettingMatch(address player) external view returns (bytes32);
    function reservedWallets(address player) external view returns (bool);
}

contract PokerFastCertifiedRelay is PokerCertifiedRelay {
    uint8 public constant batchKeyRegistrationVersion = 1;
    uint8 public constant foldHandoffVersion = 1;
    error InvalidOpeningKey();
    error InvalidFoldHandoff();

    struct FoldHandoff {
        bytes32 previous;
        bytes fold;
        bytes signature;
    }

    mapping(address => mapping(bytes32 => mapping(address => uint256))) public foldBlock;
    event FoldAuthorized(address indexed table, bytes32 indexed matchId, address indexed player, bytes action, bytes signature);

    function openCertifiedMatch(ISessionPokerTable, bytes32, uint64[3] calldata, address[] calldata,
        uint256[] calldata, uint64, address[] calldata, bytes[] calldata, bytes calldata)
        external pure override returns (bytes32)
    {
        revert InvalidOpeningKey();
    }

    function openCertifiedMatchWithKeys(ISessionPokerTable table, bytes32 salt, uint64[3] calldata numbers,
        address[] calldata players, uint256[] calldata maxWeis, uint64 expiresAt, address[] calldata keys,
        bytes[] calldata consents, bytes calldata issuerSignature, bytes[3] calldata registrations, bytes[3] calldata signatures)
        external nonReentrant returns (bytes32 id)
    {
        for (uint256 i; i < players.length; ++i) {
            if (IFoldHandoffTable(address(table)).reservedWallets(players[i])) revert InvalidFoldHandoff();
        }
        return _openWithKeys(table, salt, numbers, players, maxWeis, expiresAt, keys, consents, issuerSignature, registrations, signatures);
    }

    function openCertifiedMatchWithHandoffs(ISessionPokerTable table, bytes32 salt, uint64[3] calldata numbers,
        address[] calldata players, uint256[] calldata maxWeis, uint64 expiresAt, address[] calldata keys,
        bytes[] calldata consents, bytes calldata issuerSignature, bytes[3] calldata registrations, bytes[3] calldata signatures,
        FoldHandoff[3] calldata handoffs) external nonReentrant returns (bytes32 id)
    {
        if (players.length != 3 || table.sessionRelay() != address(this)) revert InvalidFoldHandoff();
        for (uint256 i; i < 3; ++i) _restoreFold(address(table), players[i], handoffs[i]);
        return _openWithKeys(table, salt, numbers, players, maxWeis, expiresAt, keys, consents, issuerSignature, registrations, signatures);
    }

    function _openWithKeys(ISessionPokerTable table, bytes32 salt, uint64[3] calldata numbers,
        address[] calldata players, uint256[] calldata maxWeis, uint64 expiresAt, address[] calldata keys,
        bytes[] calldata consents, bytes calldata issuerSignature, bytes[3] calldata registrations, bytes[3] calldata signatures)
        private returns (bytes32 id)
    {
        id = _openCertified(table, salt, numbers, players, maxWeis, expiresAt, keys, consents, issuerSignature);
        uint256 gasAtStart = gasleft();
        address target = address(table);
        for (uint256 i; i < 3; ++i) {
            _openingKey(id, registrations[i]);
            bytes memory outcome = _relayAction(target, id, players[i], registrations[i], signatures[i]);
            // An invalid registration may return false after marking a forfeiture. Revert the whole opening.
            if (outcome.length != 32 || !abi.decode(outcome, (bool))) revert InvalidOpeningKey();
        }
        _reimburse(target, id, gasAtStart);
        _returnUnusedIfFinished(PokerTable(target), id);
    }

    function _restoreFold(address table, address player, FoldHandoff calldata handoff) private {
        IFoldHandoffTable target = IFoldHandoffTable(table);
        bytes32 previous = handoff.previous;
        if (previous == 0) {
            if (target.reservedWallets(player) || handoff.fold.length != 0 || handoff.signature.length != 0) {
                revert InvalidFoldHandoff();
            }
            return;
        }
        if (target.bettingMatch(player) != previous) revert InvalidFoldHandoff();
        PokerBetting.MatchView memory viewData = PokerTable(table).getMatch(previous);
        for (uint8 seat; seat < viewData.seatCount; ++seat) {
            if (viewData.seats[seat] != player) continue;
            if (viewData.status >= uint8(PokerTable.Status.Settled)) return;
            if (viewData.status != uint8(PokerTable.Status.Active)) revert InvalidFoldHandoff();
            if ((viewData.foldedMask & (uint16(1) << seat)) != 0) return;
            if (!_isFold(handoff.fold) || bytes32(handoff.fold[4:36]) != previous) revert InvalidFoldHandoff();
            uint256 gasAtStart = gasleft();
            if (block.timestamp < viewData.deadline) {
                _relayAction(table, previous, player, handoff.fold, handoff.signature);
            } else {
                if (viewData.phase != uint8(PokerTable.Phase.Bet) || viewData.actorSeat != seat ||
                    uint256(bytes32(handoff.fold[36:68])) != viewData.seq) revert InvalidFoldHandoff();
                if (handoff.signature.length != 0) _requireActionSignature(table, previous, player, handoff.fold, handoff.signature);
                _claimTimeout(PokerTable(table), previous, viewData);
            }
            _reimburse(table, previous, gasAtStart);
            return;
        }
        revert InvalidFoldHandoff();
    }

    function _relayAction(address table, bytes32 matchId, address player, bytes calldata action, bytes calldata signature)
        internal override returns (bytes memory result)
    {
        result = super._relayAction(table, matchId, player, action, signature);
        if (_isFold(action)) _recordFold(table, matchId, player, action, signature);
    }

    function _claimTimeout(PokerTable table, bytes32 id, PokerBetting.MatchView memory viewData) internal override {
        super._claimTimeout(table, id, viewData);
        if (viewData.status == uint8(PokerTable.Status.Active) && viewData.phase == uint8(PokerTable.Phase.Bet)) {
            bytes memory fold = abi.encodeCall(PokerTable.act, (id, viewData.seq, uint8(PokerBetting.Action.Fold), 0));
            _recordFold(address(table), id, viewData.seats[viewData.actorSeat], fold, "");
        }
    }

    function _recordFold(address table, bytes32 matchId, address player, bytes memory action, bytes memory signature) private {
        foldBlock[table][matchId][player] = block.chainid == 421614 ? IArbSys(address(100)).arbBlockNumber() : block.number;
        emit FoldAuthorized(table, matchId, player, action, signature);
    }

    function _isFold(bytes calldata action) private pure returns (bool) {
        return action.length == 132 && bytes4(action[:4]) == PokerTable.act.selector
            && uint256(bytes32(action[68:100])) == uint8(PokerBetting.Action.Fold)
            && uint256(bytes32(action[100:132])) == 0;
    }

    /// @notice Allows the issuer to refuse a bad key proof before committing the ticket assignment.
    function checkOpeningKey(PokerTable table, bytes32 id, address player, bytes calldata registration)
        external view returns (bool)
    {
        (uint256[2] memory key, bytes calldata proof) = _openingKey(id, registration);
        uint256 ctx = Groth16Proofs.context(block.chainid, address(table), id, 0, 0, 1, player);
        return Groth16Proofs.verifyKey(table.keyVerifier(), proof, PokerProofStatements.key(table.hash2(), ctx, key));
    }

    function _openingKey(bytes32 id, bytes calldata registration)
        private pure returns (uint256[2] memory key, bytes calldata proof)
    {
        if (registration.length != 452 || bytes4(registration[:4]) != PokerTable.registerKey.selector ||
            bytes32(registration[4:36]) != id || uint256(bytes32(registration[36:68])) != 1 ||
            uint256(bytes32(registration[132:164])) != 160 || uint256(bytes32(registration[164:196])) != 256)
        {
            revert InvalidOpeningKey();
        }
        key = [uint256(bytes32(registration[68:100])), uint256(bytes32(registration[100:132]))];
        proof = registration[196:];
    }
}
