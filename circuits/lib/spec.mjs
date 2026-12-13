export const FR = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const SUBORDER = 2736030358979909402780800718157159386076813972158567259200215660948447373041n;
export const DECK_SIZE = 52;
export const TREE_SIZE = 64;
export const IDENTITY = Object.freeze(["0", "1"]);

export const CIRCUITS = Object.freeze({
  keyOwnership: Object.freeze({
    id: 1,
    publicSignals: Object.freeze(["ctx", "pkX", "pkY", "ctxTag"])
  }),
  shuffle: Object.freeze({
    id: 2,
    publicSignals: Object.freeze(["ctx", "prevRoot", "nextRoot", "jointPkX", "jointPkY", "ctxTag"])
  }),
  decryptShare: Object.freeze({
    id: 3,
    publicSignals: Object.freeze([
      "ctx", "deckRoot", "index", "pkX", "pkY", "Rx", "Ry", "Sx", "Sy",
      "shareX", "shareY", "ctxTag"
    ])
  })
});
