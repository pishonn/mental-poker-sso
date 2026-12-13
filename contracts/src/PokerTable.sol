// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerMatchmaking} from "./PokerMatchmaking.sol";
import {Groth16Proofs, IKeyOwnershipVerifier, IShuffleVerifier, IDecryptShareVerifier} from "./Groth16Proofs.sol";
import {IPoseidon2, IPoseidon5} from "./PokerCommitments.sol";
import {PokerProofStatements} from "./PokerProofStatements.sol";
import {PokerShuffleChain} from "./PokerShuffleChain.sol";
import {PokerShareBatch} from "./PokerShareBatch.sol";
import {PokerShareRound} from "./PokerShareRound.sol";
import {PokerBabyJub} from "./PokerBabyJub.sol";
import {PokerBetting} from "./PokerBetting.sol";
import {PokerEscrow} from "./PokerEscrow.sol";

contract PokerTable is PokerMatchmaking {
    enum Status { None, Funding, Active, Settled, Aborted, Cancelled }
    enum Phase { KeyReg, Shuffle, HoleShares, Bet, BoardShares, Showdown, HandDone }

    error InvalidPhase();
    error InvalidStake();
    error StaleSequence();
    error DeadlinePassed();
    error TimeoutNotReady();
    error IneligibleActor();
    error InvalidAction();
    error NothingToWithdraw();
    error WithdrawalFailed();
    error ReentrantWithdrawal();
    // Linked libraries return these selectors through the table.
    error NonCanonicalDeckCoordinate(uint256 wordIndex);
    error InvalidDeckPosition(uint8 index);
    error InvalidPoint();
    error InvalidPointCount();
    error InvalidProjectivePoint();
    error InversionFailed();
    error UnknownCard();
    error InvalidShareDuty();
    error InvalidShareBatchPositions();
    error ShareRoundMismatch();
    error ShareAlreadyRecorded(uint8 index);

    struct ProofConfig {
        address hash2;
        address hash5;
        address keyVerifier;
        address shuffleVerifier;
        address shareVerifier;
    }

    struct Match {
        PokerBetting.MatchView viewData;
        Entry[] entries;
        mapping(address => uint8) seatPlusOne;
        PokerShareRound.State shares;
        PokerBetting.Round betting;
        uint16 showdownFaults;
    }

    uint8 private constant NONE = 255;
    uint8 private constant BAD_PROOF = 1;
    uint8 private constant TIMEOUT = 2;
    uint8 private constant NO_PREBET_SUBMISSIONS = 3;
    uint256 private constant FAILURE_GAS_RESERVE = 1_600_000;

    IPoseidon2 public immutable hash2;
    IPoseidon5 public immutable hash5;
    IKeyOwnershipVerifier public immutable keyVerifier;
    IShuffleVerifier public immutable shuffleVerifier;
    IDecryptShareVerifier public immutable shareVerifier;
    uint64 public immutable fundingSeconds;
    uint64 public immutable actionSeconds;

    mapping(bytes32 => Match) internal matches;
    mapping(address => uint256) public credits;
    uint256 public unallocated;
    bool private withdrawing;

    event MatchFunded(bytes32 indexed matchId, address indexed wallet, uint256 amount);
    event MatchCancelled(bytes32 indexed matchId, uint8 reason);
    event KeyRegistered(bytes32 indexed matchId, address indexed player, uint32 seq, uint256 pkX, uint256 pkY);
    event DeckAccepted(
        bytes32 indexed matchId, uint32 indexed handId, uint32 seq, uint8 shufflerSeat, uint256 prevRoot,
        uint256 nextRoot
    );
    event DeckPublished(bytes32 indexed matchId, uint32 indexed handId, uint32 indexed seq, uint256[208] deck);
    event ProofAccepted(
        bytes32 indexed matchId, uint32 indexed handId, uint32 indexed seq, address actor, uint8 circuitId,
        uint256[] publicSignals, bytes proof
    );
    event SharesPosted(
        bytes32 indexed matchId, uint32 indexed handId, address indexed from, uint32 seq, uint8[] indices,
        uint256[2][] shares
    );
    event ActionTaken(
        bytes32 indexed matchId, uint32 indexed handId, address indexed player, uint32 seq, uint8 kind,
        uint256 amount, uint256 potAfter
    );
    event CardOpened(bytes32 indexed matchId, uint32 indexed handId, uint32 seq, uint8 index, uint8 card);
    event PhaseAdvanced(
        bytes32 indexed matchId, uint32 indexed handId, uint8 phase, uint32 seq, uint64 deadline,
        uint16 pendingMask, uint8 street, uint8 actorSeat
    );
    event ProtocolAborted(bytes32 indexed matchId, uint32 indexed handId, uint8 reason, address[] violators);
    event ShowdownForfeited(bytes32 indexed matchId, uint32 indexed handId, address indexed player, uint32 seq, uint8 reason);
    event SettlementCredited(bytes32 indexed matchId, address indexed to, uint256 amount, uint8 kind);
    event Withdrawn(address indexed to, uint256 amount);

    constructor(QueueConfig memory queue, ProofConfig memory proof, uint64 funding, uint64 action)
        PokerMatchmaking(queue)
    {
        if (
            proof.hash2.code.length == 0 || proof.hash5.code.length == 0 || proof.keyVerifier.code.length == 0
                || proof.shuffleVerifier.code.length == 0 || proof.shareVerifier.code.length == 0
                || funding == 0 || action == 0
        ) revert InvalidConfiguration();
        hash2 = IPoseidon2(proof.hash2);
        hash5 = IPoseidon5(proof.hash5);
        keyVerifier = IKeyOwnershipVerifier(proof.keyVerifier);
        shuffleVerifier = IShuffleVerifier(proof.shuffleVerifier);
        shareVerifier = IDecryptShareVerifier(proof.shareVerifier);
        fundingSeconds = funding;
        actionSeconds = action;
    }

    function getMatch(bytes32 matchId) external view returns (PokerBetting.MatchView memory) {
        return matches[matchId].viewData;
    }

    function showdownForfeitures(bytes32 matchId) external view returns (uint16) {
        return matches[matchId].showdownFaults;
    }

    function failureGasReserve() external pure returns (uint256) {
        return FAILURE_GAS_RESERVE;
    }

    function bettingState(bytes32 matchId)
        external view returns (uint256 target, uint256 minimumRaise, uint256[] memory paid, bool raiseAllowed)
    {
        Match storage m = matches[matchId];
        uint8 seat = m.viewData.actorSeat;
        raiseAllowed = m.viewData.status == uint8(Status.Active) && m.viewData.phase == uint8(Phase.Bet)
            && PokerBetting.canRaise(m.betting, m.viewData, seat);
        return (m.betting.target, m.betting.minRaise, m.betting.streetPaid, raiseAllowed);
    }

    function _formMatch(bytes32 id, uint64 epoch, Entry[] memory selected, uint256 stake)
        internal virtual override returns (address[] memory)
    {
        Match storage m = matches[id];
        PokerBetting.MatchView storage v = m.viewData;
        uint8 n = uint8(selected.length);
        v.status = uint8(Status.Funding);
        v.rulesId = RULES_ID;
        v.policyId = policyId;
        v.seatCount = n;
        v.epoch = epoch;
        v.stakeWei = stake;
        v.deadline = uint64(block.timestamp) + fundingSeconds;
        v.actorSeat = NONE;
        v.street = NONE;
        v.pendingMask = _all(n);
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
        for (uint8 i; i < 52; ++i) v.openedCards.push(NONE);
        return v.seats;
    }

    function fundMatch(bytes32 id) external payable virtual {
        _fundMatch(id, msg.sender, msg.value);
    }

    function _fundMatch(bytes32 id, address player, uint256 value) internal {
        Match storage m = matches[id];
        PokerBetting.MatchView storage v = m.viewData;
        if (v.status != uint8(Status.Funding)) revert InvalidPhase();
        if (block.timestamp >= v.deadline) revert DeadlinePassed();
        uint8 seat = _seat(m, player);
        uint16 bit = _bit(seat);
        if ((v.pendingMask & bit) == 0) revert IneligibleActor();
        if (value != v.stakeWei) revert InvalidStake();
        v.fundedMask |= bit;
        v.pendingMask ^= bit;
        v.stacks[seat] = value;
        emit MatchFunded(id, player, value);
        if (v.pendingMask == 0) {
            v.status = uint8(Status.Active);
            _advance(id, v, Phase.KeyReg, _all(v.seatCount), NONE, NONE);
        }
    }

    function registerKey(bytes32 id, uint32 seq, uint256[2] calldata pk, bytes calldata proof) external returns (bool) {
        Match storage m = matches[id];
        PokerBetting.MatchView storage v = m.viewData;
        uint8 seat = _duty(m, Phase.KeyReg, seq);
        address player = v.seats[seat];
        uint256[4] memory signals = PokerProofStatements.key(hash2, _context(id, v, player), pk);
        if (!Groth16Proofs.verifyKey(keyVerifier, proof, signals, FAILURE_GAS_RESERVE)) {
            _abort(id, m, BAD_PROOF, _bit(seat));
            return false;
        }
        v.playerPks[seat] = pk;
        emit KeyRegistered(id, player, seq, pk[0], pk[1]);
        _proof(id, v, player, 1, abi.encode(signals), proof);
        v.pendingMask ^= _bit(seat);
        if (v.pendingMask != 0) return true;

        uint256[2] memory joint = PokerBabyJub.jointKey(v.playerPks);
        if (joint[0] == 0 && joint[1] == 1) {
            _cancel(id, m, 2);
            return true;
        }
        v.jointPk = joint;
        v.handId = 1;
        v.deckRoot = PokerShuffleChain.INITIAL_ROOT;
        _advance(id, v, Phase.Shuffle, 1, 0, NONE);
        return true;
    }

    function submitShuffle(bytes32 id, uint32 seq, uint256[208] calldata deck, bytes calldata proof) external returns (bool) {
        Match storage m = matches[id];
        PokerBetting.MatchView storage v = m.viewData;
        uint8 seat = _duty(m, Phase.Shuffle, seq);
        address player = v.seats[seat];
        (bool valid, uint256[6] memory signals) = PokerShuffleChain.verify(
            PokerShuffleChain.Verifier(hash2, hash5, shuffleVerifier), _context(id, v, player),
            v.deckRoot, v.jointPk, v.playerPks[seat], deck, proof, FAILURE_GAS_RESERVE
        );
        if (!valid) {
            _abort(id, m, BAD_PROOF, _bit(seat));
            return false;
        }

        v.deckRoot = signals[2];
        emit DeckAccepted(id, v.handId, seq, seat, signals[1], signals[2]);
        emit DeckPublished(id, v.handId, seq, deck);
        _proof(id, v, player, 2, abi.encode(signals), proof);
        uint8 next = seat + 1;
        if (next == v.seatCount) {
            _advance(id, v, Phase.HoleShares, _all(v.seatCount), NONE, NONE);
        } else {
            _advance(id, v, Phase.Shuffle, _bit(next), next, NONE);
        }
        return true;
    }

    function postShares(bytes32 id, uint32 seq, PokerShareBatch.ShareSubmission[] calldata submissions)
        external returns (bool)
    {
        Match storage m = matches[id];
        Phase phase = Phase(m.viewData.phase);
        if (phase != Phase.HoleShares && phase != Phase.BoardShares) revert InvalidPhase();
        return _share(id, m, seq, phase, submissions);
    }

    function reveal(bytes32 id, uint32 seq, PokerShareBatch.ShareSubmission[] calldata submissions)
        external returns (bool)
    {
        return _share(id, matches[id], seq, Phase.Showdown, submissions);
    }

    function _share(
        bytes32 id, Match storage m, uint32 seq, Phase phase, PokerShareBatch.ShareSubmission[] calldata submissions
    ) private returns (bool) {
        PokerBetting.MatchView storage v = m.viewData;
        uint8 seat = _duty(m, phase, seq);
        address player = v.seats[seat];
        uint16 seatBit = _bit(seat);
        (bool valid, uint256[12][] memory signals, PokerShareRound.OpenedCard[] memory opened) =
            PokerShareRound.verifyAndRecord(
                m.shares, hash2, shareVerifier, PokerShareBatch.Duty(v.seatCount, seat, v.phase, v.street, v.foldedMask),
                PokerShareBatch.StatementState(_context(id, v, player), v.deckRoot, v.playerPks[seat]),
                submissions, FAILURE_GAS_RESERVE
            );
        if (valid) {
            PokerShareRound.publish(id, v.handId, v.seq, player, v.openedCards, submissions, signals, opened);
            v.pendingMask ^= seatBit;
        } else if (phase == Phase.Showdown) {
            // Keep the unproven bit so getMatch still follows the accepted-proof log.
            m.showdownFaults |= seatBit;
            emit ShowdownForfeited(id, v.handId, player, v.seq, BAD_PROOF);
        } else {
            _abort(id, m, BAD_PROOF, seatBit);
            return false;
        }
        if ((v.pendingMask & ~m.showdownFaults) != 0) return valid;
        if (phase == Phase.Showdown) {
            if (m.showdownFaults == 0) _finishBetting(id, v);
            else _abort(id, m, BAD_PROOF, m.showdownFaults);
        } else {
            PokerBetting.Transition memory next = PokerBetting.start(m.betting, v, phase == Phase.HoleShares ? 0 : v.street);
            _advance(id, v, Phase(next.phase), next.pendingMask, next.actorSeat, next.street);
        }
        return valid;
    }

    function act(bytes32 id, uint32 seq, uint8 kind, uint256 amount) external {
        Match storage m = matches[id];
        _act(id, m, _duty(m, Phase.Bet, seq), kind, amount);
    }

    function _act(bytes32 id, Match storage m, uint8 seat, uint8 kind, uint256 amount) private {
        PokerBetting.MatchView storage v = m.viewData;
        (PokerBetting.Transition memory next, uint256 contribution) = PokerBetting.play(m.betting, v, seat, kind, amount);
        emit ActionTaken(id, v.handId, v.seats[seat], v.seq, kind, contribution, v.pot);
        _advance(id, v, Phase(next.phase), next.pendingMask, next.actorSeat, next.street);
    }

    function _finishBetting(bytes32 id, PokerBetting.MatchView storage v) private {
        _advance(id, v, Phase.HandDone, 0, NONE, NONE);
    }

    function settle(bytes32 id) external {
        Match storage m = matches[id];
        PokerBetting.MatchView storage v = m.viewData;
        if (v.status != uint8(Status.Active) || v.phase != uint8(Phase.HandDone)) revert InvalidPhase();
        v.status = uint8(Status.Settled);
        _closeMatch(id, m, 0, 0, 0);
    }

    function claimTimeout(bytes32 id) external {
        Match storage m = matches[id];
        PokerBetting.MatchView storage v = m.viewData;
        bool funding = _allowsUserFunding() && v.status == uint8(Status.Funding);
        if (!funding && (v.status != uint8(Status.Active) || v.phase == uint8(Phase.HandDone))) revert InvalidPhase();
        if (block.timestamp < v.deadline) revert TimeoutNotReady();
        if (funding) {
            if (policyId == 2) {
                (uint64 epoch,,) = currentEpoch();
                for (uint8 seat; seat < v.seatCount; ++seat) {
                    if ((v.pendingMask & _bit(seat)) != 0) _recordFundingDefault(m.entries[seat], epoch + 3);
                }
            }
            _cancel(id, m, 1);
        } else if (v.phase <= uint8(Phase.HoleShares) && v.pendingMask == _all(v.seatCount)) {
            _cancel(id, m, NO_PREBET_SUBMISSIONS);
        } else if (v.phase == uint8(Phase.Bet)) {
            _act(id, m, v.actorSeat, uint8(PokerBetting.Action.Fold), 0);
        } else {
            _abort(id, m, TIMEOUT, v.pendingMask);
        }
    }

    function _allowsUserFunding() internal pure virtual returns (bool) { return true; }

    function _abort(bytes32 id, Match storage m, uint8 reason, uint16 violators) private {
        m.viewData.status = uint8(Status.Aborted);
        _closeMatch(id, m, 2, reason, violators);
    }

    function _cancel(bytes32 id, Match storage m, uint8 reason) private {
        m.viewData.status = uint8(Status.Cancelled);
        emit MatchCancelled(id, reason);
        _closeMatch(id, m, 1, reason, 0);
    }

    function _closeMatch(bytes32 id, Match storage m, uint8 kind, uint8 reason, uint16 violators) internal virtual {
        unallocated += _allocate(id, m.viewData, credits, kind, reason, violators);
        _releaseSeats(id, m);
    }

    function _allocate(
        bytes32 id, PokerBetting.MatchView storage v, mapping(address => uint256) storage balances,
        uint8 kind, uint8 reason, uint16 violators
    ) internal returns (uint256) {
        if (kind == 2) return PokerEscrow.abort(id, v, balances, reason, violators);
        if (kind == 1) PokerEscrow.cancel(id, v, balances);
        else PokerEscrow.settle(id, v, balances, _all(v.seatCount) & ~v.foldedMask);
        return 0;
    }

    function _releaseSeats(bytes32 id, Match storage m) internal virtual {
        for (uint8 i; i < m.entries.length; ++i) _release(m.entries[i]);
        _onMatchClosed(id);
    }

    function _onMatchClosed(bytes32) internal virtual {}

    function withdraw() public {
        if (withdrawing) revert ReentrantWithdrawal();
        uint256 amount = credits[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        credits[msg.sender] = 0;
        withdrawing = true;
        (bool success,) = msg.sender.call{value: amount}("");
        if (!success) revert WithdrawalFailed();
        withdrawing = false;
        emit Withdrawn(msg.sender, amount);
    }

    function _advance(bytes32 id, PokerBetting.MatchView storage v, Phase phase, uint16 pending, uint8 actor, uint8 street) private {
        ++v.seq;
        v.phase = uint8(phase);
        v.deadline = phase == Phase.HandDone ? 0 : uint64(block.timestamp) + actionSeconds;
        v.pendingMask = pending;
        v.actorSeat = actor;
        v.street = street;
        emit PhaseAdvanced(id, v.handId, v.phase, v.seq, v.deadline, pending, street, actor);
    }

    function _duty(Match storage m, Phase phase, uint32 seq) private view returns (uint8 seat) {
        PokerBetting.MatchView storage v = m.viewData;
        if (v.status != uint8(Status.Active) || v.phase != uint8(phase)) revert InvalidPhase();
        if (v.seq != seq) revert StaleSequence();
        if (block.timestamp >= v.deadline) revert DeadlinePassed();
        seat = _seat(m, _gameActor());
        if ((v.pendingMask & ~m.showdownFaults & _bit(seat)) == 0 || (v.actorSeat != NONE && v.actorSeat != seat)) {
            revert IneligibleActor();
        }
    }

    function _context(bytes32 id, PokerBetting.MatchView storage v, address player) private view returns (uint256) {
        return Groth16Proofs.context(block.chainid, address(this), id, v.handId, v.phase, v.seq, player);
    }

    function _proof(bytes32 id, PokerBetting.MatchView storage v, address player, uint8 kind, bytes memory fixedSignals, bytes calldata proof) private {
        // The callers pass fresh abi.encode(uint256[N]) buffers. The words
        // already match uint256[] in memory, so only convert the length unit.
        uint256[] memory signals;
        assembly ("memory-safe") {
            signals := fixedSignals
            mstore(signals, shr(5, mload(signals)))
        }
        emit ProofAccepted(id, v.handId, v.seq, player, kind, signals, proof);
    }

    function _gameActor() internal view virtual returns (address) { return msg.sender; }

    function _seat(Match storage m, address player) private view returns (uint8) {
        uint8 index = m.seatPlusOne[player];
        if (index == 0) revert IneligibleActor();
        return index - 1;
    }

    function _all(uint8 n) private pure returns (uint16) {
        return uint16((uint256(1) << n) - 1);
    }

    function _bit(uint8 seat) private pure returns (uint16) {
        return uint16(1) << seat;
    }

}
