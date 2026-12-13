// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerSessionRelay, ISessionPokerTable} from "./PokerSessionRelay.sol";
import {PokerTable} from "./PokerTable.sol";

interface ISeriesTable is ISessionPokerTable {
    function continueSeries(bytes32 root, uint256[3] calldata balances) external returns (bytes32 next, bool opened);
    function seriesState(bytes32 root) external view returns (bytes32 current, bool closed, uint256[3] memory balances);
}

contract PokerSeriesRelay is PokerSessionRelay {
    uint8 public constant seriesVersion = 1;
    bytes32 private constant SERIES_CONSENT = keccak256(
        "SeriesMatchConsent(bytes32 proposalId,bytes32 roster,uint64 expiresAt,address sessionKey,uint128 gasCap,uint8 hands)"
    );
    bytes32 private constant CONTINUE = keccak256("ContinueSeries(address table,bytes32 root,bytes32 balances)");
    mapping(address => mapping(bytes32 => bytes32)) private parents;

    function _consent(bytes32 proposalId, bytes32 roster, uint64 expiresAt, address key, uint128 gasCap)
        internal pure override returns (bytes32)
    {
        return keccak256(abi.encode(SERIES_CONSENT, proposalId, roster, expiresAt, key, gasCap, uint8(2)));
    }

    function openNextHand(ISeriesTable table, bytes32 root, uint256[3] calldata balances, bytes[3] calldata signatures)
        external nonReentrant returns (bytes32 id)
    {
        uint256 gasAtStart = gasleft();
        bool opened;
        (id, opened) = _continue(table, root, balances, signatures);
        if (opened) _reimburse(address(table), id, gasAtStart);
    }

    function restoreNextShowdown(ISeriesTable table, bytes32 root, uint256[3] calldata balances, bytes[3] calldata continuation,
        bytes calldata checkpoint, bytes[3] calldata signatures) external nonReentrant
    {
        uint256 gasAtStart = gasleft();
        (bytes32 id, bool opened) = _continue(table, root, balances, continuation);
        if (opened) _reimburse(address(table), id, gasAtStart);
        _certifyShowdown(table, id, checkpoint, signatures, gasleft());
    }

    function _continue(ISeriesTable table, bytes32 root, uint256[3] calldata balances, bytes[3] calldata signatures)
        private returns (bytes32 id, bool opened)
    {
        address target = address(table);
        if (table.sessionRelay() != address(this)) revert InvalidAuthorization();
        bytes32 domain = _domain("MentalPokerSession", address(this));
        bytes32 statement = keccak256(abi.encode(CONTINUE, target, root, keccak256(abi.encode(balances))));
        address[3] storage players = budgets[target][root].players;
        for (uint256 i; i < 3; ++i) {
            address key = sessionKey[target][root][players[i]];
            if (key == address(0) || _signer(domain, statement, signatures[i]) != key) revert InvalidAuthorization();
        }
        (id, opened) = table.continueSeries(root, balances);
        if (opened) {
            parents[target][id] = root;
            for (uint256 i; i < 3; ++i) sessionKey[target][id][players[i]] = sessionKey[target][root][players[i]];
        }
    }

    function _signingRoot(address table, bytes32 id) internal view override returns (bytes32) {
        bytes32 root = parents[table][id];
        return root == 0 ? id : root;
    }

    function _reimburse(address table, bytes32 id, uint256 gasAtStart) internal override {
        super._reimburse(table, _signingRoot(table, id), gasAtStart);
    }

    function _returnUnusedIfFinished(PokerTable table, bytes32 id) internal override {
        address target = address(table);
        bytes32 root = _signingRoot(target, id);
        (, bool closed,) = ISeriesTable(target).seriesState(root);
        GasBudget storage budget = budgets[target][root];
        uint256 amount = budget.remaining;
        if (!closed || amount == 0) return;
        budget.remaining = 0;
        ISeriesTable(target).returnGasBudget{value: amount}(budget.players);
        emit GasBudgetReturned(target, root, amount);
    }
}
