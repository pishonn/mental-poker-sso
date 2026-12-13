// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerBabyJub} from "./PokerBabyJub.sol";
import {PokerBetting} from "./PokerBetting.sol";
import {PokerEscrow} from "./PokerEscrow.sol";
import {PokerShareRound} from "./PokerShareRound.sol";
import {PokerTable} from "./PokerTable.sol";
import {PokerMatchmaking} from "./PokerMatchmaking.sol";

/// @dev Only a checkpoint signed by every registered session key can reach this
/// library. Its card data remains encrypted under the owner share.
library PokerShowdownLock {
    error InvalidShowdown();
    error TimeoutNotReady();
    error InvalidContinuation();
    error InsufficientCollateral(address player);
    error InvalidMatchProposal();
    error AlreadyReserved();

    struct Close {
        uint16 handedOff;
        uint64 availableAt;
        bool challengeable;
        bytes32 checkpoint;
        uint256 unallocated;
        mapping(address => uint256) balances;
    }

    struct Cashouts {
        mapping(address => bytes32[]) entries;
        mapping(address => mapping(bytes32 => uint256)) positions;
    }

    function trackCashout(Cashouts storage cashouts, bytes32 id, address[] storage seats, bool pending) public {
        for (uint256 i; i < seats.length; ++i) {
            address player = seats[i];
            bytes32[] storage entries = cashouts.entries[player];
            uint256 position = cashouts.positions[player][id];
            if (pending && position == 0) {
                entries.push(id);
                cashouts.positions[player][id] = entries.length;
            } else if (!pending && position != 0) {
                uint256 end = entries.length;
                if (position != end) {
                    bytes32 last = entries[end - 1];
                    entries[position - 1] = last;
                    cashouts.positions[player][last] = position;
                }
                entries.pop();
                delete cashouts.positions[player][id];
            }
        }
    }
    struct Series {
        bytes32 current;
        bytes32 continuation;
        uint256[3] carry;
        bool closed;
    }

    struct Preparation {
        bytes32 roster;
        uint64 expiresAt;
        uint128 gasCap;
        uint256 stake;
        address[3] seats;
    }

    function prepare(Preparation storage p, address[] calldata players, uint256[] calldata maxWeis, uint64 expiresAt,
        uint128 gasCap, mapping(address => bool) storage reserved, mapping(address => uint256) storage credits,
        uint256[] storage bounds) public
    {
        if (p.roster != 0 || players.length != 3 || maxWeis.length != 3 || block.timestamp >= expiresAt) {
            revert InvalidMatchProposal();
        }
        uint256 stake = maxWeis[0];
        uint256 band = _band(bounds, stake);
        for (uint256 i; i < 3; ++i) {
            address player = players[i];
            if (player == address(0) || reserved[player] || _band(bounds, maxWeis[i]) != band) revert InvalidMatchProposal();
            reserved[player] = true;
            p.seats[i] = player;
            if (maxWeis[i] < stake) stake = maxWeis[i];
        }
        uint256 required = stake + gasCap;
        for (uint256 i; i < 3; ++i) {
            if (credits[players[i]] < required) revert InsufficientCollateral(players[i]);
            credits[players[i]] -= required;
        }
        p.roster = keccak256(abi.encode(players, maxWeis));
        p.expiresAt = expiresAt;
        p.stake = stake;
        p.gasCap = gasCap;
    }

    function _consumePreparation(mapping(bytes32 => Preparation) storage pending, bytes32 id, bytes32 roster,
        uint64 expiresAt, uint128 gasCap, mapping(address => bool) storage reserved,
        mapping(address => uint256) storage credits) private
    {
        Preparation storage p = pending[id];
        if (p.roster != roster || p.expiresAt != expiresAt || p.gasCap != gasCap) revert InvalidContinuation();
        // The normal match opening consumes these exact credits atomically.
        _restoreCredits(p, reserved, credits);
        delete pending[id];
    }

    function releasePreparation(mapping(bytes32 => Preparation) storage pending, bytes32 proposalId,
        mapping(address => bool) storage reserved, mapping(address => uint256) storage credits,
        mapping(bytes32 => bool) storage used) public
    {
        bytes32 id = keccak256(abi.encode(address(this), proposalId));
        Preparation storage p = pending[id];
        if (p.roster == 0 || block.timestamp < p.expiresAt) revert InvalidContinuation();
        _restoreCredits(p, reserved, credits);
        delete pending[id];
        used[proposalId] = true;
    }

    function _restoreCredits(Preparation storage p, mapping(address => bool) storage reserved,
        mapping(address => uint256) storage credits) private
    {
        uint256 amount = p.stake + p.gasCap;
        for (uint256 i; i < 3; ++i) {
            address player = p.seats[i];
            reserved[player] = false;
            credits[player] += amount;
        }
    }

    uint64 private constant CHALLENGE_SECONDS = 3600;
    event ShowdownLocked(bytes32 indexed matchId, bytes32 checkpoint, bool recovered, uint64 deadline);
    event CloseProposed(bytes32 indexed matchId, uint64 availableAt);
    event NextSeriesHand(bytes32 indexed root, bytes32 indexed hand, uint256 stake, bytes32 continuation);
    event MatchFormed(bytes32 indexed matchId, uint64 indexed epoch, address[] seats, uint256 stakeWei, uint16 rulesId,
        uint8 policyId, bytes32 snapshotRoot, uint64 seedBlock, bytes32 seedBlockHash, bytes32 seed);
    event MatchFunded(bytes32 indexed matchId, address indexed wallet, uint256 amount);
    event PhaseAdvanced(bytes32 indexed matchId, uint32 indexed handId, uint8 phase, uint32 seq, uint64 deadline,
        uint16 pendingMask, uint8 street, uint8 actorSeat);

    function formMatch(
        PokerTable.Match storage m, uint64 epoch, PokerMatchmaking.Entry[] memory selected, uint256 stake,
        uint8 policy, uint64 fundingSeconds
    ) public returns (address[] memory) {
        PokerBetting.MatchView storage v = m.viewData;
        uint8 n = uint8(selected.length);
        v.status = uint8(PokerTable.Status.Funding);
        v.rulesId = 1;
        v.policyId = policy;
        v.seatCount = n;
        v.epoch = epoch;
        v.stakeWei = stake;
        v.deadline = uint64(block.timestamp) + fundingSeconds;
        v.actorSeat = 255;
        v.street = 255;
        v.pendingMask = uint16((1 << n) - 1);
        for (uint8 i; i < n; ++i) {
            m.entries.push(selected[i]);
            m.seatPlusOne[selected[i].wallet] = i + 1;
            v.seats.push(selected[i].wallet);
            v.playerPks.push();
            v.stacks.push(0);
            v.committed.push(0);
            m.betting.streetPaid.push(0);
            m.betting.actedAt.push(0);
        }
        for (uint8 i; i < 52; ++i) v.openedCards.push(255);
        return v.seats;
    }

    function openSeries(bytes32 proposalId, address[] calldata players, uint256[] calldata maxWeis, uint64 expiresAt,
        uint256[] storage bounds, mapping(bytes32 => bool) storage used, mapping(address => bool) storage reserved,
        mapping(bytes32 => bool) storage accounts, mapping(address => uint64) storage retry,
        mapping(bytes32 => PokerTable.Match) storage matches, mapping(address => uint256) storage credits,
        uint64 epoch, uint64 secondsPerAction, uint128 gasCap, mapping(bytes32 => Preparation) storage preparations,
        bool needsPreparation, mapping(address => bytes32) storage bettingMatches,
        mapping(bytes32 => Close) storage closes, bool allowFoldHandoff) public returns (bytes32 id)
    {
        if (proposalId == 0 || used[proposalId] || players.length != 3 || maxWeis.length != 3 || block.timestamp >= expiresAt) {
            revert InvalidMatchProposal();
        }
        id = keccak256(abi.encode(address(this), proposalId));
        bytes32 roster = keccak256(abi.encode(players, maxWeis));
        if (needsPreparation) _consumePreparation(preparations, id, roster, expiresAt, gasCap, reserved, credits);
        PokerMatchmaking.Entry[] memory entries = new PokerMatchmaking.Entry[](3);
        uint256 stake = maxWeis[0];
        uint256 band = _band(bounds, stake);
        for (uint256 i; i < 3; ++i) {
            address player = players[i];
            uint256 maxWei = maxWeis[i];
            if (player == address(0) || epoch < retry[player] || _band(bounds, maxWei) != band) revert InvalidMatchProposal();
            bytes32 account = keccak256(abi.encode(address(this), player));
            bool handedOff;
            if (allowFoldHandoff) {
                bytes32 previous = bettingMatches[player];
                uint8 seat = matches[previous].seatPlusOne[player];
                if (previous != id && seat != 0) {
                    uint16 bit = uint16(1) << (seat - 1);
                    handedOff = (matches[previous].viewData.foldedMask & bit) != 0;
                    if (handedOff) closes[previous].handedOff |= bit;
                }
            }
            if ((reserved[player] || accounts[account]) && !handedOff) revert AlreadyReserved();
            reserved[player] = true;
            accounts[account] = true;
            bettingMatches[player] = id;
            entries[i] = PokerMatchmaking.Entry(player, account, maxWei);
            if (maxWei < stake) stake = maxWei;
        }
        used[proposalId] = true;
        uint8 policy = bounds.length == 0 ? 1 : 2;
        address[] memory seats = formMatch(matches[id], epoch, entries, stake, policy, secondsPerAction);
        emit MatchFormed(id, epoch, seats, stake, 1, policy, roster, 0, 0, 0);
        _fundSeries(id, matches[id].viewData, credits, gasCap, secondsPerAction);
    }

    function releaseSeriesSeats(bytes32 id, PokerMatchmaking.Entry[] storage entries,
        mapping(address => bytes32) storage bettingMatches, mapping(address => bool) storage reserved,
        mapping(bytes32 => bool) storage accounts) public
    {
        for (uint256 i; i < entries.length; ++i) {
            PokerMatchmaking.Entry storage entry = entries[i];
            if (bettingMatches[entry.wallet] != id) continue;
            delete reserved[entry.wallet];
            delete accounts[entry.accountTag];
        }
    }

    function _band(uint256[] storage bounds, uint256 value) private view returns (uint256 band) {
        uint256 count = bounds.length;
        if (value < (count == 0 ? 1 : 0.001 ether) || value > type(uint128).max || (count != 0 && value > bounds[count - 1])) {
            revert InvalidMatchProposal();
        }
        while (band < count && value > bounds[band]) ++band;
    }

    function _fundSeries(bytes32 id, PokerBetting.MatchView storage v, mapping(address => uint256) storage credits,
        uint128 gasCap, uint64 secondsPerAction) private
    {
        uint256 required = v.stakeWei + gasCap;
        for (uint256 i; i < 3; ++i) {
            address player = v.seats[i];
            if (credits[player] < required) revert InsufficientCollateral(player);
            credits[player] -= required;
        }
        _activate(id, v, secondsPerAction);
        (bool sent,) = msg.sender.call{value: uint256(gasCap) * 3}("");
        if (!sent) revert InvalidContinuation();
    }

    function transferCarry(Close storage pending, mapping(address => uint256) storage credits, address[] storage seats,
        uint256[3] storage carry) public returns (uint256)
    {
        uint256 excess = distribute(pending, seats, credits);
        for (uint256 i; i < 3; ++i) credits[seats[i]] += carry[i];
        return excess;
    }

    function seriesBalances(Series storage s, Close storage pending, address[] storage seats)
        public view returns (bytes32 current, bool closed, uint256[3] memory balances)
    {
        if (pending.availableAt != 0 && !s.closed) {
            for (uint256 i; i < 3; ++i) balances[i] = pending.balances[seats[i]] + s.carry[i];
        }
        return (s.current, s.closed, balances);
    }

    function continueSeries(Series storage s, bytes32 root, uint256[3] calldata balances,
        mapping(bytes32 => PokerTable.Match) storage matches, mapping(bytes32 => Close) storage closes,
        mapping(bytes32 => bytes32) storage roots, uint256 minimum, uint64 secondsPerAction) public returns (bytes32 next, bool opened)
    {
        if (s.current == 0 || s.closed) revert InvalidContinuation();
        bytes32 digest = keccak256(abi.encode(balances));
        next = keccak256(abi.encode(root, uint8(2)));
        if (s.current == next) {
            if (s.continuation != digest) revert InvalidContinuation();
            return (next, false);
        }
        PokerBetting.MatchView storage first = matches[root].viewData;
        uint64 releaseAt = closes[root].availableAt;
        if (releaseAt != 0 && block.timestamp >= releaseAt) revert InvalidContinuation();
        uint256 stake = first.stakeWei;
        if (balances[0] + balances[1] + balances[2] != stake * 3) revert InvalidContinuation();
        for (uint256 i; i < 3; ++i) if (balances[i] < stake) stake = balances[i];
        if (stake < minimum) revert InvalidContinuation();
        for (uint256 i; i < 3; ++i) s.carry[i] = balances[i] - stake;

        // Even if the first settlement rolled back, these three signatures
        // replace its provisional payout. Only the new hand may release it.
        if (first.status == uint8(PokerTable.Status.Active)) first.status = uint8(PokerTable.Status.Aborted);
        s.current = next;
        s.continuation = digest;
        roots[next] = root;
        closes[next].challengeable = true;
        address[] memory seats = formMatch(matches[next], first.epoch, matches[root].entries, stake, first.policyId, secondsPerAction);
        emit MatchFormed(next, first.epoch, seats, stake, first.rulesId, first.policyId, digest, 0, 0, 0);
        emit NextSeriesHand(root, next, stake, digest);
        _activate(next, matches[next].viewData, secondsPerAction);
        return (next, true);
    }

    function _activate(bytes32 id, PokerBetting.MatchView storage v, uint64 secondsPerAction) private {
        for (uint256 i; i < 3; ++i) {
            v.stacks[i] = v.stakeWei;
            emit MatchFunded(id, v.seats[i], v.stakeWei);
        }
        v.status = uint8(PokerTable.Status.Active);
        v.fundedMask = 7;
        v.seq = 1;
        v.deadline = uint64(block.timestamp) + secondsPerAction;
        emit PhaseAdvanced(id, 0, 0, 1, v.deadline, 7, 255, 255);
    }

    struct State {
        uint32 handId;
        uint32 seq;
        uint16 folded;
        uint256 deckRoot;
        uint256[3] committed;
        uint8[5] board;
        uint256[2][3] keys;
        uint256[2][6] encryptedRemainders;
    }

    function accept(Close storage c, bytes32 id, PokerBetting.MatchView storage v, PokerShareRound.State storage shares,
        uint64 actionSeconds, bytes calldata checkpoint) public returns (bool reopened)
    {
        bytes32 digest = keccak256(checkpoint);
        if (c.checkpoint == digest) return false;
        if (!c.challengeable || c.checkpoint != bytes32(0) || (v.status != 2 && c.availableAt <= block.timestamp)) {
            revert InvalidShowdown();
        }
        State memory state = abi.decode(checkpoint, (State));
        if ((state.folded & c.handedOff) != c.handedOff) revert InvalidShowdown();
        reopened = _restore(v, shares, state);
        c.checkpoint = digest;
        if (c.availableAt != 0) {
            for (uint256 i; i < 3; ++i) delete c.balances[v.seats[i]];
            c.availableAt = 0;
            c.unallocated = 0;
        }
        if (reopened) v.deadline = uint64(block.timestamp) + actionSeconds;
        emit ShowdownLocked(id, digest, reopened, v.deadline);
    }

    function close(
        Close storage c, bytes32 id, PokerBetting.MatchView storage v, mapping(address => uint256) storage credits,
        uint8 kind, uint8 reason, uint16 violators
    ) public returns (bool released, uint256 unallocated) {
        return _close(c, id, v, credits, kind, reason, violators, false, false);
    }

    function closeSeriesHand(
        Close storage c, bytes32 id, PokerBetting.MatchView storage v, mapping(address => uint256) storage credits,
        uint8 kind, uint8 reason, uint16 violators, bool releaseNow
    ) public {
        _close(c, id, v, credits, kind, reason, violators, true, releaseNow);
    }

    function _close(
        Close storage c, bytes32 id, PokerBetting.MatchView storage v, mapping(address => uint256) storage credits,
        uint8 kind, uint8 reason, uint16 violators, bool hold, bool releaseNow
    ) public returns (bool released, uint256 unallocated)
    {
        released = !hold && (!c.challengeable || c.checkpoint != bytes32(0));
        mapping(address => uint256) storage balances = released ? credits : c.balances;
        if (kind == 2) unallocated = PokerEscrow.abort(id, v, balances, reason, violators);
        else if (kind == 1) PokerEscrow.cancel(id, v, balances);
        else PokerEscrow.settle(id, v, balances, 7 & ~v.foldedMask);
        if (released) return (true, unallocated);
        c.unallocated = unallocated;
        c.availableAt = uint64(block.timestamp) + (releaseNow ? 0 : CHALLENGE_SECONDS);
        emit CloseProposed(id, c.availableAt);
        return (false, 0);
    }

    function distribute(Close storage c, address[] storage seats, mapping(address => uint256) storage credits)
        public returns (uint256)
    {
        if (c.availableAt == 0 || block.timestamp < c.availableAt) revert TimeoutNotReady();
        c.availableAt = 0;
        for (uint256 i; i < 3; ++i) {
            address player = seats[i];
            credits[player] += c.balances[player];
            delete c.balances[player];
        }
        return c.unallocated;
    }

    function _restore(PokerBetting.MatchView storage v, PokerShareRound.State storage shares, State memory s)
        private returns (bool reopened)
    {
        uint16 live = 7 & ~s.folded;
        if (v.seatCount != 3 || v.fundedMask != 7 || (s.folded & ~uint16(7)) != 0 || live == 0 || live & (live - 1) == 0
            || s.handId != 1 || s.seq == 0 || s.deckRoot == 0) revert InvalidShowdown();
        uint256 pot;
        uint256 cards;
        bool same = v.status == 2 && v.phase == 5 && v.street == 3 && v.seq == s.seq && v.handId == s.handId
            && v.deckRoot == s.deckRoot && v.foldedMask == s.folded && block.timestamp < v.deadline;
        for (uint256 i; i < 5; ++i) {
            uint256 bit = uint256(1) << s.board[i];
            if (s.board[i] >= 52 || cards & bit != 0) revert InvalidShowdown();
            cards |= bit;
            same = same && v.openedCards[6 + i] == s.board[i];
        }
        for (uint256 seat; seat < 3; ++seat) {
            if (s.committed[seat] > v.stakeWei) revert InvalidShowdown();
            pot += s.committed[seat];
            same = same && v.committed[seat] == s.committed[seat]
                && v.playerPks[seat][0] == s.keys[seat][0] && v.playerPks[seat][1] == s.keys[seat][1];
        }
        if (same && pot == v.pot) return false;

        v.status = 2;
        v.phase = 5;
        v.street = 3;
        v.actorSeat = 255;
        v.handId = s.handId;
        v.seq = s.seq;
        v.deckRoot = s.deckRoot;
        v.foldedMask = s.folded;
        v.pendingMask = live;
        v.pot = pot;
        shares.seatCount = 3;
        shares.deckRoot = s.deckRoot;
        uint256[2][] memory players = new uint256[2][](3);
        for (uint256 seat; seat < 3; ++seat) {
            v.committed[seat] = s.committed[seat];
            v.stacks[seat] = v.stakeWei - s.committed[seat];
            v.playerPks[seat] = s.keys[seat];
            players[seat] = s.keys[seat];
            for (uint8 index = uint8(2 * seat); index < 2 * seat + 2; ++index) {
                v.openedCards[index] = 255;
                uint16 playerBit = uint16(1 << seat);
                if (live & playerBit != 0) {
                    shares.positions[index] = PokerShareRound.Position(
                        7 ^ playerBit, PokerBabyJub.startOpening(s.encryptedRemainders[index])
                    );
                } else {
                    delete shares.positions[index];
                }
            }
        }
        v.jointPk = PokerBabyJub.jointKey(players);
        for (uint256 i; i < 5; ++i) v.openedCards[6 + i] = s.board[i];
        return true;
    }
}
