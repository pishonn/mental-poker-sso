// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice Holds one dedicated deposit per seat and enforces unanimously signed balance checkpoints.
/// The game protocol must validate the poker transcript before any client signs a checkpoint.
contract PokerChannelEscrow {
    enum Status { Empty, Funding, Active, Disputed, Closed }

    struct Terms {
        bytes32 salt;
        address[3] players;
        uint128 stake;
        uint64 openUntil;
        uint64 playUntil;
    }

    struct Checkpoint {
        uint64 sequence;
        bytes32 gameStateHash;
        uint256[3] balances;
        bool terminal;
    }

    struct Channel {
        Status status;
        uint8 fundedMask;
        uint64 playUntil;
        uint64 challengeUntil;
        uint64 sequence;
        uint128 stake;
        address[3] players;
        address[3] sessionKeys;
        uint256[3] balances;
    }

    error InvalidTerms();
    error InvalidState();
    error InvalidSeat();
    error InvalidSignature();
    error InvalidAmount();
    error WrongPhase();
    error DeadlinePassed();
    error TooEarly();
    error NothingToClaim();
    error TransferFailed();
    error InsufficientCollateral(address player);

    bytes32 private constant DOMAIN_TYPE =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant CONSENT_TYPE = keccak256(
        "ChannelConsent(bytes32 channelId,address[3] players,uint128 stake,uint64 openUntil,uint64 playUntil,address[3] sessionKeys)"
    );
    bytes32 private constant PREFUNDED_CONSENT_TYPE = keccak256(
        "PrefundedChannelConsent(bytes32 channelId,address[3] players,uint128 stake,uint64 openUntil,uint64 playUntil,address[3] sessionKeys)"
    );
    bytes32 private constant CHECKPOINT_TYPE = keccak256(
        "ChannelCheckpoint(bytes32 channelId,uint64 sequence,bytes32 gameStateHash,uint256[3] balances,bool terminal)"
    );
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    uint64 public immutable challengeSeconds;
    mapping(bytes32 => Channel) private channels;
    mapping(address => uint256) public credits;
    mapping(address => uint256) public availableCollateral;
    mapping(bytes32 => bool) private prefundedChannels;

    event CollateralLocked(bytes32 indexed channelId, address indexed player, uint256 amount);
    event CollateralDeposited(address indexed player, uint256 amount);
    event CollateralWithdrawn(address indexed player, uint256 amount);
    event ChannelOpened(bytes32 indexed channelId, address[3] sessionKeys);
    event DisputeOpened(bytes32 indexed channelId, uint64 challengeUntil);
    event CheckpointAccepted(bytes32 indexed channelId, uint64 sequence, bytes32 gameStateHash);
    event ChannelClosed(bytes32 indexed channelId, uint256[3] balances);
    event Claimed(address indexed player, uint256 amount);

    constructor(uint64 challengeWindow) {
        if (challengeWindow == 0) revert InvalidTerms();
        challengeSeconds = challengeWindow;
    }

    function channelId(Terms calldata terms) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), terms));
    }

    function prefundedChannelId(Terms calldata terms) public view returns (bytes32) {
        return keccak256(abi.encode(PREFUNDED_CONSENT_TYPE, channelId(terms)));
    }

    function getChannel(bytes32 id) external view returns (Channel memory) {
        return channels[id];
    }

    function consentDigest(Terms calldata terms, address[3] calldata sessionKeys) public view returns (bytes32) {
        return _consentDigest(CONSENT_TYPE, channelId(terms), terms, sessionKeys);
    }

    function prefundedConsentDigest(Terms calldata terms, address[3] calldata sessionKeys) public view returns (bytes32) {
        return _consentDigest(PREFUNDED_CONSENT_TYPE, prefundedChannelId(terms), terms, sessionKeys);
    }

    function _consentDigest(bytes32 consentType, bytes32 id, Terms calldata terms, address[3] calldata sessionKeys)
        private view returns (bytes32) {
        return _typed(keccak256(abi.encode(
            consentType, id, keccak256(abi.encode(terms.players)), terms.stake,
            terms.openUntil, terms.playUntil, keccak256(abi.encode(sessionKeys))
        )));
    }

    function checkpointDigest(bytes32 id, Checkpoint calldata checkpoint) public view returns (bytes32) {
        return _typed(keccak256(abi.encode(
            CHECKPOINT_TYPE, id, checkpoint.sequence, checkpoint.gameStateHash,
            keccak256(abi.encode(checkpoint.balances)), checkpoint.terminal
        )));
    }

    function lockCollateral(Terms calldata terms) external payable returns (bytes32 id) {
        _validateOpeningTerms(terms);
        if (msg.value != terms.stake) revert InvalidAmount();
        id = channelId(terms);
        Channel storage channel = channels[id];
        if (channel.status == Status.Empty) {
            channel.status = Status.Funding;
            _setTerms(channel, terms);
        } else if (channel.status != Status.Funding) revert WrongPhase();
        uint8 seat = _seat(channel, msg.sender);
        uint8 bit = uint8(1 << seat);
        if (channel.fundedMask & bit != 0) revert InvalidSeat();
        channel.fundedMask |= bit;
        channel.balances[seat] = msg.value;
        emit CollateralLocked(id, msg.sender, msg.value);
    }

    function openChannel(Terms calldata terms, address[3] calldata sessionKeys, bytes[3] calldata consents) external {
        bytes32 id = channelId(terms);
        Channel storage channel = channels[id];
        if (channel.status != Status.Funding || channel.fundedMask != 7) revert WrongPhase();
        if (block.timestamp >= terms.openUntil) revert DeadlinePassed();
        _verifyConsents(terms.players, sessionKeys, consents, consentDigest(terms, sessionKeys));
        _activate(id, channel, sessionKeys);
    }

    function depositCollateral() external payable {
        if (msg.value == 0) revert InvalidAmount();
        availableCollateral[msg.sender] += msg.value;
        emit CollateralDeposited(msg.sender, msg.value);
    }

    function withdrawCollateral(uint256 amount) external {
        if (amount == 0) revert InvalidAmount();
        if (availableCollateral[msg.sender] < amount) revert InsufficientCollateral(msg.sender);
        availableCollateral[msg.sender] -= amount;
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit CollateralWithdrawn(msg.sender, amount);
    }

    /// @notice Anyone can relay the exact match approved by the three owners.
    function openPrefundedChannel(Terms calldata terms, address[3] calldata sessionKeys, bytes[3] calldata consents)
        external returns (bytes32 id)
    {
        _validateOpeningTerms(terms);
        id = prefundedChannelId(terms);
        Channel storage channel = channels[id];
        if (channel.status != Status.Empty) revert WrongPhase();
        _verifyConsents(terms.players, sessionKeys, consents, prefundedConsentDigest(terms, sessionKeys));
        for (uint256 i; i < 3; ++i) {
            address player = terms.players[i];
            if (availableCollateral[player] < terms.stake) revert InsufficientCollateral(player);
            availableCollateral[player] -= terms.stake;
            channel.balances[i] = terms.stake;
            emit CollateralLocked(id, player, terms.stake);
        }
        channel.fundedMask = 7;
        prefundedChannels[id] = true;
        _setTerms(channel, terms);
        _activate(id, channel, sessionKeys);
    }

    function _validateOpeningTerms(Terms calldata terms) private view {
        if (terms.salt == bytes32(0) || terms.stake == 0 || terms.openUntil >= terms.playUntil) revert InvalidTerms();
        if (block.timestamp >= terms.openUntil) revert DeadlinePassed();
        _requireUnique(terms.players);
    }

    function _setTerms(Channel storage channel, Terms calldata terms) private {
        channel.players = terms.players;
        channel.stake = terms.stake;
        channel.playUntil = terms.playUntil;
    }

    function _verifyConsents(
        address[3] calldata players, address[3] calldata sessionKeys, bytes[3] calldata consents, bytes32 digest
    ) private pure {
        _requireUnique(sessionKeys);
        for (uint256 i; i < 3; ++i) {
            if (_recover(digest, consents[i]) != players[i]) revert InvalidSignature();
        }
    }

    function _activate(bytes32 id, Channel storage channel, address[3] calldata sessionKeys) private {
        channel.sessionKeys = sessionKeys;
        channel.status = Status.Active;
        emit ChannelOpened(id, sessionKeys);
    }

    function refundUnopened(Terms calldata terms) external {
        bytes32 id = channelId(terms);
        Channel storage channel = channels[id];
        if (channel.status != Status.Funding) revert WrongPhase();
        if (block.timestamp < terms.openUntil) revert TooEarly();
        _close(id, channel);
    }

    function settleCooperatively(bytes32 id, Checkpoint calldata checkpoint, bytes[3] calldata signatures) external {
        Channel storage channel = channels[id];
        if (channel.status != Status.Active && channel.status != Status.Disputed) revert WrongPhase();
        if (channel.status == Status.Disputed && block.timestamp >= channel.challengeUntil) revert DeadlinePassed();
        if (!checkpoint.terminal) revert InvalidState();
        _accept(id, channel, checkpoint, signatures);
        _close(id, channel);
    }

    function beginDispute(bytes32 id) external {
        Channel storage channel = channels[id];
        if (channel.status != Status.Active) revert WrongPhase();
        // A participant can exit early. After play expires any relayer may start the exit.
        if (block.timestamp < channel.playUntil) _seat(channel, msg.sender);
        channel.status = Status.Disputed;
        channel.challengeUntil = uint64(block.timestamp) + challengeSeconds;
        emit DisputeOpened(id, channel.challengeUntil);
    }

    function challenge(bytes32 id, Checkpoint calldata checkpoint, bytes[3] calldata signatures) external {
        Channel storage channel = channels[id];
        if (channel.status != Status.Disputed) revert WrongPhase();
        if (block.timestamp >= channel.challengeUntil) revert DeadlinePassed();
        if (checkpoint.terminal) revert InvalidState();
        _accept(id, channel, checkpoint, signatures);
    }

    function resolveDispute(bytes32 id) external {
        Channel storage channel = channels[id];
        if (channel.status != Status.Disputed) revert WrongPhase();
        if (block.timestamp < channel.challengeUntil) revert TooEarly();
        _close(id, channel);
    }

    /// @notice The caller may cover gas on behalf of a player. The payout always goes to that player.
    function claimFor(address payable player) external {
        uint256 amount = credits[player];
        if (amount == 0) revert NothingToClaim();
        credits[player] = 0;
        (bool ok,) = player.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Claimed(player, amount);
    }

    function _accept(bytes32 id, Channel storage channel, Checkpoint calldata checkpoint, bytes[3] calldata signatures)
        private
    {
        if (checkpoint.sequence <= channel.sequence || checkpoint.gameStateHash == bytes32(0)) revert InvalidState();
        uint256 total = uint256(channel.stake) * 3;
        uint256[3] calldata balances = checkpoint.balances;
        if (balances[0] > total || balances[1] > total || balances[2] > total
            || balances[0] + balances[1] + balances[2] != total) revert InvalidAmount();
        bytes32 digest = checkpointDigest(id, checkpoint);
        for (uint256 i; i < 3; ++i) {
            if (_recover(digest, signatures[i]) != channel.sessionKeys[i]) revert InvalidSignature();
        }
        channel.sequence = checkpoint.sequence;
        channel.balances = balances;
        emit CheckpointAccepted(id, checkpoint.sequence, checkpoint.gameStateHash);
    }

    function _close(bytes32 id, Channel storage channel) private {
        channel.status = Status.Closed;
        bool reusableBalance = prefundedChannels[id];
        for (uint256 i; i < 3; ++i) {
            address player = channel.players[i];
            if (reusableBalance) availableCollateral[player] += channel.balances[i];
            else credits[player] += channel.balances[i];
        }
        emit ChannelClosed(id, channel.balances);
    }

    function _seat(Channel storage channel, address player) private view returns (uint8) {
        for (uint8 i; i < 3; ++i) if (channel.players[i] == player) return i;
        revert InvalidSeat();
    }

    function _requireUnique(address[3] calldata addresses) private pure {
        if (addresses[0] == address(0) || addresses[1] == address(0) || addresses[2] == address(0)
            || addresses[0] == addresses[1] || addresses[0] == addresses[2] || addresses[1] == addresses[2]) {
            revert InvalidTerms();
        }
    }

    function _typed(bytes32 dataHash) private view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(
            DOMAIN_TYPE, keccak256("MentalPokerChannel"), keccak256("1"), block.chainid, address(this)
        ));
        return keccak256(abi.encodePacked(hex"1901", domain, dataHash));
    }

    function _recover(bytes32 digest, bytes calldata signature) private pure returns (address) {
        if (signature.length != 65) revert InvalidSignature();
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        if (uint256(s) > HALF_ORDER || (v != 27 && v != 28)) revert InvalidSignature();
        return ecrecover(digest, v, r, s);
    }
}
