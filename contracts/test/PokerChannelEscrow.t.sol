// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerChannelEscrow} from "../src/PokerChannelEscrow.sol";

interface VmChannel {
    function addr(uint256 key) external returns (address);
    function sign(uint256 key, bytes32 digest) external returns (uint8, bytes32, bytes32);
    function deal(address wallet, uint256 amount) external;
    function prank(address caller) external;
    function warp(uint256 timestamp) external;
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata data) external;
}

contract PokerChannelEscrowTest {
    VmChannel private constant VM = VmChannel(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant RELAY = address(0xBEEF);

    PokerChannelEscrow private escrow;
    PokerChannelEscrow.Terms private terms;
    address[3] private sessionKeys;
    bytes32 private id;

    function setUp() public {
        VM.warp(100);
        escrow = new PokerChannelEscrow(60);
        terms.salt = keccak256("channel one");
        terms.stake = 1 ether;
        terms.openUntil = 200;
        terms.playUntil = 600;
        for (uint256 i; i < 3; ++i) {
            terms.players[i] = VM.addr(i + 1);
            sessionKeys[i] = VM.addr(i + 11);
            VM.deal(terms.players[i], 3 ether);
        }
        id = escrow.channelId(terms);
    }

    function testOneOwnerConsentEachAndRelayerPaysFixedRecipients() public {
        _open();
        PokerChannelEscrow.Checkpoint memory finalState = _checkpoint(4, true);
        VM.prank(RELAY);
        escrow.settleCooperatively(id, finalState, _sign(escrow.checkpointDigest(id, finalState), 11));
        for (uint256 i; i < 3; ++i) {
            address player = terms.players[i];
            uint256 previous = player.balance;
            require(escrow.credits(player) == finalState.balances[i], "incorrect credit");
            VM.prank(RELAY);
            escrow.claimFor(payable(player));
            require(player.balance == previous + finalState.balances[i], "wrong beneficiary");
            require(escrow.credits(player) == 0, "already claimed");
        }
        require(address(escrow).balance == 0 && RELAY.balance == 0, "amount escaped");
        VM.expectRevert(PokerChannelEscrow.NothingToClaim.selector);
        escrow.claimFor(payable(terms.players[0]));
    }

    function testLocksAreExclusiveAndUnopenedCollateralCanBeRecovered() public {
        _lock(0);
        VM.expectRevert(PokerChannelEscrow.InvalidSeat.selector);
        _lock(0);
        VM.expectRevert(PokerChannelEscrow.TooEarly.selector);
        escrow.refundUnopened(terms);
        bytes[3] memory consents = _sign(escrow.consentDigest(terms, sessionKeys), 1);
        VM.expectRevert(PokerChannelEscrow.WrongPhase.selector);
        escrow.openChannel(terms, sessionKeys, consents);
        VM.warp(terms.openUntil);
        escrow.refundUnopened(terms);
        require(escrow.credits(terms.players[0]) == terms.stake, "missing refund");
        require(escrow.credits(terms.players[1]) == 0, "unfunded refund");
        VM.expectRevert(PokerChannelEscrow.WrongPhase.selector);
        escrow.refundUnopened(terms);
    }

    function testConsentBindsEverySessionKey() public {
        for (uint256 i; i < 3; ++i) _lock(i);
        bytes[3] memory consents = _sign(escrow.consentDigest(terms, sessionKeys), 1);
        sessionKeys[2] = VM.addr(50);
        VM.expectRevert(PokerChannelEscrow.InvalidSignature.selector);
        escrow.openChannel(terms, sessionKeys, consents);
    }

    function testRejectsOverpaymentAndCrossChannelAndMissingSignatures() public {
        _open();
        PokerChannelEscrow.Checkpoint memory checkpoint = _checkpoint(1, true);
        bytes[3] memory wrongChannel = _sign(escrow.checkpointDigest(keccak256("other channel"), checkpoint), 11);
        VM.expectRevert(PokerChannelEscrow.InvalidSignature.selector);
        escrow.settleCooperatively(id, checkpoint, wrongChannel);

        bytes[3] memory approvals = _sign(escrow.checkpointDigest(id, checkpoint), 11);
        approvals[2] = approvals[0];
        VM.expectRevert(PokerChannelEscrow.InvalidSignature.selector);
        escrow.settleCooperatively(id, checkpoint, approvals);

        checkpoint.balances[1] += 1;
        approvals = _sign(escrow.checkpointDigest(id, checkpoint), 11);
        VM.expectRevert(PokerChannelEscrow.InvalidAmount.selector);
        escrow.settleCooperatively(id, checkpoint, approvals);
    }

    function testDisputeUsesHighestUnanimousCheckpointAndCannotCloseEarly() public {
        _open();
        VM.expectRevert(PokerChannelEscrow.InvalidSeat.selector);
        escrow.beginDispute(id);
        VM.prank(terms.players[1]);
        escrow.beginDispute(id);
        VM.expectRevert(PokerChannelEscrow.TooEarly.selector);
        escrow.resolveDispute(id);

        PokerChannelEscrow.Checkpoint memory state = _checkpoint(2, false);
        escrow.challenge(id, state, _sign(escrow.checkpointDigest(id, state), 11));
        state.sequence = 3;
        state.balances = [uint256(0.9 ether), 0.8 ether, 1.3 ether];
        escrow.challenge(id, state, _sign(escrow.checkpointDigest(id, state), 11));
        bytes[3] memory replay = _sign(escrow.checkpointDigest(id, state), 11);
        VM.expectRevert(PokerChannelEscrow.InvalidState.selector);
        escrow.challenge(id, state, replay);

        VM.warp(160);
        VM.expectRevert(PokerChannelEscrow.DeadlinePassed.selector);
        escrow.challenge(id, state, replay);
        escrow.resolveDispute(id);
        require(escrow.credits(terms.players[0]) == 0.9 ether, "stale balance");
        require(escrow.credits(terms.players[1]) == 0.8 ether, "wrong balance");
        require(escrow.credits(terms.players[2]) == 1.3 ether, "wrong balance");
    }

    function testExpiredChannelCanReturnInitialDepositsWithoutSessionKeys() public {
        _open();
        VM.warp(terms.playUntil);
        VM.prank(RELAY);
        escrow.beginDispute(id);
        VM.warp(terms.playUntil + 60);
        VM.prank(RELAY);
        escrow.resolveDispute(id);
        for (uint256 i; i < 3; ++i) require(escrow.credits(terms.players[i]) == terms.stake, "missing stake");
    }

    function testPrefundedMatchReturnsSettlementToReusableBalances() public {
        for (uint256 i; i < 3; ++i) _deposit(i, 2 ether);
        bytes[3] memory consent = _sign(escrow.prefundedConsentDigest(terms, sessionKeys), 1);
        VM.prank(RELAY);
        bytes32 prefundedId = escrow.openPrefundedChannel(terms, sessionKeys, consent);
        require(prefundedId == escrow.prefundedChannelId(terms) && prefundedId != id, "incorrect channel");
        VM.expectRevert(PokerChannelEscrow.WrongPhase.selector);
        escrow.openPrefundedChannel(terms, sessionKeys, consent);
        PokerChannelEscrow.Checkpoint memory result = _checkpoint(1, true);
        escrow.settleCooperatively(prefundedId, result, _sign(escrow.checkpointDigest(prefundedId, result), 11));
        for (uint256 i; i < 3; ++i) {
            address player = terms.players[i];
            require(escrow.availableCollateral(player) == 1 ether + result.balances[i], "incorrect available balance");
            require(escrow.credits(player) == 0, "duplicate payout");
        }
        uint256 before = terms.players[2].balance;
        VM.prank(terms.players[2]);
        escrow.withdrawCollateral(2 ether);
        require(terms.players[2].balance == before + 2 ether, "incorrect withdrawal");
    }

    function testPrefundedOpeningIsAtomicAcrossSeatsAndMatches() public {
        _deposit(0, 1 ether);
        _deposit(1, 1 ether);
        bytes[3] memory consent = _sign(escrow.prefundedConsentDigest(terms, sessionKeys), 1);
        VM.expectRevert(abi.encodeWithSelector(PokerChannelEscrow.InsufficientCollateral.selector, terms.players[2]));
        escrow.openPrefundedChannel(terms, sessionKeys, consent);
        require(escrow.availableCollateral(terms.players[0]) == 1 ether, "first debit not rolled back");
        require(escrow.availableCollateral(terms.players[1]) == 1 ether, "second debit not rolled back");
        _deposit(2, 1 ether);
        bytes[3] memory legacy = _sign(escrow.consentDigest(terms, sessionKeys), 1);
        VM.expectRevert(PokerChannelEscrow.InvalidSignature.selector);
        escrow.openPrefundedChannel(terms, sessionKeys, legacy);
        escrow.openPrefundedChannel(terms, sessionKeys, consent);
        terms.salt = keccak256("overlapping match");
        consent = _sign(escrow.prefundedConsentDigest(terms, sessionKeys), 1);
        VM.expectRevert(abi.encodeWithSelector(PokerChannelEscrow.InsufficientCollateral.selector, terms.players[0]));
        escrow.openPrefundedChannel(terms, sessionKeys, consent);
    }

    function _deposit(uint256 seat, uint256 amount) private {
        VM.prank(terms.players[seat]);
        escrow.depositCollateral{value: amount}();
    }

    function _lock(uint256 seat) private {
        VM.prank(terms.players[seat]);
        escrow.lockCollateral{value: terms.stake}(terms);
    }

    function _open() private {
        for (uint256 i; i < 3; ++i) _lock(i);
        bytes[3] memory consents = _sign(escrow.consentDigest(terms, sessionKeys), 1);
        VM.prank(RELAY);
        escrow.openChannel(terms, sessionKeys, consents);
    }

    function _checkpoint(uint64 sequence, bool terminal) private pure returns (PokerChannelEscrow.Checkpoint memory) {
        return PokerChannelEscrow.Checkpoint({
            sequence: sequence,
            gameStateHash: keccak256("test checkpoint"),
            balances: [uint256(0.5 ether), 1 ether, 1.5 ether],
            terminal: terminal
        });
    }

    function _sign(bytes32 digest, uint256 first) private returns (bytes[3] memory signatures) {
        for (uint256 i; i < 3; ++i) {
            (uint8 v, bytes32 r, bytes32 s) = VM.sign(first + i, digest);
            signatures[i] = abi.encodePacked(r, s, v);
        }
    }
}
