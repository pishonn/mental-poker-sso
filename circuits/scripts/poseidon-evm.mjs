import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { poseidonContract } from "circomlibjs";
import ethers from "ethers";

// Use the assembler and sparse parameters from the locked circomlibjs release.
const circomlib = import.meta.resolve("circomlibjs");
const { default: Assembler } = await import(new URL("./src/evmasm.js", circomlib));
const parameters = JSON.parse(readFileSync(new URL("./src/poseidon_constants_opt.json", circomlib)));
const field = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const wordBytes = 32;

// Circomlib's loader copies the runtime from byte 12. The checked decoder
// is also used when comparing the deployed bytes to their local release.
export function poseidonRuntime(init) {
  const parts = init.match(/^0x38600c60003961([0-9a-f]{4})6000f3([0-9a-f]+)$/);
  assert.ok(parts && parts[2].length === parseInt(parts[1], 16) * 2, "Invalid Poseidon init code");
  assert.ok(parts[2].length / 2 <= 24_576, "Poseidon runtime exceeds EIP-170");
  return "0x" + parts[2];
}

export function poseidonEvmRelease() {
  const arity = 5;
  const width = 6;
  const partialRounds = 60;
  const rowBytes = width * wordBytes;
  const sparseRowBytes = arity * wordBytes;
  const { C: ark, M: mds, P: transition, S: sparse } = Object.fromEntries(
    Object.entries(parameters).map(([key, values]) => [key, values[arity - 1]])
  );
  assert.equal(ark.length, 8 * width + partialRounds);
  assert.equal(sparse.length, partialRounds * (2 * width - 1));

  // S has a common top-left entry, one column W, and one row V per round.
  const shared = sparse[0];
  const sparseRounds = [];
  for (let round = 0; round < partialRounds; round++) {
    const start = round * (2 * width - 1);
    assert.equal(sparse[start], shared);
    // Round constant, W and V in the order they are consumed.
    sparseRounds.push([ark[5 * width + round], ...sparse.slice(start + 1, start + 2 * width - 1)]);
  }
  const fullArk = [...ark.slice(0, 5 * width), ...ark.slice(5 * width + partialRounds)];
  const columns = (matrix) => matrix.map((_, i) => matrix.map((row) => row[i]));
  const data = [fullArk, columns(mds), columns(transition), shared, sparseRounds].flat(Infinity).map((entry) => {
    const value = BigInt(entry);
    assert.ok(value >= 0n && value < field, "Noncanonical Poseidon parameter");
    return value.toString(16).padStart(2 * wordBytes, "0");
  }).join("");
  const reference2 = poseidonRuntime(poseidonContract.createCode(2)).slice(2);
  const annexBytes = 7_680;
  const localData = data.slice(0, -2 * annexBytes);
  const annex = data.slice(-2 * annexBytes);
  const hash2Runtime = reference2 + annex;
  const annexOffset = reference2.length / 2;
  const hash2Init = "0x38600c60003961" + (hash2Runtime.length / 2).toString(16).padStart(4, "0") +
    "6000f3" + hash2Runtime;
  poseidonRuntime(hash2Init);

  const evm = new Assembler();
  const push = (value) => () => evm.push(value);
  const op = (name, left, right) => () => { right(); left(); evm[name](); };
  const add = (left, right) => op("add", left, right);
  const offset = (base, bytes) => bytes === 0 ? base : add(base, push(bytes));
  const load = (at) => () => { at(); evm.mload(); };
  const store = (at, value) => { value(); at(); evm.mstore(); };
  const calldata = (at) => () => { evm.push(at); evm.calldataload(); };

  const state = (i) => push(i * wordBytes);
  const mixed = (i) => push(rowBytes + i * wordBytes);
  const modulus = push(2 * rowBytes);
  const arkPtr = push(2 * rowBytes + wordBytes);
  const matrixPtr = push(2 * rowBytes + 2 * wordBytes);
  const arkStart = 2 * rowBytes + 3 * wordBytes;
  const mdsStart = arkStart + fullArk.length * wordBytes;
  const transitionStart = mdsStart + width * rowBytes;
  const sharedAt = transitionStart + width * rowBytes;
  const partialStart = sharedAt + wordBytes;
  const partialStep = wordBytes + 2 * sparseRowBytes;
  const fieldOp = (name, left, right) => () => { load(modulus)(); right(); left(); evm[name](); };
  const sum = (left, right) => fieldOp("addmod", left, right);
  const advance = (ptr, bytes) => store(ptr, offset(load(ptr), bytes));
  const stateWord = (i) => load(state(i));

  // Consume x and p from the top of the stack and leave x⁵ mod p.
  function power5() {
    evm.dup(1); evm.dup(0); evm.dup(2); evm.dup(0);
    evm.mulmod(); // x², p, x, p
    evm.dup(0); evm.mulmod(); // x⁴, x, p
    evm.mulmod();
  }

  function pow5(value) {
    return () => { load(modulus)(); value(); power5(); };
  }

  function dot(size, left, right) {
    // Every product is reduced. At most five residues are added with ADD,
    // which cannot overflow 256 bits; fold the final term in with ADDMOD.
    assert.ok(BigInt(size - 1) * field <= (1n << 256n));
    return () => {
      load(modulus)();
      for (let i = 0; i < size; i++) {
        // Keep p below the accumulator and use it for every product.
        evm.dup(i === 0 ? 0 : 1);
        right(i)();
        left(i)();
        evm.mulmod();
        if (i === size - 1) evm.addmod();
        else if (i !== 0) evm.add();
      }
    };
  }

  function repeat(label, body, stopAt, cursor) {
    evm.label(label);
    body();
    load(cursor)();
    push(stopAt)();
    evm.eq(); evm.iszero(); evm.jmpi(label);
  }

  function fullRound(returnLabel) {
    evm._pushLabel(returnLabel);
    evm.jmp("fullRound");
    evm.label(returnLabel);
  }

  // Preserve both selectors provided by circomlibjs's reference EVM contract.
  const selector = (type) => ethers.utils.id(`poseidon(${type}[${arity}])`).slice(0, 10);
  op("div", calldata(0), push(1n << 224n))();
  evm.dup(0); evm.push(selector("uint256")); evm.eq();
  evm.swap(1); evm.push(selector("bytes32")); evm.eq();
  evm.or(); evm.jmpi("start"); evm.invalid();
  evm.label("start");
  store(modulus, push(field));
  // The last runtime word is the already authenticated Poseidon2 address.
  // Its bytecode ends in the part of the constants that cannot fit in hash5.
  const annexAt = arkStart + localData.length / 2;
  evm.push(localData.length / 2 + wordBytes);
  evm._pushLabel("parameters");
  evm.push(1); evm.add(); // skip JUMPDEST before the constant data
  evm.push(arkStart); evm.codecopy();
  evm.push(annexBytes); evm.push(annexOffset); evm.push(annexAt);
  load(push(annexAt))();
  evm.code.push(0x3c); // EXTCODECOPY

  // Four full rounds, with the transition to the sparse basis on round 4.
  store(state(0), load(push(arkStart)));
  for (let i = 1; i < width; i++) {
    store(state(i), sum(calldata(4 + (i - 1) * wordBytes), load(push(arkStart + i * wordBytes))));
  }
  store(arkPtr, push(arkStart + rowBytes));
  store(matrixPtr, push(mdsStart));
  repeat("firstFullRounds", () => fullRound("firstFullDone"), arkStart + 4 * rowBytes, arkPtr);
  store(matrixPtr, push(transitionStart));
  fullRound("transitionDone");

  // Partial round stack frame, from top: x₀…x₅, p, round pointer.
  // The frame stays on the stack across rounds. "extra" counts temporary
  // words above that frame at an instruction.
  const copyState = (i, extra) => evm.dup(i + extra);
  const copyField = (extra) => evm.dup(width + extra);
  const copyRound = (extra) => evm.dup(width + 1 + extra);
  const partialWord = (i, extra) => {
    load(offset(() => copyRound(extra + (i === 0 ? 0 : 1)), i * wordBytes))();
  };
  const replace = (i, extra) => { evm.swap(i + extra + 1); evm.pop(); };

  evm.push(partialStart);
  load(modulus)();
  for (let i = width - 1; i >= 0; i--) stateWord(i)();
  evm.label("partialRounds");
  // S-box and round constant on x₀ alone.
  copyField(0);
  partialWord(0, 1);
  copyField(2);
  copyState(0, 3);
  power5();
  evm.addmod();
  replace(0, 0);

  // The new x₀ is the dot product with the sparse first column. Park it
  // above the frame while the first row updates the five other values.
  copyField(0);
  for (let i = 0; i < width; i++) {
    const extra = i === 0 ? 1 : 2; // p plus the previous dot accumulator
    copyField(extra);
    if (i === 0) load(push(sharedAt))();
    else partialWord(i, extra + 1);
    copyState(i, extra + 2);
    evm.mulmod();
    if (i === width - 1) evm.addmod();
    else if (i !== 0) evm.add();
  }
  for (let i = 1; i < width; i++) {
    copyField(1);
    copyField(2);
    partialWord(arity + i, 3);
    copyState(0, 4);
    evm.mulmod();
    copyState(i, 3);
    evm.addmod();
    replace(i, 1);
  }
  replace(0, 0);
  evm.push(partialStep);
  copyRound(1);
  evm.add();
  replace(width + 1, 0);
  copyRound(0);
  evm.push(partialStart + partialRounds * partialStep);
  evm.eq(); evm.iszero(); evm.jmpi("partialRounds");
  for (let i = 0; i < width; i++) {
    state(i)(); evm.mstore();
  }
  evm.pop(); evm.pop();

  store(matrixPtr, push(mdsStart));
  repeat("lastFullRounds", () => fullRound("lastFullDone"), mdsStart, arkPtr);
  // The API returns only state word 0, so the final MDS needs one column.
  store(state(0), dot(width, (i) => pow5(stateWord(i)), (i) => load(push(mdsStart + i * wordBytes))));
  evm.push(wordBytes); state(0)(); evm.return();

  evm.label("fullRound");
  for (let i = 0; i < width; i++) {
    store(state(i), sum(pow5(stateWord(i)), load(offset(load(arkPtr), i * wordBytes))));
  }
  for (let i = 0; i < width; i++) {
    store(mixed(i), dot(width, stateWord, (j) => load(offset(load(matrixPtr), i * rowBytes + j * wordBytes))));
  }
  for (let i = 0; i < width; i++) store(state(i), load(mixed(i)));
  advance(arkPtr, rowBytes);
  evm.jmp(); // return address is the only remaining stack item

  evm.label("parameters");
  evm.code = evm.code.concat([...Buffer.from(localData, "hex")], Array(wordBytes).fill(0));
  const template = evm.createTxData();
  poseidonRuntime(template);
  // Deployment appends the ABI-encoded address as the last runtime word.
  return { hash2Init, hash5InitPrefix: template.slice(0, -2 * wordBytes) };
}
