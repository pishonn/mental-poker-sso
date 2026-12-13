// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface VmPoseidonArtifacts {
    function getCode(string calldata artifactPath) external view returns (bytes memory);
}

interface IPoseidonInitCode {
    function code() external pure returns (bytes memory);
}

library PoseidonFixtures {
    VmPoseidonArtifacts private constant VM =
        VmPoseidonArtifacts(address(uint160(uint256(keccak256("hevm cheat code")))));

    function hash2() internal returns (address) {
        return _deploy(_read("PokerPoseidon2InitCode"));
    }

    function hash5(address hash2WithConstants) internal returns (address) {
        return _deploy(bytes.concat(
            _read("PokerPoseidon5InitCodeFirst"),
            _read("PokerPoseidon5InitCodeLast"),
            bytes32(uint256(uint160(hash2WithConstants)))
        ));
    }

    function reference2() internal returns (address) {
        return _deploy(_read("Poseidon2InitCode"));
    }

    function reference5() internal returns (address) {
        return _deploy(_read("Poseidon5InitCode"));
    }

    function _read(string memory name) private returns (bytes memory) {
        return IPoseidonInitCode(_deploy(VM.getCode(string.concat(name, ".sol:", name)))).code();
    }

    function _deploy(bytes memory initCode) private returns (address instance) {
        assembly ("memory-safe") { instance := create(0, add(initCode, 32), mload(initCode)) }
        require(instance != address(0), "Poseidon fixture deployment failed");
    }
}
