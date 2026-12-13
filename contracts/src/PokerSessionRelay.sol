// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerTable} from "./PokerTable.sol";
import {PokerBetting} from "./PokerBetting.sol";

interface ISessionPokerTable {
    function issuer() external view returns (address);
    function sessionRelay() external view returns (address);
    function createSessionMatch(bytes32 proposalId, address[] calldata players, uint256[] calldata maxWeis, uint64 expiresAt, uint128 gasCap)
        external returns (bytes32);
    function returnGasBudget(address[3] calldata players) external payable;
    function lockShowdown(bytes32 id, bytes calldata checkpoint) external returns (bool);
    function showdownState(bytes32 id) external view returns (bytes32, uint64);
}

interface IArbGasInfo { function getCurrentTxL1GasFees() external view returns (uint256); }

/// @notice Verifies a match-scoped session and forwards only authenticated poker moves.
contract PokerSessionRelay {
    error InvalidProposal();
    error InvalidAuthorization();
    error UnsupportedAction();
    error InvalidGasBudget();
    error Reentrant();

    bytes32 private constant DOMAIN_TYPE = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant PROPOSAL_TYPE = keccak256("MatchProposal(bytes32 proposalId,bytes32 roster,uint64 expiresAt)");
    bytes32 private constant SESSION_TYPE = keccak256("MatchConsent(bytes32 proposalId,bytes32 roster,uint64 expiresAt,address sessionKey)");
    bytes32 private constant BUDGET_SESSION_TYPE = keccak256(
        "BudgetMatchConsent(bytes32 proposalId,bytes32 roster,uint64 expiresAt,address sessionKey,uint128 gasCap)"
    );
    bytes32 private constant ACTION_TYPE = keccak256("PokerAction(address table,bytes32 matchId,address player,bytes32 callHash)");
    bytes32 private constant LOCK_TYPE = keccak256("LockShowdown(address table,bytes32 matchId,bytes32 checkpoint)");
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    mapping(address => mapping(bytes32 => mapping(address => address))) public sessionKey;
    struct GasBudget {
        uint256 remaining;
        address[3] players;
    }
    mapping(address => mapping(bytes32 => GasBudget)) internal budgets;
    mapping(address => uint256) public unclaimedGasFees;
    uint256 public constant GAS_PRICE_CAP = 0.5 gwei;
    uint128 public constant gasBudgetPerPlayer = 0.001 ether;
    uint8 public constant showdownLockVersion = 1;
    bool private entered;

    event SessionRegistered(address indexed table, bytes32 indexed matchId, address indexed player, address key);
    event GasBudgetReserved(address indexed table, bytes32 indexed matchId, uint256 perPlayer);
    event GasReimbursed(address indexed table, bytes32 indexed matchId, address indexed payer, uint256 amount);
    event GasBudgetReturned(address indexed table, bytes32 indexed matchId, uint256 amount);

    modifier nonReentrant() {
        if (entered) revert Reentrant();
        entered = true;
        _;
        entered = false;
    }

    receive() external payable {}

    function gasBudgetRemaining(address table, bytes32 id) external view returns (uint256) { return budgets[table][id].remaining; }

    function openMatch(
        ISessionPokerTable table, bytes32 proposalId, address[] calldata players, uint256[] calldata maxWeis,
        uint64 expiresAt, address[] calldata keys, bytes[] calldata consents, bytes calldata issuerSignature
    ) external virtual nonReentrant returns (bytes32) {
        return _open(table, proposalId, players, maxWeis, expiresAt, 0, keys, consents, issuerSignature);
    }

    function openBudgetMatch(
        ISessionPokerTable table, bytes32 proposalId, address[] calldata players, uint256[] calldata maxWeis,
        uint64 expiresAt, uint128 gasCap, address[] calldata keys, bytes[] calldata consents, bytes calldata issuerSignature
    ) external virtual nonReentrant returns (bytes32) {
        if (gasCap != gasBudgetPerPlayer) revert InvalidGasBudget();
        return _open(table, proposalId, players, maxWeis, expiresAt, gasCap, keys, consents, issuerSignature);
    }

    function _open(
        ISessionPokerTable table, bytes32 proposalId, address[] calldata players, uint256[] calldata maxWeis,
        uint64 expiresAt, uint128 gasCap, address[] calldata keys, bytes[] calldata consents, bytes calldata issuerSignature
    ) internal returns (bytes32 id) {
        uint256 gasAtStart = gasleft();
        uint256 count = players.length;
        if (count != 3 || maxWeis.length != count || keys.length != count || consents.length != count
            || block.timestamp >= expiresAt || table.sessionRelay() != address(this)) revert InvalidProposal();
        bytes32 roster = keccak256(abi.encode(players, maxWeis));
        bytes32 domain = _domain("MentalPokerMatch", address(table));
        bytes32 proposal = keccak256(abi.encode(PROPOSAL_TYPE, proposalId, roster, expiresAt));
        if (_signer(domain, proposal, issuerSignature) != table.issuer()) revert InvalidProposal();
        for (uint256 i; i < count; ++i) {
            if (players[i] == address(0) || keys[i] == address(0)) revert InvalidAuthorization();
            for (uint256 j; j < i; ++j) if (keys[i] == keys[j]) revert InvalidAuthorization();
            bytes32 consent = _consent(proposalId, roster, expiresAt, keys[i], gasCap);
            if (_signer(domain, consent, consents[i]) != players[i]) revert InvalidAuthorization();
        }
        uint256 initialBalance = address(this).balance;
        id = table.createSessionMatch(proposalId, players, maxWeis, expiresAt, gasCap);
        uint256 reserved = uint256(gasCap) * count;
        GasBudget storage budget = budgets[address(table)][id];
        if (address(this).balance != initialBalance + reserved || budget.players[0] != address(0)) revert InvalidGasBudget();
        for (uint256 i; i < count; ++i) {
            sessionKey[address(table)][id][players[i]] = keys[i];
            emit SessionRegistered(address(table), id, players[i], keys[i]);
        }
        if (gasCap != 0) {
            budget.remaining = reserved;
            budget.players = [players[0], players[1], players[2]];
            emit GasBudgetReserved(address(table), id, gasCap);
            _reimburse(address(table), id, gasAtStart);
        }
    }

    function _consent(bytes32 proposalId, bytes32 roster, uint64 expiresAt, address key, uint128 gasCap)
        internal pure virtual returns (bytes32)
    {
        return gasCap == 0 ? keccak256(abi.encode(SESSION_TYPE, proposalId, roster, expiresAt, key))
            : keccak256(abi.encode(BUDGET_SESSION_TYPE, proposalId, roster, expiresAt, key, gasCap));
    }

    function relay(address table, address player, bytes calldata action, bytes calldata signature) external nonReentrant returns (bytes memory) {
        uint256 gasAtStart = gasleft();
        if (action.length < 68) revert UnsupportedAction();
        bytes4 selector = bytes4(action[:4]);
        if (selector != PokerTable.registerKey.selector && selector != PokerTable.submitShuffle.selector
            && selector != PokerTable.postShares.selector && selector != PokerTable.reveal.selector
            && selector != PokerTable.act.selector) revert UnsupportedAction();
        bytes32 matchId = bytes32(action[4:36]);
        bytes memory result = _relayAction(table, matchId, player, action, signature);
        _reimburse(table, matchId, gasAtStart);
        _returnUnusedIfFinished(PokerTable(table), matchId);
        return result;
    }

    function _relayAction(address table, bytes32 matchId, address player, bytes calldata action, bytes calldata signature)
        internal virtual returns (bytes memory)
    {
        _requireActionSignature(table, matchId, player, action, signature);
        // The table validates the phase, sequence, deadline, and the authenticated seat before applying the move.
        (bool ok, bytes memory result) = table.call(bytes.concat(action, bytes20(player)));
        if (!ok) assembly ("memory-safe") { revert(add(result, 32), mload(result)) }
        return result;
    }

    function _requireActionSignature(address table, bytes32 matchId, address player, bytes calldata action, bytes calldata signature)
        internal view
    {
        address key = sessionKey[table][matchId][player];
        bytes32 statement = keccak256(abi.encode(ACTION_TYPE, table, matchId, player, keccak256(action)));
        if (key == address(0) || _signer(_domain("MentalPokerSession", address(this)), statement, signature) != key) {
            revert InvalidAuthorization();
        }
    }

    function finalize(PokerTable table, bytes32 id, uint32 seq, bool timeout) external nonReentrant {
        uint256 gasAtStart = gasleft();
        PokerBetting.MatchView memory viewData = table.getMatch(id);
        if (viewData.seq != seq) revert InvalidAuthorization();
        if (timeout) _claimTimeout(table, id, viewData);
        else table.settle(id);
        _reimburse(address(table), id, gasAtStart);
        _returnUnusedIfFinished(table, id);
    }

    function _claimTimeout(PokerTable table, bytes32 id, PokerBetting.MatchView memory) internal virtual {
        table.claimTimeout(id);
    }

    function certifyShowdown(ISessionPokerTable table, bytes32 id, bytes calldata checkpoint, bytes[3] calldata signatures)
        external nonReentrant
    {
        _certifyShowdown(table, id, checkpoint, signatures, gasleft());
    }

    function _signingRoot(address, bytes32 id) internal view virtual returns (bytes32) { return id; }

    function _certifyShowdown(ISessionPokerTable table, bytes32 id, bytes calldata checkpoint,
        bytes[3] calldata signatures, uint256 gasAtStart) internal
    {
        address tableAddress = address(table);
        bytes32 domain = _domain("MentalPokerSession", address(this));
        bytes32 statement = keccak256(abi.encode(LOCK_TYPE, tableAddress, id, keccak256(checkpoint)));
        address[3] storage players = budgets[tableAddress][_signingRoot(tableAddress, id)].players;
        for (uint256 i; i < 3; ++i) {
            address key = sessionKey[tableAddress][id][players[i]];
            if (key == address(0) || _signer(domain, statement, signatures[i]) != key) revert InvalidAuthorization();
        }
        if (table.lockShowdown(id, checkpoint)) _reimburse(tableAddress, id, gasAtStart);
    }

    function returnUnusedGasBudget(PokerTable table, bytes32 id) external nonReentrant {
        _returnUnusedIfFinished(table, id);
    }

    function claimGasFees(address payable beneficiary) external nonReentrant {
        uint256 amount = unclaimedGasFees[beneficiary];
        if (amount == 0) revert InvalidGasBudget();
        unclaimedGasFees[beneficiary] = 0;
        (bool paid,) = beneficiary.call{value: amount}("");
        if (!paid) revert InvalidGasBudget();
    }

    function _reimburse(address table, bytes32 id, uint256 gasAtStart) internal virtual {
        GasBudget storage budget = budgets[table][id];
        if (budget.remaining == 0 || msg.sender != tx.origin || msg.sender.code.length != 0 || tx.gasprice > GAS_PRICE_CAP) return;
        uint256 charge = (gasAtStart - gasleft()) * tx.gasprice;
        if (block.chainid == 421614) charge += IArbGasInfo(address(0x6c)).getCurrentTxL1GasFees();
        if (charge == 0) return;
        uint256 payment = charge > budget.remaining ? budget.remaining : charge;
        budget.remaining -= payment;
        (bool paid,) = msg.sender.call{value: payment, gas: 2300}("");
        if (!paid) unclaimedGasFees[msg.sender] += payment;
        emit GasReimbursed(table, id, msg.sender, payment);
    }

    function _returnUnusedIfFinished(PokerTable table, bytes32 id) internal virtual {
        GasBudget storage budget = budgets[address(table)][id];
        uint256 remaining = budget.remaining;
        if (remaining == 0 || table.getMatch(id).status < uint8(PokerTable.Status.Settled)) return;
        (, uint64 contest) = ISessionPokerTable(address(table)).showdownState(id);
        if (contest != 0) return;
        budget.remaining = 0;
        ISessionPokerTable(address(table)).returnGasBudget{value: remaining}(budget.players);
        emit GasBudgetReturned(address(table), id, remaining);
    }

    function _domain(string memory name, address verifier) internal view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPE, keccak256(bytes(name)), keccak256("1"), block.chainid, verifier));
    }

    function _signer(bytes32 domain, bytes32 dataHash, bytes calldata signature) internal pure returns (address) {
        if (signature.length != 65) return address(0);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        if (uint256(s) > HALF_ORDER || (v != 27 && v != 28)) return address(0);
        return ecrecover(keccak256(abi.encodePacked(hex"1901", domain, dataHash)), v, bytes32(signature[:32]), s);
    }
}
