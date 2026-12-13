// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerSessionRelay, ISessionPokerTable} from "./PokerSessionRelay.sol";

/// @notice Individual funding tickets remain locked through the certificate recovery window.
/// @dev The issuer must never sign two allocations of the same ticket.
contract PokerCertifiedRelay is PokerSessionRelay {
    uint8 public constant certifiedFundingVersion = 1;
    uint64 public constant exitDelay = 2 hours;
    uint64 private constant MAX_TICKETS = 16;
    error InvalidFundingTicket();

    struct Ticket {
        uint128 amount;
        uint64 exitAt;
    }
    struct WalletTickets {
        uint64 first;
        uint64 last;
        mapping(uint64 => Ticket) ticket;
    }
    struct Assignment {
        uint64[3] numbers;
        uint64 expiresAt;
    }
    mapping(address => mapping(address => WalletTickets)) private wallets;
    mapping(address => mapping(bytes32 => Assignment)) private assignments;

    function fundingTicket(address table, address owner, uint64 number) external view returns (uint64, uint128, uint64) {
        WalletTickets storage fund = wallets[table][owner];
        if (number == 0) number = fund.first;
        Ticket storage ticket = fund.ticket[number];
        return (number, ticket.amount, ticket.exitAt);
    }

    function matchFundingTickets(address table, bytes32 id) external view returns (uint64[3] memory, uint64) {
        Assignment storage a = assignments[table][id];
        return (a.numbers, a.expiresAt);
    }

    function lastFundingTicket(address table, address owner) external view returns (uint64) {
        return wallets[table][owner].last;
    }

    function depositTickets(address owner, uint64 count) external payable nonReentrant {
        if (owner == address(0) || count == 0 || count > MAX_TICKETS || msg.value % count != 0 ||
            msg.value / count <= gasBudgetPerPlayer || msg.value / count > type(uint128).max) revert InvalidFundingTicket();
        WalletTickets storage fund = wallets[msg.sender][owner];
        if (fund.first == 0) fund.first = 1;
        if (fund.last + count >= fund.first + MAX_TICKETS) revert InvalidFundingTicket();
        for (uint64 i; i < count; ++i) fund.ticket[++fund.last].amount = uint128(msg.value / count);
    }

    function requestTicketExit(address owner, uint64 number) external {
        Ticket storage ticket = wallets[msg.sender][owner].ticket[number];
        if (ticket.amount == 0 || ticket.exitAt != 0) revert InvalidFundingTicket();
        ticket.exitAt = uint64(block.timestamp) + exitDelay;
    }

    function withdrawTicket(address payable owner, uint64 number) external nonReentrant {
        WalletTickets storage fund = wallets[msg.sender][owner];
        Ticket memory ticket = fund.ticket[number];
        if (ticket.amount == 0 || ticket.exitAt == 0 || block.timestamp < ticket.exitAt) revert InvalidFundingTicket();
        _consume(fund, number);
        (bool sent,) = owner.call{value: ticket.amount}("");
        if (!sent) revert InvalidFundingTicket();
    }

    function openMatch(ISessionPokerTable, bytes32, address[] calldata, uint256[] calldata,
        uint64, address[] calldata, bytes[] calldata, bytes calldata) external pure override returns (bytes32)
    {
        revert InvalidFundingTicket();
    }

    function openBudgetMatch(ISessionPokerTable, bytes32, address[] calldata, uint256[] calldata,
        uint64, uint128, address[] calldata, bytes[] calldata, bytes calldata) external pure override returns (bytes32)
    {
        revert InvalidFundingTicket();
    }

    function openCertifiedMatch(ISessionPokerTable table, bytes32 salt, uint64[3] calldata numbers, address[] calldata players,
        uint256[] calldata maxWeis, uint64 expiresAt, address[] calldata keys, bytes[] calldata consents, bytes calldata issuerSignature)
        external virtual nonReentrant returns (bytes32 id)
    {
        return _openCertified(table, salt, numbers, players, maxWeis, expiresAt, keys, consents, issuerSignature);
    }

    function _openCertified(ISessionPokerTable table, bytes32 salt, uint64[3] calldata numbers, address[] calldata players,
        uint256[] calldata maxWeis, uint64 expiresAt, address[] calldata keys, bytes[] calldata consents, bytes calldata issuerSignature)
        internal returns (bytes32 id)
    {
        if (table.sessionRelay() != address(this) || players.length != 3 || maxWeis.length != 3 ||
            expiresAt <= block.timestamp || expiresAt > block.timestamp + exitDelay) revert InvalidProposal();
        // The legacy signed proposal binds the ticket list through its ID. Both the issuer and players sign that ID.
        bytes32 proposalId = keccak256(abi.encode(salt, numbers));
        for (uint256 i; i < 3; ++i) {
            WalletTickets storage fund = wallets[address(table)][players[i]];
            Ticket memory ticket = fund.ticket[numbers[i]];
            // A later ticket must never reopen ahead of an earlier match that was lost in a rollback.
            if (numbers[i] != fund.first || ticket.amount < maxWeis[i] + gasBudgetPerPlayer ||
                (ticket.exitAt != 0 && ticket.exitAt < expiresAt)) {
                revert InvalidFundingTicket();
            }
            _consume(fund, numbers[i]);
            // The table consumes the stake and gas cap in _open and keeps any remainder in the player's credits.
            table.returnGasBudget{value: ticket.amount}([players[i], players[i], players[i]]);
        }
        id = _open(table, proposalId, players, maxWeis, expiresAt, gasBudgetPerPlayer, keys, consents, issuerSignature);
        assignments[address(table)][id] = Assignment(numbers, expiresAt);
    }

    function _consume(WalletTickets storage fund, uint64 number) private {
        delete fund.ticket[number];
        if (number == fund.first) {
            while (fund.first <= fund.last && fund.ticket[fund.first].amount == 0) ++fund.first;
        }
    }
}
