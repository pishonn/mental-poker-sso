// SPDX-License-Identifier: GPL-3.0
/*
    Copyright 2021 0KIMS association.

    This file is generated with [snarkJS](https://github.com/iden3/snarkjs).

    snarkJS is a free software: you can redistribute it and/or modify it
    under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    snarkJS is distributed in the hope that it will be useful, but WITHOUT
    ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
    or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public
    License for more details.

    You should have received a copy of the GNU General Public License
    along with snarkJS. If not, see <https://www.gnu.org/licenses/>.
*/

pragma solidity >=0.7.0 <0.9.0;

contract DecryptShareVerifier {
    constructor() { require(block.chainid == 31337); }

    // Scalar field size
    uint256 constant r    = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    // Base field size
    uint256 constant q   = 21888242871839275222246405745257275088696311157297823662689037894645226208583;

    // Verification Key data
    uint256 constant alphax  = 12181287368046180664849625527014219501730706430293232347060155393291976948528;
    uint256 constant alphay  = 3611019755104579267976856792777333457792056107073292004420084114155564790559;
    uint256 constant betax1  = 20243777929165838615238914645959532838988373653695899792860554906769958600041;
    uint256 constant betax2  = 2714983837590944149632580700401531850319430270379775811169689793893724727715;
    uint256 constant betay1  = 14569896722687927710183696555491002192716082729295307859140891345303269417962;
    uint256 constant betay2  = 17885060410532171639004335354951571160104581237629642512097994726544098054953;
    uint256 constant gammax1 = 11559732032986387107991004021392285783925812861821192530917403151452391805634;
    uint256 constant gammax2 = 10857046999023057135944570762232829481370756359578518086990519993285655852781;
    uint256 constant gammay1 = 4082367875863433681332203403145435568316851327593401208105741076214120093531;
    uint256 constant gammay2 = 8495653923123431417604973247489272438418190587263600148770280649306958101930;
    uint256 constant deltax1 = 834453819216860254008228173647862486202216300339601224652730568056287066681;
    uint256 constant deltax2 = 13948491125660523896511979114557203669596089249624795358748424931336430064460;
    uint256 constant deltay1 = 15213272745465970589364294577929550932909398083782704008307548333909724615871;
    uint256 constant deltay2 = 5763439171799805442344884621491535434130287900533021124558366403007247544580;

    
    uint256 constant IC0x = 15763355128350265754160041926489456819091973294318188176366628705128822389160;
    uint256 constant IC0y = 3557865172126198047623327037494234701498627630820432370297729331474252724921;
    
    uint256 constant IC1x = 17881835558983531519927705221931563947046532741591028852527927788818023453756;
    uint256 constant IC1y = 566920038404189186064620632560964044434399968662027064451755527649586586138;
    
    uint256 constant IC2x = 15121908874611282039237303628547893701507568545678808835712048084786816320555;
    uint256 constant IC2y = 4930182024887391295506115470426894900119062810547288381352961180954228657451;
    
    uint256 constant IC3x = 7697027991679709473208264297483121282140819234472535162920447962874711835609;
    uint256 constant IC3y = 11002853432144288849420906058508970115372865032799136409474274306246941215188;
    
    uint256 constant IC4x = 4447235018511164791706960000868109751427009689057101780110959158145748634686;
    uint256 constant IC4y = 9589783598093259867186717386779668562792363202975283390976234054710451309455;
    
    uint256 constant IC5x = 11946808837464353211734898088610805571086657411858842883389490462918844723614;
    uint256 constant IC5y = 10613970081870432045157655183186262632304843624131574514604047166279273446969;
    
    uint256 constant IC6x = 9876862643611425580991458689467377479966612519443416298393942421348433686981;
    uint256 constant IC6y = 6556514675713392650019340383265578821934278401721302194836184436503821261574;
    
    uint256 constant IC7x = 18859329339182493942055879194028754761144405927392590620265006737924144774615;
    uint256 constant IC7y = 17956927448292970250445320082537741353697311107129898542822502174315383528073;
    
    uint256 constant IC8x = 3590214358933374123412303908356912856534747153948813968683454843346130313304;
    uint256 constant IC8y = 9672662310523843219974176271902176354985838361102656947879293898234533287283;
    
    uint256 constant IC9x = 9098749182860166865294586324608866374381627923733345873468401434328149732814;
    uint256 constant IC9y = 13479841141452130669420778670261709947243925300705437167750764375497616200950;
    
    uint256 constant IC10x = 14068999262026431728981771817369813557973360693104477423462894762054924728056;
    uint256 constant IC10y = 19436079730356263972038901886162065275373003884020295109621924814795259922550;
    
    uint256 constant IC11x = 2729687668001945767461102526892071085361106074707059201816234389886295423687;
    uint256 constant IC11y = 5900409724816104715912580627919992801675859529106275635979073917186975780220;
    
    uint256 constant IC12x = 2900348569724448558498388440431242192218940667844966949154315394612520913617;
    uint256 constant IC12y = 4451888620850212002066820526745873097659068883305033083513829840149312197557;
    
 
    // Memory data
    uint16 constant pVk = 0;
    uint16 constant pPairing = 128;

    uint16 constant pLastMem = 896;

    function verifyProof(uint[2] calldata _pA, uint[2][2] calldata _pB, uint[2] calldata _pC, uint[12] calldata _pubSignals) public view returns (bool) {
        require(block.chainid == 31337);
        assembly {
            function checkField(v) {
                if iszero(lt(v, r)) {
                    mstore(0, 0)
                    return(0, 0x20)
                }
            }
            
            // G1 function to multiply a G1 value(x,y) to value in an address
            function g1_mulAccC(pR, x, y, s) {
                let success
                let mIn := mload(0x40)
                mstore(mIn, x)
                mstore(add(mIn, 32), y)
                mstore(add(mIn, 64), s)

                success := staticcall(sub(gas(), 2000), 7, mIn, 96, mIn, 64)

                if iszero(success) {
                    mstore(0, 0)
                    return(0, 0x20)
                }

                mstore(add(mIn, 64), mload(pR))
                mstore(add(mIn, 96), mload(add(pR, 32)))

                success := staticcall(sub(gas(), 2000), 6, mIn, 128, pR, 64)

                if iszero(success) {
                    mstore(0, 0)
                    return(0, 0x20)
                }
            }

            function checkPairing(pA, pB, pC, pubSignals, pMem) -> isOk {
                let _pPairing := add(pMem, pPairing)
                let _pVk := add(pMem, pVk)

                mstore(_pVk, IC0x)
                mstore(add(_pVk, 32), IC0y)

                // Compute the linear combination vk_x
                
                g1_mulAccC(_pVk, IC1x, IC1y, calldataload(add(pubSignals, 0)))
                
                g1_mulAccC(_pVk, IC2x, IC2y, calldataload(add(pubSignals, 32)))
                
                g1_mulAccC(_pVk, IC3x, IC3y, calldataload(add(pubSignals, 64)))
                
                g1_mulAccC(_pVk, IC4x, IC4y, calldataload(add(pubSignals, 96)))
                
                g1_mulAccC(_pVk, IC5x, IC5y, calldataload(add(pubSignals, 128)))
                
                g1_mulAccC(_pVk, IC6x, IC6y, calldataload(add(pubSignals, 160)))
                
                g1_mulAccC(_pVk, IC7x, IC7y, calldataload(add(pubSignals, 192)))
                
                g1_mulAccC(_pVk, IC8x, IC8y, calldataload(add(pubSignals, 224)))
                
                g1_mulAccC(_pVk, IC9x, IC9y, calldataload(add(pubSignals, 256)))
                
                g1_mulAccC(_pVk, IC10x, IC10y, calldataload(add(pubSignals, 288)))
                
                g1_mulAccC(_pVk, IC11x, IC11y, calldataload(add(pubSignals, 320)))
                
                g1_mulAccC(_pVk, IC12x, IC12y, calldataload(add(pubSignals, 352)))
                

                // -A
                mstore(_pPairing, calldataload(pA))
                mstore(add(_pPairing, 32), mod(sub(q, calldataload(add(pA, 32))), q))

                // B
                mstore(add(_pPairing, 64), calldataload(pB))
                mstore(add(_pPairing, 96), calldataload(add(pB, 32)))
                mstore(add(_pPairing, 128), calldataload(add(pB, 64)))
                mstore(add(_pPairing, 160), calldataload(add(pB, 96)))

                // alpha1
                mstore(add(_pPairing, 192), alphax)
                mstore(add(_pPairing, 224), alphay)

                // beta2
                mstore(add(_pPairing, 256), betax1)
                mstore(add(_pPairing, 288), betax2)
                mstore(add(_pPairing, 320), betay1)
                mstore(add(_pPairing, 352), betay2)

                // vk_x
                mstore(add(_pPairing, 384), mload(add(pMem, pVk)))
                mstore(add(_pPairing, 416), mload(add(pMem, add(pVk, 32))))


                // gamma2
                mstore(add(_pPairing, 448), gammax1)
                mstore(add(_pPairing, 480), gammax2)
                mstore(add(_pPairing, 512), gammay1)
                mstore(add(_pPairing, 544), gammay2)

                // C
                mstore(add(_pPairing, 576), calldataload(pC))
                mstore(add(_pPairing, 608), calldataload(add(pC, 32)))

                // delta2
                mstore(add(_pPairing, 640), deltax1)
                mstore(add(_pPairing, 672), deltax2)
                mstore(add(_pPairing, 704), deltay1)
                mstore(add(_pPairing, 736), deltay2)


                let success := staticcall(sub(gas(), 2000), 8, _pPairing, 768, _pPairing, 0x20)

                isOk := and(success, mload(_pPairing))
            }

            let pMem := mload(0x40)
            mstore(0x40, add(pMem, pLastMem))

            // Validate that all evaluations ∈ F
            
            checkField(calldataload(add(_pubSignals, 0)))
            
            checkField(calldataload(add(_pubSignals, 32)))
            
            checkField(calldataload(add(_pubSignals, 64)))
            
            checkField(calldataload(add(_pubSignals, 96)))
            
            checkField(calldataload(add(_pubSignals, 128)))
            
            checkField(calldataload(add(_pubSignals, 160)))
            
            checkField(calldataload(add(_pubSignals, 192)))
            
            checkField(calldataload(add(_pubSignals, 224)))
            
            checkField(calldataload(add(_pubSignals, 256)))
            
            checkField(calldataload(add(_pubSignals, 288)))
            
            checkField(calldataload(add(_pubSignals, 320)))
            
            checkField(calldataload(add(_pubSignals, 352)))
            

            // Validate all evaluations
            let isValid := checkPairing(_pA, _pB, _pC, _pubSignals, pMem)

            mstore(0, isValid)
             return(0, 0x20)
         }
     }
 }
