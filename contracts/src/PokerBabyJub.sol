// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Groth16Proofs} from "./Groth16Proofs.sol";

/// @dev Public Baby Jubjub arithmetic for the v1 table. The caller must use
/// subgroup points authenticated by the accepted key, shuffle and share
/// proofs, and collect exactly one required share per seat for this position.
library PokerBabyJub {
    uint256 private constant FIELD = Groth16Proofs.SCALAR_FIELD;
    uint256 private constant A = 168700;
    uint256 private constant D = 168696;
    uint256 private constant BASE_X = 5299619240641551281634865583518297030282874472190772894086521144482721001553;
    uint256 private constant BASE_Y = 16950150798460657717958625567821834550301663161624707787222815936182638968203;
    uint256 private constant DECK_SIZE = 52;
    uint256 private constant MAX_POINTS = 4;

    error InvalidPoint();
    error InvalidPointCount();
    error InvalidProjectivePoint();
    error InversionFailed();
    error UnknownCard();

    struct Projective {
        uint256 x;
        uint256 y;
        uint256 z;
    }

    /// @dev An identity sum is possible even with individually proven keys.
    /// The table cancels before shuffling without attributing a failed proof.
    function jointKey(uint256[2][] memory keys) public view returns (uint256[2] memory) {
        _checkCount(keys.length);
        Projective memory sum = Projective(0, 1, 1);
        for (uint256 i = 0; i < keys.length; ++i) {
            uint256[2] memory key = keys[i];
            _checkPoint(key, false);
            sum = _addAffine(sum, key[0], key[1]);
        }
        if (sum.x == 0 && sum.y == sum.z) return [uint256(0), 1];
        uint256 inverse = _invert(sum.z);
        return [mulmod(sum.x, inverse, FIELD), mulmod(sum.y, inverse, FIELD)];
    }

    /// @dev S and shares are already bound to the same ciphertext by the
    /// verifier. The table enforces completeness and access to the position.
    function openCard(uint256[2] memory encryptedS, uint256[2][] memory shares) internal pure returns (uint8) {
        _checkCount(shares.length);
        Projective memory plaintext = startOpening(encryptedS);
        for (uint256 i = 0; i < shares.length; ++i) {
            plaintext = subtractShare(plaintext, shares[i]);
        }
        return openedCard(plaintext);
    }

    function startOpening(uint256[2] memory encryptedS) internal pure returns (Projective memory) {
        _checkPoint(encryptedS, true);
        return Projective(encryptedS[0], encryptedS[1], 1);
    }

    function subtractShare(Projective memory accumulator, uint256[2] memory share)
        internal pure returns (Projective memory)
    {
        _checkPoint(share, false);
        return _addAffine(accumulator, FIELD - share[0], share[1]);
    }

    /// @dev Call only with an accumulator from startOpening/subtractShare.
    function openedCard(Projective memory plaintext) internal pure returns (uint8) {
        if (plaintext.z == 0) revert InvalidProjectivePoint();
        // Compare against (card+1)*Base8 without normalizing either point.
        Projective memory candidate = Projective(BASE_X, BASE_Y, 1);
        for (uint8 card = 0; card < DECK_SIZE; ++card) {
            if (
                mulmod(plaintext.x, candidate.z, FIELD) == mulmod(candidate.x, plaintext.z, FIELD)
                    && mulmod(plaintext.y, candidate.z, FIELD) == mulmod(candidate.y, plaintext.z, FIELD)
            ) return card;
            candidate = _addAffine(candidate, BASE_X, BASE_Y);
        }
        revert UnknownCard();
    }

    function _checkCount(uint256 count) private pure {
        if (count == 0 || count > MAX_POINTS) revert InvalidPointCount();
    }

    function _checkPoint(uint256[2] memory point, bool allowIdentity) private pure {
        (uint256 x, uint256 y) = (point[0], point[1]);
        if (x >= FIELD || y >= FIELD || (x == 0 && (y != 1 || !allowIdentity))) revert InvalidPoint();
        uint256 xx = mulmod(x, x, FIELD);
        uint256 yy = mulmod(y, y, FIELD);
        if (addmod(mulmod(A, xx, FIELD), yy, FIELD) != addmod(1, mulmod(D, mulmod(xx, yy, FIELD), FIELD), FIELD)) {
            revert InvalidPoint();
        }
    }

    // circomlib BabyAdd with the affine denominators cleared, using
    // x=X/Z, y=Y/Z for the accumulator and Z=1 for the second point.
    function _addAffine(Projective memory point, uint256 x, uint256 y) private pure returns (Projective memory) {
        uint256 xx = mulmod(point.x, x, FIELD);
        uint256 yy = mulmod(point.y, y, FIELD);
        uint256 t = mulmod(D, mulmod(xx, yy, FIELD), FIELD);
        uint256 zz = mulmod(point.z, point.z, FIELD);
        uint256 plus = addmod(zz, t, FIELD);
        uint256 minus = addmod(zz, FIELD - t, FIELD);
        Projective memory result;
        result.z = mulmod(plus, minus, FIELD);
        if (result.z == 0) revert InvalidProjectivePoint();

        uint256 xNumerator = addmod(mulmod(point.x, y, FIELD), mulmod(point.y, x, FIELD), FIELD);
        result.x = mulmod(mulmod(point.z, xNumerator, FIELD), minus, FIELD);
        uint256 yNumerator = addmod(yy, FIELD - mulmod(A, xx, FIELD), FIELD);
        result.y = mulmod(mulmod(point.z, yNumerator, FIELD), plus, FIELD);
        return result;
    }

    function _invert(uint256 value) private view returns (uint256 result) {
        (bool ok, bytes memory output) = address(0x05).staticcall(abi.encode(32, 32, 32, value, FIELD - 2, FIELD));
        if (!ok || output.length != 32) revert InversionFailed();
        result = abi.decode(output, (uint256));
        if (mulmod(value, result, FIELD) != 1) revert InversionFailed();
    }
}
