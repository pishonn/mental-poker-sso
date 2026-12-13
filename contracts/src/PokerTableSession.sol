// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerTableMatched} from "./PokerTableMatched.sol";
import {PokerShowdownLock} from "./PokerShowdownLock.sol";

interface IBudgetRefund { function returnUnusedGasBudget(address table, bytes32 id) external; }

/// @notice Plays with the original rules and credits, accepting authenticated calls from the session relay.
contract PokerTableSession is PokerTableMatched {
    error UntrustedSessionRelay();
    error InsufficientCollateral(address player);

    address public immutable sessionRelay;
    mapping(bytes32 => PokerShowdownLock.Close) internal pendingClose;
    event CollateralDeposited(address indexed player, uint256 amount);
    event ShowdownLocked(bytes32 indexed matchId, bytes32 checkpoint, bool recovered, uint64 deadline);
    event CloseProposed(bytes32 indexed matchId, uint64 availableAt);

    constructor(QueueConfig memory queue, ProofConfig memory proof, uint64 funding, uint64 action, address relay)
        PokerTableMatched(queue, proof, funding, action)
    {
        if (relay.code.length == 0) revert UntrustedSessionRelay();
        sessionRelay = relay;
    }

    function depositCollateral() external payable {
        if (msg.value == 0) revert InvalidStake();
        credits[msg.sender] += msg.value;
        emit CollateralDeposited(msg.sender, msg.value);
    }

    function admissionDigest(Admission calldata) public pure override returns (bytes32) {
        revert BackendMatchmakingOnly();
    }

    function fundMatch(bytes32) external payable override { revert BackendMatchmakingOnly(); }

    function createMatchedGame(bytes32, address[] calldata, uint256[] calldata, uint64, bytes[] calldata, bytes calldata)
        external pure override
    {
        revert UntrustedSessionRelay();
    }

    function createSessionMatch(bytes32 proposalId, address[] calldata players, uint256[] calldata maxWeis, uint64 expiresAt, uint128 gasCap)
        public virtual returns (bytes32 id)
    {
        if (msg.sender != sessionRelay) revert UntrustedSessionRelay();
        uint256 stake;
        (id, stake) = _createMatch(proposalId, players, maxWeis, expiresAt, keccak256(abi.encode(players, maxWeis)));
        for (uint256 i; i < players.length; ++i) {
            address player = players[i];
            uint256 required = stake + gasCap;
            if (credits[player] < required) revert InsufficientCollateral(player);
            credits[player] -= required;
            _fundMatch(id, player, stake);
        }
        if (gasCap != 0) {
            pendingClose[id].challengeable = true;
            (bool sent,) = sessionRelay.call{value: uint256(gasCap) * players.length}("");
            if (!sent) revert UntrustedSessionRelay();
        }
    }

    function returnGasBudget(address[3] calldata players) external payable {
        if (msg.sender != sessionRelay) revert UntrustedSessionRelay();
        for (uint256 i; i < 3; ++i) credits[players[i]] += msg.value / 3 + (i < msg.value % 3 ? 1 : 0);
    }

    function _gameActor() internal view override returns (address player) {
        if (msg.sender != sessionRelay) return msg.sender;
        assembly ("memory-safe") { player := shr(96, calldataload(sub(calldatasize(), 20))) }
    }

    function lockShowdown(bytes32 id, bytes calldata checkpoint) public virtual returns (bool) {
        if (msg.sender != sessionRelay) revert UntrustedSessionRelay();
        Match storage m = matches[id];
        if (pendingClose[id].checkpoint == keccak256(checkpoint)) return false;
        if (PokerShowdownLock.accept(pendingClose[id], id, m.viewData, m.shares, actionSeconds, checkpoint)) {
            m.showdownFaults = 0;
        }
        return true;
    }

    function showdownState(bytes32 id) external view returns (bytes32 checkpoint, uint64 closeAvailableAt) {
        PokerShowdownLock.Close storage close = pendingClose[id];
        return (close.checkpoint, close.availableAt);
    }

    function finalizeClose(bytes32 id) public virtual {
        Match storage m = matches[id];
        unallocated += PokerShowdownLock.distribute(pendingClose[id], m.viewData.seats, credits);
        _releaseSeats(id, m);
    }

    function _closeMatch(bytes32 id, Match storage m, uint8 kind, uint8 reason, uint16 violators) internal virtual override {
        (bool released, uint256 excess) = PokerShowdownLock.close(pendingClose[id], id, m.viewData, credits, kind, reason, violators);
        if (released) {
            unallocated += excess;
            _releaseSeats(id, m);
        }
    }

    function _onMatchClosed(bytes32 id) internal override {
        // The relay reimburses the final transaction before releasing its budget.
        // Direct claims still release the budget even when the API is offline.
        if (msg.sender != sessionRelay) IBudgetRefund(sessionRelay).returnUnusedGasBudget(address(this), id);
    }
}
