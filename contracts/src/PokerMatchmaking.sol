// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IArbSys {
    function arbBlockNumber() external view returns (uint256);
    function arbBlockHash(uint256 number) external view returns (bytes32);
}

abstract contract PokerMatchmaking {
    error UnsupportedChain();
    error InvalidConfiguration();
    error InvalidAdmission();
    error AlreadyReserved();
    error QueueFull();
    error EpochNotReady();
    error EpochAlreadyFinalized();

    struct Admission {
        address wallet;
        bytes32 accountTag;
        uint64 epoch;
        uint256 maxWei;
        bytes32 nonce;
        uint64 expiresAt;
    }

    struct Entry {
        address wallet;
        bytes32 accountTag;
        uint256 maxWei;
    }

    struct QueueConfig {
        address issuer;
        uint8 seatCount;
        uint16 maxEntries;
        uint64 epochBlocks;
        uint256[] bandUpperBoundsWei;
    }

    uint16 public constant RULES_ID = 1;
    uint16 private constant ENTRY_LIMIT = 64;
    uint256 internal constant MAX_STAKE = type(uint128).max;
    uint256 private constant BANDED_MIN_STAKE = 0.001 ether;
    IArbSys private constant ARB_SYS = IArbSys(address(100));
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;
    bytes32 internal constant DOMAIN_TYPE =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant ADMISSION_TYPE =
        keccak256("Admission(address wallet,bytes32 accountTag,uint64 epoch,uint256 maxWei,bytes32 nonce,uint64 expiresAt)");

    address public immutable issuer;
    uint8 public immutable seatCount;
    uint8 public immutable policyId;
    uint16 public immutable maxEntries;
    uint64 public immutable firstHeight;
    uint64 public immutable epochBlocks;
    uint256[] internal bandUpperBoundsWei;
    mapping(uint64 => Entry[]) private queues;
    mapping(uint64 => bool) public epochFinalized;
    mapping(bytes32 => bool) public usedNonces;
    mapping(bytes32 => bool) public reservedAccounts;
    mapping(address => bool) public reservedWallets;
    mapping(address => uint64) public fundingRetryEpoch;
    mapping(bytes32 => uint64) private accountFundingRetryEpoch;

    event QueueJoined(uint64 indexed epoch, address indexed wallet, bytes32 accountTag, uint256 maxWei);
    event MatchFormed(
        bytes32 indexed matchId, uint64 indexed epoch, address[] seats, uint256 stakeWei, uint16 rulesId,
        uint8 policyId, bytes32 snapshotRoot, uint64 seedBlock, bytes32 seedBlockHash, bytes32 seed
    );
    event EpochCancelled(uint64 indexed epoch, uint8 reason);

    constructor(QueueConfig memory config) {
        if (block.chainid != 31337 && block.chainid != 421614) revert UnsupportedChain();
        if (
            config.issuer == address(0) || (config.seatCount != 3 && config.seatCount != 4)
                || config.maxEntries < config.seatCount || config.maxEntries > ENTRY_LIMIT || config.epochBlocks < 3
                || config.bandUpperBoundsWei.length > ENTRY_LIMIT
        ) revert InvalidConfiguration();

        uint256 previous = BANDED_MIN_STAKE - 1;
        for (uint256 i; i < config.bandUpperBoundsWei.length; ++i) {
            uint256 bound = config.bandUpperBoundsWei[i];
            if (bound <= previous || bound > MAX_STAKE) revert InvalidConfiguration();
            previous = bound;
        }

        issuer = config.issuer;
        seatCount = config.seatCount;
        maxEntries = config.maxEntries;
        epochBlocks = config.epochBlocks;
        firstHeight = uint64(_height());
        bandUpperBoundsWei = config.bandUpperBoundsWei;
        policyId = config.bandUpperBoundsWei.length == 0 ? 1 : 2;
    }

    function currentEpoch() public view returns (uint64 epoch, uint64 closeHeight, uint64 seedBlock) {
        // Admit through the queue window, then leave distinct close and seed heights.
        uint64 offset = uint64(_height()) - firstHeight;
        epoch = offset / epochBlocks + 1;
        (closeHeight, seedBlock) = _epochHeights(epoch);
    }

    function matchPolicy(uint64) external view returns (uint8, bytes memory) {
        return (policyId, abi.encode(RULES_ID, seatCount, maxEntries, bandUpperBoundsWei));
    }

    function minimumMaxWei() public view returns (uint256) {
        return policyId == 2 ? BANDED_MIN_STAKE : 1;
    }

    function admissionDigest(Admission calldata a) public view virtual returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPE, keccak256("MentalPokerAdmission"), keccak256("1"), block.chainid, address(this))
        );
        bytes32 statement = keccak256(abi.encode(ADMISSION_TYPE, a));
        return keccak256(abi.encodePacked(hex"1901", domain, statement));
    }

    function joinQueue(Admission calldata a, bytes calldata issuerSig) external virtual {
        (uint64 epoch, uint64 closeHeight,) = currentEpoch();
        if (
            a.wallet != msg.sender || a.epoch != epoch || _height() >= closeHeight || block.timestamp >= a.expiresAt
                || a.maxWei < minimumMaxWei() || a.maxWei > MAX_STAKE
                || (policyId == 2 && a.maxWei > bandUpperBoundsWei[bandUpperBoundsWei.length - 1])
                || a.accountTag == bytes32(0) || a.nonce == bytes32(0)
                || epoch < fundingRetryEpoch[a.wallet] || epoch < accountFundingRetryEpoch[a.accountTag]
                || usedNonces[a.nonce] || _recover(admissionDigest(a), issuerSig) != issuer
        ) revert InvalidAdmission();
        if (reservedWallets[a.wallet] || reservedAccounts[a.accountTag]) revert AlreadyReserved();
        if (queues[epoch].length >= maxEntries) revert QueueFull();

        usedNonces[a.nonce] = true;
        reservedWallets[a.wallet] = true;
        reservedAccounts[a.accountTag] = true;
        queues[epoch].push(Entry(a.wallet, a.accountTag, a.maxWei));
        emit QueueJoined(epoch, a.wallet, a.accountTag, a.maxWei);
    }

    function finalizeMatch(uint64 epoch) external virtual {
        if (epochFinalized[epoch]) revert EpochAlreadyFinalized();
        (uint64 current,,) = currentEpoch();
        if (epoch == 0 || epoch > current) revert EpochNotReady();
        (, uint64 seedBlock) = _epochHeights(epoch);
        uint256 height = _height();
        if (height <= seedBlock) revert EpochNotReady();

        Entry[] memory entries = queues[epoch];
        epochFinalized[epoch] = true;
        delete queues[epoch];
        bytes32 blockHash = height - seedBlock > 256 ? bytes32(0) : _blockHash(seedBlock);
        if (blockHash == 0) {
            for (uint256 i; i < entries.length; ++i) _release(entries[i]);
            emit EpochCancelled(epoch, 1);
            return;
        }

        bytes32 snapshot = keccak256(abi.encode(epoch, entries));
        bytes32 seed = keccak256(abi.encode(blockHash, epoch, snapshot));
        (Entry[] memory selected, uint256 stake) = _draw(entries, seed);
        if (stake == 0) {
            emit EpochCancelled(epoch, 2);
            return;
        }
        bytes32 matchId = keccak256(abi.encode(address(this), epoch, uint16(0)));
        address[] memory seats = _formMatch(matchId, epoch, selected, stake);
        emit MatchFormed(matchId, epoch, seats, stake, RULES_ID, policyId, snapshot, seedBlock, blockHash, seed);
    }

    function _draw(Entry[] memory entries, bytes32 seed) private returns (Entry[] memory selected, uint256 stake) {
        uint256[] memory bands = bandUpperBoundsWei;
        uint8[] memory counts = new uint8[](bands.length == 0 ? 1 : bands.length);
        uint256[] memory group = new uint256[](entries.length);
        uint256 winningBand = type(uint256).max;
        for (uint256 i; i < entries.length; ++i) {
            uint256 other = i + uint256(keccak256(abi.encode(seed, i))) % (entries.length - i);
            (entries[i], entries[other]) = (entries[other], entries[i]);
            uint256 band;
            while (band < bands.length && entries[i].maxWei > bands[band]) ++band;
            group[i] = band;
            if (++counts[band] == seatCount && winningBand == type(uint256).max) winningBand = band;
        }

        selected = new Entry[](seatCount);
        uint256 selectedCount;
        for (uint256 i; i < entries.length; ++i) {
            Entry memory candidate = entries[i];
            if (group[i] == winningBand && selectedCount < seatCount) {
                selected[selectedCount++] = candidate;
                if (stake == 0 || candidate.maxWei < stake) stake = candidate.maxWei;
            } else {
                _release(candidate);
            }
        }
    }

    function _release(Entry memory entry) internal {
        delete reservedWallets[entry.wallet];
        delete reservedAccounts[entry.accountTag];
    }

    function _recordFundingDefault(Entry storage entry, uint64 retryEpoch) internal {
        fundingRetryEpoch[entry.wallet] = retryEpoch;
        accountFundingRetryEpoch[entry.accountTag] = retryEpoch;
    }

    function _epochHeights(uint64 epoch) private view returns (uint64 closeHeight, uint64 seedBlock) {
        seedBlock = firstHeight + epoch * epochBlocks - 1;
        closeHeight = seedBlock - 1;
    }

    function _height() private view returns (uint256) {
        return block.chainid == 421614 ? ARB_SYS.arbBlockNumber() : block.number;
    }

    function _blockHash(uint64 height) private view returns (bytes32) {
        return block.chainid == 421614 ? ARB_SYS.arbBlockHash(height) : blockhash(height);
    }

    function _recover(bytes32 digest, bytes calldata signature) internal pure returns (address) {
        if (signature.length != 65) return address(0);
        (bytes32 r, bytes32 s) = (bytes32(signature[:32]), bytes32(signature[32:64]));
        uint8 v = uint8(signature[64]);
        if (uint256(s) > HALF_ORDER || (v != 27 && v != 28)) return address(0);
        return ecrecover(digest, v, r, s);
    }

    function _formMatch(bytes32 matchId, uint64 epoch, Entry[] memory selected, uint256 stake)
        internal virtual returns (address[] memory);
}
