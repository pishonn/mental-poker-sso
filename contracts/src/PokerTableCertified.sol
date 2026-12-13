// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PokerTableSingle} from "./PokerTableSingle.sol";
import {PokerCertifiedRelay} from "./PokerCertifiedRelay.sol";

contract PokerTableCertified is PokerTableSingle {
    bool private foldHandoff;

    constructor(QueueConfig memory queue, ProofConfig memory proof, uint64 funding, uint64 action, address relay)
        PokerTableSingle(queue, proof, funding, action, relay)
    {
        if (PokerCertifiedRelay(payable(relay)).certifiedFundingVersion() != 1) revert UntrustedSessionRelay();
        (bool ok, bytes memory version) = relay.staticcall(abi.encodeWithSignature("foldHandoffVersion()"));
        foldHandoff = ok && version.length == 32 && abi.decode(version, (uint256)) == 1;
    }

    function _allowsFoldHandoff() internal view override returns (bool) { return foldHandoff; }

    function depositFundingTickets(uint64 count) external payable {
        PokerCertifiedRelay(payable(sessionRelay)).depositTickets{value: msg.value}(msg.sender, count);
    }

    function requestFundingExit(uint64 number) external {
        PokerCertifiedRelay(payable(sessionRelay)).requestTicketExit(msg.sender, number);
    }

    function withdrawFundingTicket(uint64 number) external {
        PokerCertifiedRelay(payable(sessionRelay)).withdrawTicket(payable(msg.sender), number);
    }
}
